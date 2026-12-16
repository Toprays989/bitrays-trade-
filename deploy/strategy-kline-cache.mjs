const INTERVAL=900000;
export class StrategyKlineCache {
 constructor(){this.entries=new Map();}
 watch(symbols,now=Date.now()){
  this.prune(now);
  for(const symbol of symbols)if(!/^[A-Z0-9]{2,25}USDT$/.test(symbol))throw Error('合约无效');
  if(new Set([...this.entries.keys(),...symbols]).size>100)throw Error('K线订阅已满');
  for(const symbol of symbols){const e=this.entries.get(symbol)??{rows:new Map(),wsAt:0,seedDue:0};e.watched=now;this.entries.set(symbol,e);}
 }
 prune(now=Date.now()){for(const [s,e] of this.entries)if(now-e.watched>900000)this.entries.delete(s);}
 ingest(symbol,rows,{websocket=false,closed=false,now=Date.now()}={}){
  const e=this.entries.get(symbol);if(!e)return;
  for(const row of rows){const c={openTime:Number(row[0]),open:Number(row[1]),high:Number(row[2]),low:Number(row[3]),close:Number(row[4]),closeTime:Number(row[6])};c.closed=websocket?closed===true:c.closeTime<now;
   if(c.openTime%INTERVAL||c.closeTime!==c.openTime+INTERVAL-1||![c.open,c.high,c.low,c.close].every(v=>Number.isFinite(v)&&v>0))continue;
   // A delayed history bootstrap cannot overwrite the WebSocket's same candle.
   const prior=e.rows.get(c.openTime);
   if((websocket&&(!prior?.closed||c.closed))||!prior||(!prior.closed&&c.closed))e.rows.set(c.openTime,c);
  }
  e.rows=new Map([...e.rows].sort((a,b)=>a[0]-b[0]).slice(-5));if(websocket)e.wsAt=now;
 }
 read(symbol,now=Date.now()){
  const e=this.entries.get(symbol);return {symbol,ready:!!e&&now-e.wsAt<=10000&&e.wsAt>0,candles:e?[...e.rows.values()]:[],receivedAt:e?.wsAt??0};
 }
}
