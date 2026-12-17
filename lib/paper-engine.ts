import {confirmedExit,type ConfirmedOrder} from "./desk-confirmed-order.ts";
import type {Leg} from "./desk-plan.ts";
import {trendExitDecision,type TrendExitState} from "./trend-scale-exit.ts";
import type {QuickExitPolicy} from "./quick-three-minute.ts";
import { closePaper,executePaper,changePaper,type PaperDb } from "./paper-ledger.ts";
import { type PaperPosition,type PaperDirection } from "./paper-execution-model.ts";
import { decideManagedExit } from "./unified-trading-policy.ts";
import {QUICK_TREND_MODEL} from "./quick-three-minute.ts";

export async function runPaperCycle(db:PaperDb,readMarks:(symbols:string[])=>Promise<Map<string,number>>,owner?:string){
  const pending=(await db.prepare(`SELECT o.*,a.account_id FROM paper_orders o JOIN paper_accounts a ON a.id=o.paper_account_id WHERE o.status='NEW' AND a.status='ACTIVE' AND (? IS NULL OR o.owner_email=?) ORDER BY o.updated_at,o.id LIMIT 100`).bind(owner??null,owner??null).all<{
    id:number;owner_email:string;account_id:string;symbol:string;direction:PaperDirection;quantity:number;filled_quantity:number;created_at:number;limit_price:number;take_profit_plan_json:string;stop_loss_plan_json:string;manager_key:string;strategy_id:number|null;config_version:number|null;exit_policy_json:string;
  }>()).results;
  const open=(await db.prepare("SELECT p.*,a.account_id FROM paper_positions p JOIN paper_accounts a ON a.id=p.paper_account_id WHERE p.status='OPEN' AND (? IS NULL OR p.owner_email=?) ORDER BY p.updated_at,p.id LIMIT 100").bind(owner??null,owner??null).all<PaperPosition&{symbol:string;owner_email:string;account_id:string;opened_at:number;manager_key:string;strategy_id:number|null;config_version:number|null;exit_policy_json:string;management_state_json?:string}>()).results;
  const marks=await readMarks([...new Set([...pending.map(o=>o.symbol),...open.map(p=>p.symbol)])]).catch(()=>new Map<string,number>());
  let filled=0,closed=0,errors=0;
  for(const p of open){
    const price=marks.get(p.symbol);
    if(!price){errors++;continue;}
    try{
      let costs;
      const model=JSON.parse(p.exit_policy_json).model;
      if(model===QUICK_TREND_MODEL||model==="BTC_5M_MARGIN_PAPER"){
        const entry=await db.prepare("SELECT COALESCE(SUM(o.fee_usdt),0) fees,COALESCE(SUM(o.filled_quantity),0) quantity FROM paper_orders o WHERE o.position_id=? AND o.direction=? AND o.status='FILLED' AND o.exit_reason IS NULL").bind(p.id,p.direction).first<{fees:number;quantity:number}>();
        const a=await db.prepare("SELECT fee_rate_bps FROM paper_accounts WHERE owner_email=? AND account_id=?").bind(p.owner_email,p.account_id).first<{fee_rate_bps:number}>();
        const policy=JSON.parse(p.exit_policy_json);policy.exitFeeBps=model==="BTC_5M_MARGIN_PAPER"?a?.fee_rate_bps:Math.max(policy.exitFeeBps,a?.fee_rate_bps??0);if(policy.trend)policy.trend.exitFeeBps=policy.exitFeeBps;
        p.exit_policy_json=JSON.stringify(policy);
        costs={known:!!entry&&entry.quantity>0,entryFeesUsdt:entry?entry.fees*p.quantity/entry.quantity:0,fundingUsdt:0,quantity:p.quantity,observedAt:Date.now()};
      }
      if(model==="CONFIRMED_DESK"){
        const policy=JSON.parse(p.exit_policy_json) as {confirmedOrder:ConfirmedOrder;quantity:number;leverage:number;step:number;minimum:number;notional:number};
        const memory=JSON.parse(p.management_state_json||"{}") as Pick<Leg,"peakRoe"|"confirmedExits">;
        const original=p.quantity+Object.values(memory.confirmedExits??{}).reduce((n,q)=>n+q,0);
        const leg:Leg={...memory,price:p.entry_price,original,left:p.quantity,side:p.direction,taken:0,trailing:false};
        const roe=(price/p.entry_price-1)*(p.direction==="LONG"?1:-1)*policy.leverage*100;
        const action=confirmedExit(policy,leg,{price,step:policy.step,minimum:policy.minimum,notional:policy.notional},roe);
        if(action){
          const exits={...leg.confirmedExits,[action.key]:(leg.confirmedExits?.[action.key]??0)+action.size};
          await executePaper(db,{owner:p.owner_email,accountId:p.account_id,symbol:p.symbol,direction:p.direction==="LONG"?"SHORT":"LONG",
            quantity:action.size,price,reason:action.key.startsWith("GAIN")?"TAKE_PROFIT":"STOP_LOSS",positionId:p.id,positionRevision:p.revision,
            requestId:`DESK-${p.id}-${p.revision}-${action.key}`,managementState:{peakRoe:leg.peakRoe,confirmedExits:exits}});
          closed++;
        }else if(memory.peakRoe!==leg.peakRoe){
          await db.prepare("UPDATE paper_positions SET management_state_json=?,revision=revision+1 WHERE id=? AND revision=? AND status='OPEN'").bind(JSON.stringify({...memory,peakRoe:leg.peakRoe}),p.id,p.revision).run();
        }
        continue;
      }
      let reason=decideManagedExit(p,price,Date.now(),costs);
      const frozen=JSON.parse(p.exit_policy_json) as QuickExitPolicy&{quantityRule?:{quantityStep:number;minOrderQty:number;minNotionalUsdt:number}};
      if(frozen.trend?.mode==="TREND_SCALE_OUT"){
        const state=JSON.parse(p.management_state_json??"{}") as TrendExitState;
        const before=JSON.stringify(state),rule=frozen.quantityRule;
        if(!rule&&!reason)throw Error("虚拟趋势仓位缺少冻结数量规则");
        const stops=JSON.parse(p.stop_loss_plan_json) as number[];
        const hard=stops[0]??frozen.structurePrice;
        const action=reason?{quantity:p.quantity,kind:reason}:trendExitDecision({direction:p.direction,entryPrice:p.entry_price,price,quantity:p.quantity,originalQuantity:state.initialQuantity??p.quantity,structurePrice:frozen.structurePrice,hardStopPrice:hard,openedAt:p.opened_at,now:Date.now(),settings:frozen.trend,costs,step:rule!.quantityStep,minimum:rule!.minOrderQty,minNotional:rule!.minNotionalUsdt},state);
        if(action){
          if(action.kind==="TREND_TP")state.firstFilledQuantity=Number(((state.firstFilledQuantity??0)+action.quantity).toFixed(12));
          reason=action.kind==="TREND_TP"?"TAKE_PROFIT":action.kind==="STOP"?"STOP_LOSS":action.kind==="STRUCTURE_INVALID"?"STRUCTURE_INVALID":"STRATEGY_EXIT";
          await executePaper(db,{owner:p.owner_email,accountId:p.account_id,symbol:p.symbol,direction:p.direction==="LONG"?"SHORT":"LONG",quantity:action.quantity,price,reason,positionId:p.id,positionRevision:p.revision,requestId:`AUTO-${p.id}-${p.revision}-${action.kind}`,managerKey:p.manager_key,strategyId:p.strategy_id??undefined,configVersion:p.config_version??undefined,managementState:state});closed++;continue;
        }
        if(JSON.stringify(state)!==before)await db.prepare("UPDATE paper_positions SET management_state_json=?,revision=revision+1 WHERE id=? AND revision=? AND status='OPEN'").bind(JSON.stringify(state),p.id,p.revision).run();
        continue;
      }
      if(reason){await closePaper(db,p.owner_email,p.id,price,reason,`AUTO-${p.id}-${p.revision}-${reason}`,p.revision);closed++;}
    }
    catch{
      const current=await db.prepare("SELECT status,revision FROM paper_positions WHERE id=?").bind(p.id).first<{status:string;revision:number}>();
      if(current?.status==="OPEN"&&current.revision===p.revision)errors++;
    }
  }
  for(const o of pending){
    // A preceding protective exit may already have cancelled this order.
    if(!await db.prepare("SELECT id FROM paper_orders WHERE id=? AND status='NEW'").bind(o.id).first())continue;
    try{
      const policy=JSON.parse(o.exit_policy_json);
      if((policy.model==="CONFIRMED_DESK"&&Date.now()>=o.created_at+policy.confirmedOrder.cancelAfterMs)||(policy.model==="BTC_5M_MARGIN_PAPER"&&Date.now()>=policy.expiresAt)){await changePaper(db,o.owner_email,"CANCEL_ORDER",o.id,`EXPIRED-${o.id}`);continue;}
      const frozenRevision=policy.entryBindingRevision;
      const binding=o.manager_key==="MANUAL"?null:await db.prepare("SELECT revision FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=? AND account_id=? AND environment='PAPER' AND enabled=1 AND config_version=? AND revision=? AND EXISTS(SELECT 1 FROM json_each(policy_json,'$.allowedSymbols') WHERE value=?) AND EXISTS(SELECT 1 FROM strategies WHERE id=strategy_execution_bindings.strategy_id AND status<>'ARCHIVED')").bind(o.strategy_id,o.owner_email,o.account_id,o.config_version,Number.isInteger(frozenRevision)?frozenRevision:null,o.symbol).first<{revision:number}>();
      if(o.manager_key!=="MANUAL"&&!binding){await changePaper(db,o.owner_email,"CANCEL_ORDER",o.id,`PAUSED-LIMIT-${o.id}`);continue;}
      const price=marks.get(o.symbol);
      if(!price){errors++;continue;}
      let limit=o.limit_price,quantity=Number((o.quantity-o.filled_quantity).toFixed(12));
      if(policy.gridCells){
        let cumulative=0;
        const cell=(policy.gridCells as {price:number;size:number}[]).find(c=>(cumulative+=c.size)>o.filled_quantity+1e-10);
        if(!cell)continue;
        limit=cell.price;quantity=Number((cumulative-o.filled_quantity).toFixed(12));
      }
      if(o.direction==="LONG"?price>limit:price<limit)continue;
      await executePaper(db,{owner:o.owner_email,accountId:o.account_id,symbol:o.symbol,direction:o.direction,quantity,price,pendingOrderId:o.id,requestId:`LIMIT-${o.id}-FILL-${o.filled_quantity}`,takeProfitPlan:JSON.parse(o.take_profit_plan_json),stopLossPlan:JSON.parse(o.stop_loss_plan_json),sourceBusiness:"PAPER_LIMIT",managerKey:o.manager_key,strategyId:o.strategy_id??undefined,configVersion:o.config_version??undefined,exitPolicy:JSON.parse(o.exit_policy_json),bindingRevision:binding?.revision});filled++;
    }
    catch{if(await db.prepare("SELECT id FROM paper_orders WHERE id=? AND status='NEW'").bind(o.id).first())errors++;}
  }
  // Rotate bounded batches, including stale symbols, so the oldest 100 cannot
  // permanently starve later accounts. This timestamp does not grant ownership.
  const touched=[...open.map(p=>db.prepare("UPDATE paper_positions SET updated_at=? WHERE id=? AND status='OPEN'").bind(Date.now(),p.id)),...pending.map(o=>db.prepare("UPDATE paper_orders SET updated_at=? WHERE id=? AND status='NEW'").bind(Date.now(),o.id))];
  if(touched.length)await db.batch(touched);
  if(!owner)await db.prepare("INSERT OR REPLACE INTO paper_runner_heartbeat(id,seen,checked,errors) VALUES(1,?,?,?)").bind(Date.now(),open.length+pending.length,errors).run();
  return {environment:"PAPER",checked:open.length+pending.length,filled,closed,errors};
}
