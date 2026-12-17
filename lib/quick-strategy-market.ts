import {getBinanceLiveContractUniverse,getBinanceLiveMarkPrices,marketSnapshotBaseUrl} from "./binance-usdm-live";
import type {QuickMarketRow,TrendCandle} from "./quick-three-minute";

export async function loadQuickStrategyMarket(symbols:string[]):Promise<QuickMarketRow[]>{
 if(!symbols.length)return [];
 const contracts=await getBinanceLiveContractUniverse(),allowed=new Set(symbols);
 const selected=contracts.filter(c=>allowed.has(c.symbol));
 if(!selected.length)return [];
 const snapshotBase=marketSnapshotBaseUrl();
 const response=await fetch(`${snapshotBase.replace(/\/$/,"")}/strategy-klines?symbols=${selected.map(c=>c.symbol).join(",")}`,{signal:AbortSignal.timeout(5000)});
 if(!response.ok)throw Error("系统15分钟K线缓存暂不可用");
 const {rows}=await response.json() as {rows:{symbol:string;ready:boolean;candles:TrendCandle[];five?:TrendCandle[]}[]};
 const marks=await getBinanceLiveMarkPrices(selected.map(c=>c.symbol));
 return selected.flatMap(c=>{const mark=marks.find(m=>m.symbol===c.symbol),cached=rows.find(r=>r.symbol===c.symbol);if(!mark||!cached?.ready||Date.now()-mark.receivedAt>5000)return [];return [{symbol:c.symbol,price:mark.markPrice,time:mark.time,candles:cached.candles,five:cached.five,rule:{quantityStep:c.quantityStep,minOrderQty:c.minOrderQty,minNotionalUsdt:c.minNotionalUsdt}}];});
}
