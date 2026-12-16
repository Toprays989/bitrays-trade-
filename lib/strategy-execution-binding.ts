import type { PaperDb } from "./paper-ledger.ts";
import type { StrategyBinding,StrategyRiskPolicy } from "./strategy-paper-pipeline.ts";
import { tradingAssert } from "./unified-trading-policy.ts";

export async function saveStrategyBinding(db:PaperDb,input:{strategyId:number;owner:string;accountId:string;configVersion:number;policy:StrategyRiskPolicy;enabled:boolean;expectedRevision:number}){
  const policy=JSON.stringify(input.policy),now=Date.now();
  // The no-position test must be in the write statement: a fill can commit after
  // an API's preliminary read. The inverse race is stopped by the binding revision
  // predicate in the atomic fill transaction.
  const result=await db.prepare(`INSERT INTO strategy_execution_bindings(strategy_id,owner_email,environment,account_id,enabled,config_version,policy_json,created_at,updated_at)
    SELECT ?,?,'PAPER',?,?,?,?,?,? FROM strategies WHERE id=? AND owner_email=? AND published_version=? AND status<>'ARCHIVED'
    ON CONFLICT(strategy_id) DO UPDATE SET account_id=excluded.account_id,enabled=excluded.enabled,config_version=excluded.config_version,policy_json=excluded.policy_json,revision=strategy_execution_bindings.revision+1,updated_at=excluded.updated_at
    WHERE strategy_execution_bindings.owner_email=excluded.owner_email AND strategy_execution_bindings.environment='PAPER' AND strategy_execution_bindings.revision=?
    AND ((NOT EXISTS(SELECT 1 FROM paper_positions WHERE owner_email=? AND manager_key=? AND status='OPEN') AND NOT EXISTS(SELECT 1 FROM paper_orders WHERE owner_email=? AND manager_key=? AND status='NEW'))
    OR (strategy_execution_bindings.account_id=excluded.account_id AND strategy_execution_bindings.config_version=excluded.config_version AND strategy_execution_bindings.policy_json=excluded.policy_json))`)
    .bind(input.strategyId,input.owner,input.accountId,Number(input.enabled),input.configVersion,policy,now,now,input.strategyId,input.owner,input.configVersion,input.expectedRevision,input.owner,`STRATEGY:${input.strategyId}`,input.owner,`STRATEGY:${input.strategyId}`).run();
  tradingAssert(result.meta.changes===1,"执行版本或仓位已变化，不能覆盖冻结配置，请刷新后重试");
  return await db.prepare("SELECT * FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=?").bind(input.strategyId,input.owner).first<StrategyBinding>();
}
