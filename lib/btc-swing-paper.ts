import type {QuickMarketRow,TrendCandle} from "./quick-three-minute.ts";
import {minimumCompliantOrder} from "./strategy-order-sizing.ts";
import {executePaper,type PaperDb} from "./paper-ledger.ts";
import type {StrategyBinding} from "./strategy-paper-pipeline.ts";

export const BTC_SWING = "BTC_5M_MARGIN_PAPER";
export function btcSignal(row:QuickMarketRow, five:TrendCandle[], now:number) {
  const slot=Math.floor(now/300000)*300000, quarter=Math.floor(now/900000)*900000;
  const closed=(bars:TrendCandle[],start:number,width:number)=>bars.find(c=>c.closed && c.openTime===start && c.closeTime===start+width-1);
  if(row.symbol!=="BTCUSDT" || Math.abs(now-row.time)>5000)return;
  const bars=[3,2,1].map(i=>closed(row.candles,quarter-i*900000,900000));
  const bar=closed(five,slot-300000,300000);
  if(!bar || !bars.every((c):c is TrendCandle=>!!c))return;
  const long=bars[2].close>bars[0].open && bars.filter(c=>c.close>c.open).length>=2;
  const short=bars[2].close<bars[0].open && bars.filter(c=>c.close<c.open).length>=2;
  if(!long&&!short)return;
  return {direction:long?"LONG" as const:"SHORT" as const,limit:long?bar.low:bar.high,slot};
}

export async function runBtcSwing(db:PaperDb,b:StrategyBinding,row:QuickMarketRow|undefined,five:TrendCandle[],now=Date.now()){
  if(!b.enabled||b.environment!=="PAPER"||!b.account_id.startsWith("PAPER-"))return {state:"PAUSED"};
  const key=`STRATEGY:${b.strategy_id}`;
  const busy=await db.prepare("SELECT id FROM paper_orders WHERE owner_email=? AND manager_key=? AND status='NEW' UNION ALL SELECT id FROM paper_positions WHERE owner_email=? AND manager_key=? AND status='OPEN' LIMIT 1").bind(b.owner_email,key,b.owner_email,key).first();
  if(busy)return {state:"MANAGED"};
  const signal=row && btcSignal(row,five,now);
  if(!row||!signal)return {state:"WAIT_CANDLE_OR_DIRECTION"};
  const q=minimumCompliantOrder(signal.limit,row.rule);
  const requestId=`BTC5-${b.strategy_id}-${signal.slot}`;
  const order=await executePaper(db,{owner:b.owner_email,accountId:b.account_id,symbol:row.symbol,direction:signal.direction,quantity:q.quantity,price:signal.limit,orderType:"LIMIT",limitPrice:signal.limit,requestId,managerKey:key,strategyId:b.strategy_id,configVersion:b.config_version,bindingRevision:b.revision,sourceBusiness:"STRATEGY",exitPolicy:{model:BTC_SWING,leverage:5,expiresAt:signal.slot+300000}});
  return {state:order.order?.status,orderId:order.order?.id,...signal,quantity:q.quantity};
}
