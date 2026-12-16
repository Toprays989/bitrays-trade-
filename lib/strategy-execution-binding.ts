import type { PaperDb } from "./paper-ledger.ts";
import type { StrategyBinding,StrategyRiskPolicy } from "./strategy-paper-pipeline.ts";
import { tradingAssert,validateExecutionBinding,type TradingEnvironment } from "./unified-trading-policy.ts";
import {parseStrategyRiskPolicy} from './strategy-paper-pipeline.ts';
import {QUICK_TREND_MODEL} from './quick-three-minute.ts';

// Only the entry universe changes. Frozen position policies and budgets are never rewritten.
export async function updateStrategySymbols(db:PaperDb,input:{strategyId:number;owner:string;expectedRevision:number;symbols:string[]}){
  const prior=await db.prepare('SELECT * FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=?').bind(input.strategyId,input.owner).first<StrategyBinding>();
  tradingAssert(prior&&prior.revision===input.expectedRevision,'执行配置已被修改，请刷新后重试');
  const policy=JSON.parse(prior.policy_json);
  tradingAssert(policy.model===QUICK_TREND_MODEL,'只有趋势快单支持运行中更新合约');
  const symbols=parseStrategyRiskPolicy({...policy,allowedSymbols:input.symbols}).allowedSymbols;
  const updated=JSON.stringify({...policy,allowedSymbols:symbols});
  const result=await db.prepare('UPDATE strategy_execution_bindings SET policy_json=?,revision=revision+1,updated_at=? WHERE strategy_id=? AND owner_email=? AND revision=?').bind(updated,Date.now(),input.strategyId,input.owner,input.expectedRevision).run();
  tradingAssert(result.meta.changes===1,'执行配置已被修改，请刷新后重试');
  return prior;
}

export async function saveStrategyBinding(db:PaperDb,input:{strategyId:number;owner:string;accountId:string;configVersion:number;policy:StrategyRiskPolicy;enabled:boolean;expectedRevision:number;environment?:TradingEnvironment}){
  const environment=validateExecutionBinding(input.environment??"PAPER",input.accountId);
  const policy=JSON.stringify(input.policy),now=Date.now();
  // The no-position test must be in the write statement: a fill can commit after
  // an API's preliminary read. The inverse race is stopped by the binding revision
  // predicate in the atomic fill transaction.
  const result=await db.prepare(`INSERT INTO strategy_execution_bindings(strategy_id,owner_email,environment,account_id,enabled,config_version,policy_json,created_at,updated_at)
    SELECT ?,?,?,?,?,?,?,?,? FROM strategies WHERE id=? AND owner_email=? AND published_version=? AND status<>'ARCHIVED'
    ON CONFLICT(strategy_id) DO UPDATE SET environment=excluded.environment,account_id=excluded.account_id,enabled=excluded.enabled,config_version=excluded.config_version,policy_json=excluded.policy_json,revision=strategy_execution_bindings.revision+1,updated_at=excluded.updated_at
    WHERE strategy_execution_bindings.owner_email=excluded.owner_email AND strategy_execution_bindings.revision=?
    AND ((NOT EXISTS(SELECT 1 FROM paper_positions WHERE owner_email=? AND manager_key=? AND status='OPEN') AND NOT EXISTS(SELECT 1 FROM paper_orders WHERE owner_email=? AND manager_key=? AND status='NEW')
    AND NOT EXISTS(SELECT 1 FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id WHERE j.strategy_id=strategy_execution_bindings.strategy_id AND (d.active=1 OR json_extract(d.state,'$.leg') IS NOT NULL OR json_extract(d.state,'$.ticket') IS NOT NULL OR json_extract(d.state,'$.protectionTicket') IS NOT NULL)))
    OR (strategy_execution_bindings.environment=excluded.environment AND strategy_execution_bindings.account_id=excluded.account_id AND strategy_execution_bindings.config_version=excluded.config_version AND strategy_execution_bindings.policy_json=excluded.policy_json))`)
    .bind(input.strategyId,input.owner,environment,input.accountId,Number(input.enabled),input.configVersion,policy,now,now,input.strategyId,input.owner,input.configVersion,input.expectedRevision,input.owner,`STRATEGY:${input.strategyId}`,input.owner,`STRATEGY:${input.strategyId}`).run();
  tradingAssert(result.meta.changes===1,"执行版本或仓位已变化，不能覆盖冻结配置，请刷新后重试");
  return await db.prepare("SELECT * FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=?").bind(input.strategyId,input.owner).first<StrategyBinding>();
}
