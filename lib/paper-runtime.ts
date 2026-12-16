import { env } from "cloudflare:workers";
import { getBinanceLiveMarkPrices } from "./binance-usdm-live";
import { runPaperCycle } from "./paper-engine";
import { paperCheck } from "./paper-execution-model";
import type { PaperDb } from "./paper-ledger";

export async function paperMarks(symbols:string[]){
  if(!symbols.length)return new Map<string,number>();
  const rows=await getBinanceLiveMarkPrices([...new Set(symbols)]),now=Date.now();
  return new Map(rows.filter(r=>Number.isFinite(r.markPrice)&&r.markPrice>0&&now-r.receivedAt>=-2000&&now-r.receivedAt<=5000&&now-r.time>=-2000&&now-r.time<=5000).map(r=>[r.symbol,r.markPrice]));
}
export async function paperMark(symbol:string){
  const price=(await paperMarks([symbol])).get(symbol);
  paperCheck(price,"系统 WebSocket 行情缺失或已过期，虚拟交易未执行");
  return price;
}
export function runPaperEngine(db:PaperDb=env.DB,owner?:string){return runPaperCycle(db,paperMarks,owner);}
