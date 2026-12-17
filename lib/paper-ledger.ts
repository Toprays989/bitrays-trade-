import type { D1Database } from "@cloudflare/workers-types";
import { paperCheck, paperLevels, paperTransition, type PaperDirection, type PaperPosition } from "./paper-execution-model.ts";
import { checkEntryBudget, type ExitReason } from "./unified-trading-policy.ts";

const paperLeverageSql = `CASE json_extract(exit_policy_json,\x27$.model\x27) WHEN \x27BTC_5M_MARGIN_PAPER\x27 THEN 5 WHEN \x27CONFIRMED_DESK\x27 THEN max(1,coalesce(json_extract(exit_policy_json,\x27$.leverage\x27),1)) ELSE 1 END`;

export type PaperDb = Pick<D1Database, "prepare" | "batch">;
export type PaperIntent = {
  owner: string; accountId: string; symbol: string; direction: PaperDirection;
  quantity: number; price: number; requestId: string;
  orderType?: "MARKET" | "LIMIT"; limitPrice?: number;
  takeProfitPlan?: number[]; stopLossPlan?: number[];
  reason?: ExitReason;
  positionId?: number; positionRevision?: number; pendingOrderId?: number;
  sourceBusiness?: string; strategyId?: number; brainKey?: string; configVersion?: number; analysisRecordId?: number;
  managementState?:Record<string,unknown>;
  protectionKey?: string;
  managerKey?: string; exitPolicy?: Record<string,unknown>; bindingRevision?: number;
};
type Account = { id: number; owner_email: string; account_id: string; balance_usdt: number; fee_rate_bps: number; revision: number; status: string; max_open_positions:number;max_entry_notional_usdt:number;max_gross_notional_usdt:number };
type ManagedPosition = PaperPosition & {symbol:string;manager_key:string;strategy_id:number|null;config_version:number|null;exit_policy_json:string};
type Order = { id: number; owner_email: string; symbol: string; direction: PaperDirection; quantity: number; filled_quantity:number; limit_price:number; client_order_id: string; status: string; average_price: number; fee_usdt: number };

