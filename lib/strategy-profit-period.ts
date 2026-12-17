import type {PaperDb} from "./paper-ledger.ts";

export type ProfitPeriodRow = {
  id:string; strategyId:number; symbol:string; account:string; closedAt:number;
  gross:number|null; fees:number|null; funding:number|null; net:number|null;
  status:string; totalNet:number|null; settledCount:number; pendingCount:number;
};

// Attribute a completed cycle once, at its last fill. A plan can have several exit orders.
export const strategyProfitPeriodSql = `
  WITH cycles AS (
    SELECT d.id,j.strategy_id strategyId,j.symbol,j.account_id account,j.settlement_state status,
      coalesce(json_extract(j.settlement_json,'$.lastFillAt'),
        (SELECT max(json_extract(h.value,'$.time')) FROM json_each(d.state,'$.history') h
         WHERE json_extract(h.value,'$.close')=1 AND json_extract(h.value,'$.size')>0)) closedAt,
      json_extract(j.settlement_json,'$.grossUsdt') gross,
      json_extract(j.settlement_json,'$.feesUsdt') fees,
      json_extract(j.settlement_json,'$.fundingUsdt') funding,
      CASE WHEN j.settlement_state='SYNCED' AND json_extract(j.settlement_json,'$.priced')=1
        THEN json_extract(j.settlement_json,'$.netUsdt') END net
    FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id AND d.owner=j.owner_email
      AND d.account=j.account_id AND d.symbol=j.symbol
    WHERE j.owner_email=? AND (?='ALL' OR j.account_id=?) AND d.active=0
      AND json_extract(d.config,'$.venue')='BINANCE_USDM'
      AND json_extract(d.state,'$.leg') IS NULL AND json_extract(d.state,'$.ticket') IS NULL
      AND json_extract(d.state,'$.protectionTicket') IS NULL
  )
  SELECT *,sum(net) OVER () totalNet,count(net) OVER () settledCount,
    count(*) OVER ()-count(net) OVER () pendingCount FROM cycles
  WHERE closedAt>=? AND closedAt<? AND (?=0 OR strategyId=?)
  ORDER BY closedAt DESC,id LIMIT 50`;

export async function readStrategyProfitPeriod(db:PaperDb,owner:string,params:URLSearchParams){
  const start=Number(params.get("from")),end=Number(params.get("to"));
  const strategy=Number(params.get("strategy")||0),account=params.get("account")||"ALL";
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<=0||end<=start||
     end-start>366*86400000||!Number.isSafeInteger(strategy)||strategy<0)throw Error("请选择有效的统计区间和策略");
  const rows=await db.prepare(strategyProfitPeriodSql).bind(owner,account,account,start,end,strategy,strategy).all<ProfitPeriodRow>();
  return {rows:rows.results};
}
