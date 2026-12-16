import {unreflectedLiveOrderSql,strategyHeldQuantitySql} from "./strategy-live-order-reservation.ts";
import type {PaperDb} from "./paper-ledger.ts";
import type {Plan,State} from "./desk-plan.ts";
import {tradingAssert} from "./unified-trading-policy.ts";
import type {LiveStrategyRiskPolicy} from "./strategy-live-policy.ts";

export async function reserveStrategyLivePlan(db:PaperDb,input:{owner:string;accountId:string;credentialIv:string;signalId:string;strategyId:number;configVersion:number;bindingRevision:number;policy:LiveStrategyRiskPolicy;plan:Plan;state:State;maxAccountPositions:number;reservePercent:number;equityLimit:number;maxSymbolMarginPercent:number;dailyLossLimitPercent:number;now?:number}){
  const now=input.now??Date.now(),p=input.plan;
  tradingAssert(p.strategy&&p.strategy.id===input.strategyId&&p.strategy.signalId===input.signalId&&p.accountId===input.accountId&&p.venue==="BINANCE_USDM","实盘计划绑定不一致");
  const prior=await db.prepare("SELECT desk_plan_id,account_id,config_version FROM strategy_live_jobs WHERE signal_id=? AND owner_email=?").bind(input.signalId,input.owner).first<{desk_plan_id:string;account_id:string;config_version:number}>();
  if(prior){tradingAssert(prior.account_id===input.accountId&&prior.config_version===input.configVersion,"信号账户或版本不一致");return {id:prior.desk_plan_id,replayed:true};}
  const id=crypto.randomUUID();
  const storedPlan={...p,strategy:{...p.strategy,deskPlanId:id}};
  const held="(d.active=1 OR json_extract(d.state,'$.leg') IS NOT NULL OR json_extract(d.state,'$.ticket') IS NOT NULL OR json_extract(d.state,'$.protectionTicket') IS NOT NULL)";
  const q=(sql:string,values:(string|number)[])=>db.prepare(sql).bind(...values);
  const gates:{reason:string;sql:string;values:(string|number)[]}[]=[
    {reason:"执行绑定已变化或已暂停，请刷新配置",sql:`b.strategy_id=? AND b.owner_email=? AND b.account_id=? AND b.environment='LIVE' AND b.enabled=1 AND b.revision=? AND b.config_version=? AND b.policy_json=?`,values:[input.strategyId,input.owner,input.accountId,input.bindingRevision,input.configVersion,JSON.stringify(input.policy)]},
    {reason:"策略状态不允许新增风险",sql:`EXISTS(SELECT 1 FROM strategies s WHERE s.id=b.strategy_id AND s.status IN ('READY','PAUSED','RUNNING'))`,values:[]},
    {reason:"账户快照过期或权益不可用",sql:`a.seen>=? AND a.seen<=? AND a.seen>=b.updated_at AND a.equity>0`,values:[now-15000,now+2000]},
    {reason:"账户日内权益回撤已达上限",sql:`(MAX(a.opening_equity,a.peak_equity)-a.equity)/MAX(a.opening_equity,a.peak_equity)*100<?`,values:[input.dailyLossLimitPercent]},
    {reason:"单品种保证金超过账户限制",sql:`?/?>0 AND ?/?<=MIN(a.equity,?)*?/100`,values:[p.cap,p.leverage,p.cap,p.leverage,input.equityLimit,input.maxSymbolMarginPercent]},
    {reason:"可用保证金不足（含在途预留和安全余额）",sql:`?/?+COALESCE((SELECT SUM(json_extract(d.config,'$.cap')/json_extract(d.config,'$.leverage')) FROM desk_plans d WHERE d.owner=b.owner_email AND d.account=b.account_id AND d.active=1 AND (json_extract(d.state,'$.leg') IS NULL OR NOT EXISTS(SELECT 1 FROM json_each(a.position_keys_json) k WHERE k.value=d.symbol||':'||json_extract(d.state,'$.leg.side')))),0)
   +COALESCE((SELECT SUM(ABS(lp.quantity)*lp.entry_price/MAX(COALESCE(lp.leverage,1),1)) FROM live_positions lp WHERE lp.owner_email=b.owner_email AND lp.account_id=b.account_id AND lp.status IN ('OPEN','EXECUTION_UNKNOWN') AND NOT EXISTS(SELECT 1 FROM json_each(a.position_keys_json) k WHERE k.value=lp.symbol||':'||lp.position_side)),0)
   +COALESCE((SELECT SUM(estimated_notional) FROM live_order_events o WHERE o.owner_email=b.owner_email AND o.account_id=b.account_id AND ${unreflectedLiveOrderSql("a.seen")}),0)<=a.available*(1-?/100)`,values:[p.cap*1.01,p.leverage,input.reservePercent]},
    {reason:"账户持仓及在途订单已达数量上限",sql:`a.position_count+(SELECT COUNT(*) FROM desk_plans d WHERE d.owner=b.owner_email AND d.account=b.account_id AND d.active=1 AND (json_extract(d.state,'$.leg') IS NULL OR NOT EXISTS(SELECT 1 FROM json_each(a.position_keys_json) k WHERE k.value=d.symbol||':'||json_extract(d.state,'$.leg.side'))))
   +(SELECT COUNT(*) FROM live_positions lp WHERE lp.owner_email=b.owner_email AND lp.account_id=b.account_id AND lp.status IN ('OPEN','EXECUTION_UNKNOWN') AND NOT EXISTS(SELECT 1 FROM json_each(a.position_keys_json) k WHERE k.value=lp.symbol||':'||lp.position_side))
   +(SELECT COUNT(*) FROM live_order_events o WHERE o.owner_email=b.owner_email AND o.account_id=b.account_id AND ${unreflectedLiveOrderSql("a.seen")})<?`,values:[input.maxAccountPositions]},
    {reason:"策略持仓及在途订单已达数量上限",sql:`(SELECT COUNT(*) FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id WHERE j.strategy_id=b.strategy_id AND ${held})<?`,values:[input.policy.maxPositions]},
    {reason:"策略总名义敞口预算不足",sql:`COALESCE((SELECT SUM(json_extract(d.config,'$.cap')) FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id WHERE j.strategy_id=b.strategy_id AND ${held}),0)+?<=?`,values:[p.cap,input.policy.maxGrossNotionalUsdt]},
  ];
  if(input.policy.maxTotalQuantity!==undefined)gates.push({reason:`策略持仓总手数将超过上限 ${input.policy.maxTotalQuantity}，未下单`,sql:`COALESCE((SELECT SUM(${strategyHeldQuantitySql}) FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id WHERE j.strategy_id=b.strategy_id AND ${held}),0)+?<=?+1e-12`,values:[p.quantity,input.policy.maxTotalQuantity]});
  const from="FROM strategy_execution_bindings b JOIN strategy_live_account_snapshots a ON a.owner_email=b.owner_email AND a.account_id=b.account_id";
  const gateValues=gates.flatMap(g=>g.values);
  const claim=q(`INSERT OR IGNORE INTO strategy_live_jobs(signal_id,strategy_id,owner_email,account_id,symbol,config_version,desk_plan_id,policy_json,created_at)
    SELECT ?,?,?,?,?,?,?,?,? ${from} WHERE ${gates.map(g=>`(${g.sql})`).join(" AND ")}`,
    [input.signalId,input.strategyId,input.owner,input.accountId,p.symbol,input.configVersion,id,JSON.stringify(input.policy),now,...gateValues]);
  const results=await db.batch([claim,q("INSERT INTO desk_plans(id,owner,account,symbol,credential_iv,config,state,active,due,updated) SELECT ?,?,?,?,?,?,?,1,?,? WHERE EXISTS(SELECT 1 FROM strategy_live_jobs WHERE signal_id=? AND desk_plan_id=?)",[id,input.owner,input.accountId,p.symbol,input.credentialIv,JSON.stringify(storedPlan),JSON.stringify(input.state),now,now,input.signalId,id])]);
  if(results[0].meta.changes!==1){
    const winner=await db.prepare("SELECT desk_plan_id FROM strategy_live_jobs WHERE signal_id=? AND owner_email=?").bind(input.signalId,input.owner).first<{desk_plan_id:string}>();
    if(winner)return {id:winner.desk_plan_id,replayed:true};
    // Read-only explanation of the SAME gates used by the atomic INSERT.
    const diagnostic=await q(`SELECT ${gates.map((g,i)=>`CASE WHEN (${g.sql}) THEN 1 ELSE 0 END AS gate${i}`).join(",")} ${from} WHERE b.strategy_id=? AND b.owner_email=?`,[...gateValues,input.strategyId,input.owner]).first<Record<string,number>>();
    const reasons=diagnostic?gates.filter((_,i)=>!diagnostic[`gate${i}`]).map(g=>g.reason):["执行绑定或账户快照不存在"];
    throw Error(`实盘预留未通过：${reasons.join("；")||"并发状态变化，请等待下次评估"}`);
  }
  return {id,replayed:false};
}