// This module only knows PAPER tables and supplied public quotes. No exchange
// credential, exchange transport or LIVE order adapter is available here.
export async function executePaper(db: PaperDb, input: PaperIntent) {
  paperCheck(/^PAPER-[A-Z0-9_-]{1,20}$/.test(input.accountId), "仅允许 PAPER 虚拟账户");
  paperCheck(/^[A-Z0-9]{2,25}USDT$/.test(input.symbol) && ["LONG", "SHORT"].includes(input.direction), "虚拟合约或方向无效");
  paperCheck(/^[A-Za-z0-9:_-]{8,160}$/.test(input.requestId), "虚拟请求编号无效");
  paperLevels(input.takeProfitPlan); paperLevels(input.stopLossPlan);
  paperCheck(Number.isFinite(input.price) && input.price > 0 && Number.isFinite(input.quantity) && input.quantity > 0, "虚拟订单价格或数量无效");
  const requestKey = `${input.owner}:${input.accountId}:${input.requestId}`;
  const managerKey=input.managerKey??"MANUAL";
  paperCheck(managerKey==="MANUAL"||managerKey===`STRATEGY:${input.strategyId}`,"仓位管理归属无效");
  // Price is a live observation, not part of the operator's immutable intent.
  const intentJson = JSON.stringify({ account: input.accountId, symbol: input.symbol, direction: input.direction, quantity: input.quantity,
    orderType: input.orderType ?? "MARKET", limit: input.limitPrice ?? null, protection: input.protectionKey??JSON.stringify([input.takeProfitPlan??[],input.stopLossPlan??[]]),
    managerKey,exitPolicy:input.exitPolicy??{},strategyId:input.strategyId??null,configVersion:input.configVersion??null,analysisRecordId:input.analysisRecordId??null,
    position: input.positionId ?? null, revision: input.positionRevision ?? null, reason: input.reason ?? null, pending: input.pendingOrderId ?? null,...(input.managementState?{managementState:input.managementState}:{}) });
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await db.prepare("SELECT intent_json,client_order_id FROM paper_execution_events WHERE request_key=?").bind(requestKey).first<{ intent_json: string; client_order_id: string }>();
    if (existing) {
      paperCheck(existing.intent_json === intentJson, "相同虚拟请求编号不能更改交易意图");
      return { order: await db.prepare("SELECT * FROM paper_orders WHERE client_order_id=? AND owner_email=?").bind(existing.client_order_id, input.owner).first<Order>(), replayed: true };
    }
    const a = await db.prepare("SELECT * FROM paper_accounts WHERE owner_email=? AND account_id=?").bind(input.owner, input.accountId).first<Account>();
    paperCheck(a, "虚拟账户不存在");
    paperCheck(a.status === "ACTIVE" || !!input.reason, "虚拟账户已暂停");
    const positions = (await db.prepare("SELECT * FROM paper_positions WHERE paper_account_id=? AND status='OPEN'").bind(a.id).all<ManagedPosition>()).results;
    const directionalEntry = !input.reason && managerKey !== 'MANUAL' && input.exitPolicy?.model === 'QUICK_TREND_15M';
    const sameSymbol = positions.filter(p => p.symbol === input.symbol);
    const p = input.reason ? sameSymbol.find(p => p.id === input.positionId) : directionalEntry ? sameSymbol.find(p => p.direction === input.direction) : sameSymbol[0];
    const manualOverride=input.reason==="MANUAL_CLOSE"&&managerKey==="MANUAL";
    paperCheck(!p||p.manager_key===managerKey||manualOverride,"该合约由其他策略或人工持仓管理，请先结束原仓位");
    paperCheck(manualOverride || sameSymbol.every(p => p.manager_key === managerKey),"该合约已有其他管理者的仓位");
    paperCheck(input.reason || directionalEntry || sameSymbol.length <= 1,"双向仓位须按仓位编号分别退出");
    paperCheck(!directionalEntry || !p,"该策略同方向已有持仓，不能重复入场");
    const competing=await db.prepare("SELECT id FROM paper_orders WHERE paper_account_id=? AND symbol=? AND status='NEW' AND manager_key<>? LIMIT 1").bind(a.id,input.symbol,managerKey).first();
    paperCheck(!competing||manualOverride,"该合约已有其他管理者的挂单");
    if(p&&!input.reason && (input.exitPolicy?.model==="CONFIRMED_DESK" || JSON.parse(p.exit_policy_json).model==="CONFIRMED_DESK"))paperCheck(!!input.pendingOrderId && p.direction===input.direction && p.exit_policy_json===JSON.stringify(input.exitPolicy),"同合约已有独立管理的 PAPER 持仓");
    if(p&&managerKey!=="MANUAL")paperCheck(p.config_version===input.configVersion,"已有仓位使用其他策略版本，不能混合加仓");
    if (input.reason) paperCheck(p && p.id === input.positionId && p.revision === input.positionRevision && p.direction !== input.direction && input.quantity <= p.quantity, "虚拟持仓已变化或已关闭");
    const pending = input.pendingOrderId ? await db.prepare("SELECT * FROM paper_orders WHERE id=? AND paper_account_id=? AND owner_email=? AND status='NEW'").bind(input.pendingOrderId, a.id, input.owner).first<Order>() : null;
    if (input.pendingOrderId) paperCheck(pending && pending.symbol === input.symbol && pending.direction === input.direction && input.quantity <= pending.quantity-pending.filled_quantity+1e-12 && (managerKey==='MANUAL'||Math.abs(input.quantity-pending.quantity)<1e-12), "虚拟限价单已变化或已撤销");
    const queued = input.orderType === "LIMIT" && !pending;
    if (queued) paperCheck(Number.isFinite(input.limitPrice) && input.limitPrice! > 0, "虚拟限价无效");
    const delta = paperTransition(p, input.direction, input.quantity, input.price, a.fee_rate_bps);
    const balance = a.balance_usdt + (queued ? 0 : delta.cashDelta);
    let margin = positions.reduce((n, p) => n + p.quantity * p.entry_price, 0);
    if (!queued) {
      if (p) margin -= p.quantity * p.entry_price;
      margin += p?.direction === input.direction ? delta.newQuantity * delta.newPrice : delta.left * (p?.entry_price ?? 0) + delta.newQuantity * input.price;
    }
    const waiting = await db.prepare("SELECT coalesce(SUM((quantity-filled_quantity)*limit_price),0) value FROM paper_orders WHERE paper_account_id=? AND status='NEW' AND id<>? AND (?=0 OR symbol<>?)").bind(a.id, pending?.id ?? -1, Number(!!input.reason), input.symbol).first<{ value: number }>();
    const remaining = pending ? Math.max(0,Number((pending.quantity-pending.filled_quantity-input.quantity).toFixed(12))) : 0;
    const reserved = remaining*(pending?.limit_price??0) + margin + (waiting?.value ?? 0) + (queued ? input.quantity * input.limitPrice! : 0);
    // Notional limits use full exposure. Available cash reserves the margin at the frozen leverage.
    const creditRate=(policy:Record<string,unknown>)=>{
      const leverage=policy.model==="BTC_5M_MARGIN_PAPER"?5:policy.model==="CONFIRMED_DESK"?Number(policy.leverage):1;
      return Number.isFinite(leverage)&&leverage>=1?1-1/leverage:0;
    };
    const entryCredit=creditRate(input.exitPolicy??{});
    let credit=positions.reduce((sum,x)=>sum+x.entry_price*x.quantity*creditRate(JSON.parse(x.exit_policy_json)),0);
    if(queued)credit+=input.quantity*input.limitPrice!*entryCredit;
    else{
      if(p)credit-=delta.close*p.entry_price*creditRate(JSON.parse(p.exit_policy_json));
      const added=p?.direction===input.direction?input.quantity:delta.newQuantity;
      credit+=added*input.price*entryCredit;
    }
    if(pending)credit+=remaining*pending.limit_price*entryCredit;
    const waitingCredit=await db.prepare("SELECT coalesce(SUM((quantity-filled_quantity)*limit_price*(1.0-1.0/("+paperLeverageSql+"))),0) value FROM paper_orders WHERE paper_account_id=? AND status='NEW' AND id<>? AND (?=0 OR symbol<>?)").bind(a.id,pending?.id??-1,Number(!!input.reason),input.symbol).first<{value:number}>();
    const available = balance-reserved+credit+(waitingCredit?.value??0);
    if(queued||(!input.reason&&delta.newQuantity>0)){
      const occupied=(await db.prepare("SELECT symbol FROM paper_positions WHERE paper_account_id=? AND status='OPEN' UNION SELECT symbol FROM paper_orders WHERE paper_account_id=? AND status='NEW'").bind(a.id,a.id).all<{symbol:string}>()).results;
      checkEntryBudget({notional:input.quantity*(queued?input.limitPrice!:input.price),grossNotional:reserved,positionCount:occupied.length,newSymbol:!occupied.some(x=>x.symbol===input.symbol),maxPositions:managerKey==="MANUAL"?a.max_open_positions:undefined,maxEntryNotional:a.max_entry_notional_usdt,maxGrossNotional:a.max_gross_notional_usdt});
      if(managerKey!=="MANUAL"){
        const binding=await db.prepare("SELECT policy_json FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=? AND environment='PAPER' AND account_id=? AND enabled=1 AND revision=? AND config_version=? AND EXISTS(SELECT 1 FROM strategies WHERE id=strategy_execution_bindings.strategy_id AND status<>'ARCHIVED')").bind(input.strategyId??null,input.owner,input.accountId,input.bindingRevision??null,input.configVersion??null).first<{policy_json:string}>();
        paperCheck(binding,"策略已暂停或执行绑定发生变化");
        const policy=JSON.parse(binding.policy_json) as {model?:string;maxPositions:number;orderNotionalUsdt:number;maxGrossNotionalUsdt:number;allowedSymbols:string[]};
        paperCheck(!directionalEntry || policy.model==='QUICK_TREND_15M',"双向开仓仅支持趋势快单策略");
        paperCheck(policy.allowedSymbols.includes(input.symbol),'品种不在策略允许范围');
        paperCheck([policy.maxPositions,policy.orderNotionalUsdt,policy.maxGrossNotionalUsdt].every(v=>Number.isFinite(v)&&v>0),"策略风险预算无效");
        const ownedWaiting=(await db.prepare("SELECT symbol,quantity,limit_price FROM paper_orders WHERE paper_account_id=? AND manager_key=? AND status='NEW' AND id<>?").bind(a.id,managerKey,pending?.id??-1).all<{symbol:string;quantity:number;limit_price:number}>()).results;
        const owned=positions.filter(p=>p.manager_key===managerKey);

        const symbols=new Set([...owned.map(p=>p.symbol),...ownedWaiting.map(o=>o.symbol)]);
        const gross=owned.reduce((n,p)=>n+p.quantity*p.entry_price,0)+ownedWaiting.reduce((n,o)=>n+o.quantity*o.limit_price,0)+input.quantity*(queued?input.limitPrice!:input.price);
        checkEntryBudget({notional:input.quantity*(queued?input.limitPrice!:input.price),grossNotional:gross,positionCount:symbols.size,newSymbol:!symbols.has(input.symbol),maxPositions:policy.maxPositions,maxEntryNotional:policy.orderNotionalUsdt,maxGrossNotional:policy.maxGrossNotionalUsdt});
      }
    }
    paperCheck(!!input.reason || delta.close > 0 && delta.newQuantity === 0 || available >= -1e-8, "虚拟可用保证金不足");
    const eventId = crypto.randomUUID(), now = Date.now();
    const clientId = pending?.client_order_id ?? `PAPER-${crypto.randomUUID()}`;
    const gate = "EXISTS(SELECT 1 FROM paper_execution_events WHERE event_id=?)";
    const q = (sql: string, values: (string | number | null)[]) => db.prepare(sql).bind(...values);
    const statements = [q(`INSERT OR IGNORE INTO paper_execution_events(event_id,request_key,paper_account_id,client_order_id,intent_json,gross_pnl_usdt,fee_usdt,created_at)
      SELECT ?,?,?,?,?,?,?,? FROM paper_accounts WHERE id=? AND owner_email=? AND revision=? AND (? IS NULL OR EXISTS(SELECT 1 FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=? AND account_id=? AND environment='PAPER' AND revision=? AND config_version=? AND enabled=1 AND EXISTS(SELECT 1 FROM strategies WHERE id=strategy_execution_bindings.strategy_id AND status<>'ARCHIVED'))) AND (? IS NULL OR EXISTS(SELECT 1 FROM paper_positions p WHERE p.id=? AND p.owner_email=? AND p.status='OPEN' AND p.revision=?))`,
      [eventId,requestKey,a.id,clientId,intentJson,queued?0:delta.gross,queued?0:delta.fee,now,a.id,input.owner,a.revision,input.reason?null:input.bindingRevision??null,input.strategyId??null,input.owner,input.accountId,input.bindingRevision??null,input.configVersion??null,input.reason?input.positionId??null:null,input.positionId??null,input.owner,input.positionRevision??null])];
    if(input.managementState&&p)statements.push(q(`UPDATE paper_positions SET management_state_json=? WHERE id=? AND ${gate}`,[JSON.stringify(input.managementState),p.id,eventId]));
    if(input.reason)statements.push(q(`UPDATE paper_orders SET status='CANCELED',updated_at=? WHERE paper_account_id=? AND symbol=? AND direction=? AND manager_key=? AND status='NEW' AND ${gate}`,[now,a.id,input.symbol,p!.direction,p!.manager_key,eventId]));
    if (pending) {
      statements.push(q(`UPDATE paper_orders SET status=?,average_price=(coalesce(average_price,0)*filled_quantity+?*?)/(filled_quantity+?),filled_quantity=filled_quantity+?,fee_usdt=fee_usdt+?,realized_pnl_usdt=realized_pnl_usdt+?,position_id=?,updated_at=? WHERE id=? AND status='NEW' AND ${gate}`,
        [remaining?'NEW':'FILLED',input.price,input.quantity,input.quantity,input.quantity,delta.fee,delta.gross,p?.id??null,now,pending.id,eventId]));
    } else {
      statements.push(q(`INSERT INTO paper_orders(owner_email,paper_account_id,symbol,direction,order_type,quantity,limit_price,filled_quantity,average_price,status,source_business,strategy_id,brain_key,config_version,analysis_record_id,client_order_id,take_profit_plan_json,stop_loss_plan_json,position_id,exit_reason,realized_pnl_usdt,fee_usdt,created_at,updated_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${gate}`,
      [input.owner,a.id,input.symbol,input.direction,input.orderType??"MARKET",input.quantity,input.limitPrice??null,queued?0:input.quantity,queued?null:input.price,queued?"NEW":"FILLED",input.sourceBusiness??"PAPER_TRADING",input.strategyId??null,input.brainKey??null,input.configVersion??null,input.analysisRecordId??null,clientId,JSON.stringify(input.takeProfitPlan??[]),JSON.stringify(input.stopLossPlan??[]),p?.id??null,input.reason??(delta.close>0?"OPPOSITE_ORDER":null),queued?0:delta.gross,queued?0:delta.fee,now,now,eventId]));
    }
    if (!queued) {
      statements.push(q(`INSERT INTO paper_fills(owner_email,paper_account_id,paper_order_id,symbol,direction,quantity,price,fee_usdt,created_at,execution_event_id)
        SELECT ?,?,id,?,?,?,?,?,?,? FROM paper_orders WHERE client_order_id=? AND ${gate}`,
      [input.owner,a.id,input.symbol,input.direction,input.quantity,input.price,delta.fee,now,eventId,clientId,eventId]));
      if (p) {
        const same = p.direction === input.direction;
        const quantity = same ? delta.newQuantity : delta.left;
        statements.push(q(`UPDATE paper_positions SET quantity=?,entry_price=?,realized_pnl_usdt=realized_pnl_usdt+?,status=?,exit_reason=?,revision=revision+1,updated_at=? WHERE id=? AND ${gate}`,
          [quantity,same?delta.newPrice:p.entry_price,delta.gross,quantity>0?"OPEN":"CLOSED",quantity>0?null:input.reason??"OPPOSITE_ORDER",now,p.id,eventId]));
      }
      if (!p || (p.direction !== input.direction && delta.newQuantity > 0)) {
        statements.push(q(`INSERT INTO paper_positions(owner_email,paper_account_id,symbol,direction,quantity,entry_price,take_profit_plan_json,stop_loss_plan_json,status,opened_at,updated_at,manager_key,strategy_id,config_version,exit_policy_json)
          SELECT ?,?,?,?,?,?,?,?,'OPEN',?,?,?,?,?,? WHERE ${gate}`,
        [input.owner,a.id,input.symbol,input.direction,delta.newQuantity,input.price,JSON.stringify(input.takeProfitPlan??[]),JSON.stringify(input.stopLossPlan??[]),now,now,managerKey,input.strategyId??null,input.configVersion??null,JSON.stringify(input.exitPolicy??{}),eventId]));
      }
      statements.push(q(`UPDATE paper_orders SET position_id=coalesce(position_id,(SELECT id FROM paper_positions WHERE paper_account_id=? AND symbol=? AND direction=? AND status='OPEN')) WHERE client_order_id=? AND ${gate}`,[a.id,input.symbol,input.direction,clientId,eventId]));
    }
    statements.push(q(`UPDATE paper_orders SET manager_key=?,exit_policy_json=? WHERE client_order_id=? AND ${gate}`,[managerKey,JSON.stringify({...input.exitPolicy,...(managerKey!=="MANUAL"&&!input.reason?{entryBindingRevision:input.bindingRevision}: {})}),clientId,eventId]));
    statements.push(q(`UPDATE paper_accounts SET balance_usdt=?,available_balance_usdt=?,ledger_opening_balance_usdt=coalesce(ledger_opening_balance_usdt,balance_usdt),revision=revision+1,updated_at=? WHERE id=? AND ${gate}`,
      [balance,available,now,a.id,eventId]));
    const results = await db.batch(statements);
    if (results[0].meta.changes === 1) return { order: await db.prepare("SELECT * FROM paper_orders WHERE client_order_id=? AND owner_email=?").bind(clientId,input.owner).first<Order>(), replayed: false };
  }
  throw new Error("虚拟账户状态繁忙，请使用原请求编号重试");
}

