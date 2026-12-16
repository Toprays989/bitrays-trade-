import type { SettlementFunding, SettlementTrade } from './strategy-live-settlement.ts';
import { tradingAssert } from './unified-trading-policy.ts';

export type FundingRateEvent={symbol:string;fundingTime:number;fundingRate:string;markPrice:string};
export function attributeDirectionalFunding(symbol:string,side:'LONG'|'SHORT',orders:{exchangeId?:string;size:number;close:boolean}[],trades:Map<string,SettlementTrade[]>,funding:SettlementFunding[],rates:FundingRateEvent[]) {
  const events=new Map<number,FundingRateEvent>();
  for(const r of rates){
    tradingAssert(r.symbol===symbol&&Number.isSafeInteger(r.fundingTime)&&Number.isFinite(Number(r.fundingRate))&&Number(r.markPrice)>0,'资金费历史无法精确归属');
    const prior=events.get(r.fundingTime);tradingAssert(!prior||JSON.stringify(prior)===JSON.stringify(r),'资金费历史冲突');events.set(r.fundingTime,r);
  }
  const fills:{time:number;quantity:number}[]=[];
  for(const o of orders.filter(o=>o.size>0)){
    tradingAssert(o.exchangeId,'资金费归属缺少成交订单号');
    const unique=new Map<number,SettlementTrade>();
    for(const t of trades.get(o.exchangeId)??[]){const prior=unique.get(t.id);tradingAssert(!prior||JSON.stringify(prior)===JSON.stringify(t),'资金费成交编号冲突');unique.set(t.id,t);}
    const rows=[...unique.values()];
    tradingAssert(Math.abs(rows.reduce((n,t)=>n+t.quantity,0)-o.size)<=Math.max(1e-12,o.size*1e-8),'资金费归属所需成交尚未完整');
    for(const t of rows){tradingAssert(t.symbol===symbol&&t.orderId===o.exchangeId&&Number.isFinite(t.time)&&t.time>0&&Number.isFinite(t.quantity)&&t.quantity>0,'资金费成交凭据无效');fills.push({time:t.time,quantity:t.quantity*(o.close?-1:1)});}
  }
  let held=0;
  for(const f of [...fills].sort((a,b)=>a.time-b.time||b.quantity-a.quantity)){held+=f.quantity;tradingAssert(held>=-1e-10,'资金费持仓时间线出现负数量');}
  const quantityAt=(at:number)=>fills.reduce((n,t)=>n+(t.time<=at?t.quantity:0),0);
  const allocated=new Map<string,SettlementFunding>();
  for(const f of funding){
    tradingAssert(f.transactionId&&f.asset==='USDT'&&Number.isFinite(f.income),'资金费币种或编号不支持精确归属');
    const matches=[...events.values()].filter(r=>Math.abs(r.fundingTime-f.time)<=60000);
    tradingAssert(matches.length===1,'缺少唯一的已结算资金费率凭据');
    const r=matches[0],rate=Number(r.fundingRate),qty=quantityAt(r.fundingTime);
    if(qty<=1e-12)continue;
    tradingAssert(!fills.some(t=>Math.abs(t.time-r.fundingTime)<1000),'资金费时点附近成交，归属待核对');
    tradingAssert(rate!==0||f.income===0,'资金费率与实际资金费不符');
    if(f.income===0){tradingAssert(rate===0,'合并或零额资金费不能猜测方向');continue;}
    const direction=f.income*rate<0?'LONG':'SHORT';
    if(direction!==side)continue;
    const prior=allocated.get(f.transactionId);tradingAssert(!prior||JSON.stringify(prior)===JSON.stringify(f),'资金费编号冲突');allocated.set(f.transactionId,f);
  }
  // Verify each expected event against the exchange amount. Sign alone is not
  // evidence: a netted hedge charge or a delayed record must remain unpriced.
  for(const r of events.values()){
    const qty=quantityAt(r.fundingTime);if(qty<=1e-12)continue;
    tradingAssert(!fills.some(t=>Math.abs(t.time-r.fundingTime)<1000),'资金费时点附近成交，归属待核对');
    const expected=qty*Number(r.markPrice)*Number(r.fundingRate)*(side==='LONG'?-1:1);
    const actual=[...allocated.values()].filter(f=>Math.abs(f.time-r.fundingTime)<=60000).reduce((n,f)=>n+f.income,0);
    tradingAssert(Math.abs(actual-expected)<=Math.max(1e-7,Math.abs(expected)*1e-5),'资金费金额尚未与当前方向持仓匹配，暂不结算');
  }
  return [...allocated.values()];
}
