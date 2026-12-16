import {unreflectedLiveOrderSql} from "./strategy-live-order-reservation.ts";
import type {PaperDb} from "./paper-ledger.ts";
import type {Plan} from "./desk-plan.ts";
import {tradingAssert} from "./unified-trading-policy.ts";

export async function assertStrategyWalletBudget(db:PaperDb,owner:string,p:Plan,available:number,positionKeys:string[],equity:number){
 if(!p.strategy)return;
 const budget=await db.prepare(`WITH observed AS (SELECT value FROM json_each(?)), clock AS (SELECT ? AS now)
 SELECT a.reserve_percent,a.equity_limit,a.max_symbol_margin_percent,a.daily_loss_limit_percent,
 (SELECT MAX(s.opening_equity,s.peak_equity) FROM strategy_live_account_snapshots s WHERE s.owner_email=a.owner_email AND s.account_id=a.account_id AND s.seen>=(SELECT now FROM clock)-30000 AND s.seen<=(SELECT now FROM clock)+2000) AS reference_equity,
 COALESCE((SELECT SUM(json_extract(d.config,'$.cap')/json_extract(d.config,'$.leverage')) FROM desk_plans d WHERE d.owner=a.owner_email AND d.account=a.account_id AND d.active=1 AND d.id<>? AND (json_extract(d.state,'$.leg') IS NULL OR NOT EXISTS(SELECT 1 FROM observed WHERE value=d.symbol||':'||json_extract(d.state,'$.leg.side')))),0)
 +COALESCE((SELECT SUM(ABS(lp.quantity)*lp.entry_price/MAX(COALESCE(lp.leverage,1),1)) FROM live_positions lp WHERE lp.owner_email=a.owner_email AND lp.account_id=a.account_id AND lp.status IN ('OPEN','EXECUTION_UNKNOWN') AND NOT EXISTS(SELECT 1 FROM observed WHERE value=lp.symbol||':'||lp.position_side)),0)
 +COALESCE((SELECT SUM(estimated_notional) FROM live_order_events o WHERE o.owner_email=a.owner_email AND o.account_id=a.account_id AND ${unreflectedLiveOrderSql("(SELECT s.seen FROM strategy_live_account_snapshots s WHERE s.owner_email=a.owner_email AND s.account_id=a.account_id AND s.seen>=(SELECT now FROM clock)-30000 AND s.seen<=(SELECT now FROM clock)+2000)")}),0) AS reserved
 FROM trading_accounts a WHERE a.owner_email=? AND a.account_id=?`).bind(JSON.stringify(positionKeys),Date.now(),p.strategy.deskPlanId??"",owner,p.accountId).first<{reserve_percent:number;reserved:number;equity_limit:number;max_symbol_margin_percent:number;daily_loss_limit_percent:number;reference_equity:number|null}>();
 tradingAssert(budget&&Number.isFinite(available)&&available>=0&&Number.isFinite(budget.reserve_percent)&&budget.reserve_percent>=0&&budget.reserve_percent<100,"账户资金确认或预留比例不可用");
 tradingAssert(Number.isFinite(equity)&&equity>0&&budget.reference_equity&&budget.reference_equity>0&&(budget.reference_equity-equity)/budget.reference_equity*100<budget.daily_loss_limit_percent,"实时权益回撤超限或风控快照过期");
 tradingAssert(p.cap/p.leverage<=Math.min(equity,budget.equity_limit)*budget.max_symbol_margin_percent/100,"实时单品种保证金超过账户上限");
 tradingAssert(p.cap*1.01/p.leverage+budget.reserved<=available*(1-budget.reserve_percent/100),"已为其他在途订单预留资金，当前可用保证金不足");
 const strategy=await db.prepare(`SELECT b.enabled,b.revision,b.config_version,b.environment,b.account_id,
 json_extract(b.policy_json,'$.maxPositions') AS max_positions,json_extract(b.policy_json,'$.maxGrossNotionalUsdt') AS max_gross,
 (SELECT COUNT(DISTINCT d.symbol) FROM strategy_live_jobs k JOIN desk_plans d ON d.id=k.desk_plan_id WHERE k.strategy_id=j.strategy_id AND k.owner_email=j.owner_email AND (d.active=1 OR json_extract(d.state,'$.leg') IS NOT NULL OR json_extract(d.state,'$.ticket') IS NOT NULL OR json_extract(d.state,'$.protectionTicket') IS NOT NULL)) AS occupied,
 (SELECT COALESCE(SUM(json_extract(d.config,'$.cap')),0) FROM strategy_live_jobs k JOIN desk_plans d ON d.id=k.desk_plan_id WHERE k.strategy_id=j.strategy_id AND k.owner_email=j.owner_email AND (d.active=1 OR json_extract(d.state,'$.leg') IS NOT NULL OR json_extract(d.state,'$.ticket') IS NOT NULL OR json_extract(d.state,'$.protectionTicket') IS NOT NULL)) AS gross
 FROM strategy_live_jobs j JOIN strategy_execution_bindings b ON b.strategy_id=j.strategy_id AND b.owner_email=j.owner_email WHERE j.desk_plan_id=? AND j.owner_email=? AND j.account_id=?`).bind(p.strategy.deskPlanId??"",owner,p.accountId).first<{enabled:number;revision:number;config_version:number;environment:string;account_id:string;max_positions:number;max_gross:number;occupied:number;gross:number}>();
 tradingAssert(strategy,"策略预留绑定不存在，禁止下单");
 tradingAssert(strategy.enabled===1&&strategy.revision===p.strategy.bindingRevision&&strategy.config_version===p.strategy.configVersion&&strategy.environment==='LIVE'&&strategy.account_id===p.accountId,"策略已暂停或绑定变化，旧信号不得下单");
 tradingAssert(Number.isInteger(strategy.max_positions)&&strategy.max_positions>0&&strategy.occupied<=strategy.max_positions,"策略持仓及在途订单席位已满");
 tradingAssert(Number.isFinite(strategy.max_gross)&&strategy.max_gross>0&&strategy.gross<=strategy.max_gross+1e-8,"策略总名义敞口预算不足");
}
