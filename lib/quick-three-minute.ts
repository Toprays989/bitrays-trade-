import type {TrendExitSettings} from "./trend-scale-exit.ts";
export const QUICK_TREND_MODEL = "QUICK_TREND_15M" as const;
export const MAX_QUICK_STRATEGY_POSITIONS = 20;
export const FIFTEEN_MINUTES = 900_000;
export type TrendCandle = {openTime:number;closeTime:number;open:number;high:number;low:number;close:number;closed?:boolean};
export type QuickSignal = {symbol:string;direction:"LONG"|"SHORT";referencePrice:number;signalAt:number;candleAt:number;structurePrice:number};
export type QuickMarketRow = {symbol:string;price:number;time:number;candles:TrendCandle[];five?:TrendCandle[];rule:{quantityStep:number;minOrderQty:number;minNotionalUsdt:number}};

// Three consecutive, fully closed exchange candles, ending at the latest boundary.
export function quickTrendSignal(row:QuickMarketRow,now=Date.now()):QuickSignal|null{
 if(!Number.isFinite(row.price)||row.price<=0||now-row.time>5000||row.time>now+2000)return null;
 const boundary=Math.floor(now/FIFTEEN_MINUTES)*FIFTEEN_MINUTES;
 const candles=row.candles.filter(c=>c.closed!==false&&c.closeTime<boundary).sort((a,b)=>a.openTime-b.openTime).slice(-3);
 if(candles.length!==3)return null;
 for(let i=0;i<3;i++){
  const c=candles[i];
  if(c.openTime!==boundary-(3-i)*FIFTEEN_MINUTES||c.closeTime!==c.openTime+FIFTEEN_MINUTES-1||![c.open,c.high,c.low,c.close].every(v=>Number.isFinite(v)&&v>0)||c.high<Math.max(c.open,c.close)||c.low>Math.min(c.open,c.close)||c.low>c.high)return null;
 }
 const first=candles[0],last=candles[2];
 if(last.close===first.open)return null;
 const direction=last.close>first.open?"LONG":"SHORT",structurePrice=direction==="LONG"?last.low:last.high;
 if(direction==="LONG"?row.price<=structurePrice:row.price>=structurePrice)return null;
 return {symbol:row.symbol,direction,referencePrice:row.price,signalAt:row.time,candleAt:last.openTime,structurePrice};
}

export type QuickExitPolicy={model:typeof QUICK_TREND_MODEL;structurePrice:number;profitAfterMs:number;profitWindowMs:number;exitFeeBps:number;slippageBps:number;trend?:TrendExitSettings};
export type PositionCosts={entryFeesUsdt:number;fundingUsdt:number;quantity:number;observedAt:number;known:boolean;publishedAt?:number;waitReason?:string};
export function quickExitReason(input:{direction:"LONG"|"SHORT";entryPrice:number;price:number;quantity:number;openedAt:number;policy:QuickExitPolicy;costs?:PositionCosts;now?:number}):"STRUCTURE_INVALID"|"STRATEGY_EXIT"|null{
 const {policy:p,price,direction}=input,now=input.now??Date.now();
 if(!Number.isFinite(p.structurePrice)||p.structurePrice<=0)throw Error("快单结构保护配置无效");
 if(direction==="LONG"?price<=p.structurePrice:price>=p.structurePrice)return "STRUCTURE_INVALID";
 if(now-input.openedAt<p.profitAfterMs)return null;
 const c=input.costs;
 // Unknown/stale costs block discretionary profit exits, never structural/hard stops.
 if(!c?.known||c.observedAt>now+2000||now-c.observedAt>90000||c.observedAt<Math.floor(now/3600000)*3600000||Math.abs(c.quantity-input.quantity)>Math.max(1e-12,input.quantity*1e-8))return null;
 if(![input.entryPrice,price,input.quantity].every(v=>Number.isFinite(v)&&v>0)||![c.entryFeesUsdt,c.fundingUsdt,p.exitFeeBps,p.slippageBps].every(Number.isFinite)||c.entryFeesUsdt<0||p.exitFeeBps<0||p.slippageBps<0)return null;
 const gross=(price-input.entryPrice)*input.quantity*(direction==="LONG"?1:-1);
 const exitCost=price*input.quantity*(p.exitFeeBps+p.slippageBps)/10000;
 // The 15-minute window is informational. It never forces a losing time exit.
 return gross-c.entryFeesUsdt+c.fundingUsdt-exitCost>0?"STRATEGY_EXIT":null;
}

export function quickExitPolicy(structurePrice:number,trend?:TrendExitSettings):QuickExitPolicy{
 return {model:QUICK_TREND_MODEL,structurePrice,profitAfterMs:trend?.profitAfterMs??180000,profitWindowMs:FIFTEEN_MINUTES,exitFeeBps:trend?.exitFeeBps??10,slippageBps:trend?.slippageBps??5,...(trend?{trend}:{})};
}
