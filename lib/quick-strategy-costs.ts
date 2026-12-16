import type {PositionCosts} from "./quick-three-minute.ts";
import type {SettlementTrade,SettlementFunding} from "./strategy-live-settlement.ts";
import {tradingAssert} from "./unified-trading-policy.ts";
export function quickPositionCosts(symbol:string,orders:{exchangeId?:string;size:number;close:boolean}[],trades:Map<string,SettlementTrade[]>,funding:SettlementFunding[],left:number,now=Date.now()):PositionCosts{
 let total=0,fees=0,known=true;
 for(const o of orders.filter(o=>!o.close&&o.size>0)){
  tradingAssert(o.exchangeId,"开仓成交缺少订单号");
  const unique=new Map<number,SettlementTrade>();
  for(const t of trades.get(o.exchangeId)??[]){const prior=unique.get(t.id);tradingAssert(!prior||JSON.stringify(prior)===JSON.stringify(t),"成交成本编号存在冲突");unique.set(t.id,t);}
  const rows=[...unique.values()];
  const qty=rows.reduce((n,t)=>n+t.quantity,0);
  tradingAssert(Math.abs(qty-o.size)<=Math.max(1e-12,o.size*1e-8),"开仓手续费成交明细未完整同步");
  for(const t of rows){tradingAssert(t.orderId===o.exchangeId&&t.symbol===symbol&&Number.isFinite(t.commission)&&t.commission>=0&&Number.isFinite(t.quantity)&&t.quantity>0,"开仓费用数据无效");if(t.commissionAsset!=="USDT"&&t.commission>0)known=false;else fees+=t.commission;}
  total+=qty;
 }
 tradingAssert(total>0&&left>0&&left<=total+1e-10,"成本与持仓数量不符");
 const uniqueFunding=new Map<string|null,SettlementFunding>();
 for(const f of funding){const prior=uniqueFunding.get(f.transactionId);tradingAssert(!prior||JSON.stringify(prior)===JSON.stringify(f),"资金费成本编号存在冲突");uniqueFunding.set(f.transactionId,f);}
 const funds=[...uniqueFunding.values()];
 for(const f of funds){tradingAssert(f.transactionId&&Number.isFinite(f.income),"资金费数据无效");if(f.asset!=="USDT")known=false;}
 const fundingUsdt=funds.filter(f=>f.asset==='USDT').reduce((n,f)=>n+f.income,0);
 return {known,entryFeesUsdt:fees*left/total,fundingUsdt:fundingUsdt<0?fundingUsdt:fundingUsdt*left/total,quantity:left,observedAt:now};
}
