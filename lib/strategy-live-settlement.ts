import {tradingAssert} from "./unified-trading-policy.ts";
export type SettlementOrder={exchangeId?:string;size:number;close:boolean;status:string};
export type SettlementTrade={id:number;orderId:string;symbol:string;quantity:number;price:number;realizedPnl:number;commission:number;commissionAsset:string;time:number};
export type SettlementFunding={income:number;asset:string;time:number;transactionId:string|null};
export function buildStrategyLiveSettlement(symbol:string,orders:SettlementOrder[],trades:Map<string,SettlementTrade[]>,funding:SettlementFunding[]){
 const all: Map<string,SettlementTrade>=new Map();
 for(const order of orders){
  tradingAssert(Number.isFinite(order.size)&&order.size>=0,"成交历史数量无效");
  tradingAssert(['FILLED','CANCELED','CANCELLED','EXPIRED','REJECTED','EXPIRED_IN_MATCH'].includes(order.status),"订单仍待终态对账");
  if(!order.size)continue;
  tradingAssert(order.exchangeId,"缺少交易所订单号，不能结算");
  const rows=trades.get(order.exchangeId)??[],unique=new Map<number,SettlementTrade>();
  for(const t of rows){
   tradingAssert(t.orderId===order.exchangeId&&t.symbol===symbol&&Number.isFinite(t.quantity)&&t.quantity>0&&Number.isFinite(t.price)&&t.price>0&&Number.isFinite(t.realizedPnl)&&Number.isFinite(t.commission)&&t.commission>=0&&Number.isFinite(t.time)&&t.time>0,"交易所成交明细无效或与订单不符");
   const prior=unique.get(t.id);tradingAssert(!prior||JSON.stringify(prior)===JSON.stringify(t),"同一成交编号返回了冲突数据");unique.set(t.id,t);
  }
  const quantity=[...unique.values()].reduce((n,t)=>n+t.quantity,0);
  tradingAssert(unique.size&&Math.abs(quantity-order.size)<=Math.max(1e-12,order.size*1e-8),"交易所成交明细尚未完整同步，暂不结算");
  for(const t of unique.values())all.set(`${t.orderId}:${t.id}`,t);
 }
 const rows=[...all.values()],entryQty=orders.filter(o=>!o.close).reduce((n,o)=>n+o.size,0),exitQty=orders.filter(o=>o.close).reduce((n,o)=>n+o.size,0);
 tradingAssert(Math.abs(entryQty-exitQty)<=Math.max(1e-12,entryQty*1e-8),"仓位尚未全部退出，暂不结算");
 let feesUsdt=0;const otherFees:Record<string,number>={};
 for(const t of rows){if(t.commissionAsset==='USDT')feesUsdt+=t.commission;else if(t.commission>0)otherFees[t.commissionAsset]=(otherFees[t.commissionAsset]??0)+t.commission;}
 const uniqueFunding=new Map<string,SettlementFunding>();
 for(const f of funding){tradingAssert(f.transactionId&&Number.isFinite(f.income)&&Number.isFinite(f.time),"资金费缺少稳定编号或金额无效");const prior=uniqueFunding.get(f.transactionId);tradingAssert(!prior||JSON.stringify(prior)===JSON.stringify(f),"资金费编号存在冲突");uniqueFunding.set(f.transactionId,f);}
 const grossUsdt=rows.reduce((n,t)=>n+t.realizedPnl,0),fundingUsdt=[...uniqueFunding.values()].filter(f=>f.asset==='USDT').reduce((n,f)=>n+f.income,0);
 const priced=!Object.keys(otherFees).length&&[...uniqueFunding.values()].every(f=>f.asset==='USDT');
 return {grossUsdt,feesUsdt,fundingUsdt,otherFees,netUsdt:priced?grossUsdt-feesUsdt+fundingUsdt:null,priced,tradeCount:all.size,fundingIds:[...uniqueFunding.keys()],firstFillAt:rows.length?Math.min(...rows.map(t=>t.time)):null,lastFillAt:rows.length?Math.max(...rows.map(t=>t.time)):null};
}
