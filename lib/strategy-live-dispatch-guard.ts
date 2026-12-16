import type {PaperDb} from "./paper-ledger.ts";
import type {Plan} from "./desk-plan.ts";
import {tradingAssert} from "./unified-trading-policy.ts";

export function assertStrategyDeskAction(action:string,submitted?:Plan,current?:Plan){
  tradingAssert(!submitted?.strategy,"策略计划只能由统一策略入口创建");
  if(current?.strategy)tradingAssert(["PAUSE","CANCEL","CLOSE","DELETE"].includes(action),"策略仓位使用冻结的执行参数，不能人工加仓或修改保护；请在策略入口配置");
}

export async function strategyEntryAllowed(db:PaperDb,owner:string,p:Plan,now=Date.now()){
  if(!p.strategy)return true;
  if(now>p.strategy.expiresAt)return false;
  return !!await db.prepare("SELECT j.desk_plan_id FROM strategy_live_jobs j JOIN strategy_execution_bindings b ON b.strategy_id=j.strategy_id JOIN strategies s ON s.id=b.strategy_id WHERE j.signal_id=? AND j.owner_email=? AND j.account_id=? AND j.symbol=? AND j.desk_plan_id=? AND j.strategy_id=? AND b.owner_email=j.owner_email AND b.account_id=j.account_id AND b.environment='LIVE' AND b.enabled=1 AND b.revision=? AND b.config_version=? AND b.policy_json=j.policy_json AND s.status IN ('READY','PAUSED','RUNNING')").bind(p.strategy.signalId,owner,p.accountId,p.symbol,p.strategy.deskPlanId??"",p.strategy.id,p.strategy.bindingRevision,p.strategy.configVersion).first();
}
export async function assertStrategyEntry(db:PaperDb,owner:string,p:Plan){
  tradingAssert(await strategyEntryAllowed(db,owner,p),"策略已暂停、信号过期或绑定变化，未提交新订单");
}