export async function changePaper(db:PaperDb, owner:string, action:"CANCEL_ORDER"|"UPDATE_PROTECTION", id:number, requestId:string, take:number[]=[], stop:number[]=[], expectedRevision?:number) {
  paperLevels(take);paperLevels(stop);
  const table=action==="CANCEL_ORDER"?"paper_orders":"paper_positions";
  const target=await db.prepare(`SELECT t.*,a.account_id,a.revision account_revision FROM ${table} t JOIN paper_accounts a ON a.id=t.paper_account_id WHERE t.id=? AND t.owner_email=? AND a.owner_email=?`).bind(id,owner,owner).first<{paper_account_id:number;account_id:string;account_revision:number;revision:number;status:string;client_order_id:string}>();
  paperCheck(target&&target.account_id.startsWith("PAPER-"),"虚拟对象不存在");
  const requestKey=`${owner}:${target.account_id}:${requestId}`;
  const intentJson=JSON.stringify({action,id,take,stop,expectedRevision});
  async function alreadyApplied() {
    const prior = await db.prepare("SELECT intent_json FROM paper_execution_events WHERE request_key=?")
      .bind(requestKey).first<{intent_json:string}>();
    if (!prior) return false;
    paperCheck(prior.intent_json === intentJson, "请求编号与虚拟操作不符");
    return true;
  }
  if (await alreadyApplied()) return {replayed:true};
  paperCheck(target.status===(action==="CANCEL_ORDER"?"NEW":"OPEN"),"虚拟对象已成交、已撤销或已关闭");
  if(action==="UPDATE_PROTECTION")paperCheck(expectedRevision===target.revision,"虚拟仓位已变化，请刷新后重试");
  const event=crypto.randomUUID(),now=Date.now(),gate="EXISTS(SELECT 1 FROM paper_execution_events WHERE event_id=?)";
  const q=(sql:string,values:(string|number|null)[])=>db.prepare(sql).bind(...values);
  const writes=[q(`INSERT OR IGNORE INTO paper_execution_events(event_id,request_key,paper_account_id,client_order_id,intent_json,created_at) SELECT ?,?,?,?,?,? FROM paper_accounts WHERE id=? AND revision=?`,[event,requestKey,target.paper_account_id,target.client_order_id??`PAPER-CONTROL-${event}`,intentJson,now,target.paper_account_id,target.account_revision])];
  if(action==="CANCEL_ORDER")writes.push(q(`UPDATE paper_orders SET status='CANCELED',updated_at=? WHERE id=? AND status='NEW' AND ${gate}`,[now,id,event]));
  else writes.push(q(`UPDATE paper_positions SET take_profit_plan_json=?,stop_loss_plan_json=?,revision=revision+1,updated_at=? WHERE id=? AND status='OPEN' AND revision=? AND ${gate}`,[JSON.stringify(take),JSON.stringify(stop),now,id,target.revision,event]));
  writes.push(q(`UPDATE paper_accounts SET revision=revision+1,updated_at=?,available_balance_usdt=balance_usdt-coalesce((SELECT SUM(quantity*entry_price/(${paperLeverageSql})) FROM paper_positions WHERE paper_account_id=? AND status='OPEN'),0)-coalesce((SELECT SUM((quantity-filled_quantity)*limit_price/(${paperLeverageSql})) FROM paper_orders WHERE paper_account_id=? AND status='NEW'),0) WHERE id=? AND ${gate}`,[now,target.paper_account_id,target.paper_account_id,target.paper_account_id,event]));
  const results=await db.batch(writes);
  if (results[0].meta.changes === 1) return {replayed:false};
  if (await alreadyApplied()) return {replayed:true};
  throw new Error("虚拟账户状态已变化，请使用原请求编号重试");
}

export async function closePaper(db: PaperDb, owner: string, positionId: number, price: number, reason: PaperIntent["reason"], requestId: string, expectedRevision?:number) {
  const p = await db.prepare("SELECT p.*,a.account_id FROM paper_positions p JOIN paper_accounts a ON a.id=p.paper_account_id WHERE p.id=? AND p.owner_email=? AND a.owner_email=? AND p.status='OPEN'").bind(positionId,owner,owner).first<ManagedPosition & { account_id: string }>();
  paperCheck(p, "可平仓的虚拟持仓不存在");
  if(expectedRevision!==undefined)paperCheck(p.revision===expectedRevision,"虚拟保护版本已变化");
  return executePaper(db,{owner,accountId:p.account_id,symbol:p.symbol,direction:p.direction==="LONG"?"SHORT":"LONG",quantity:p.quantity,price,reason,positionId:p.id,positionRevision:p.revision,requestId,sourceBusiness:"PAPER_PROTECTION",managerKey:p.manager_key,strategyId:p.strategy_id??undefined,configVersion:p.config_version??undefined});
}
