import {alignOrderQuantityUp} from "./order-quantity.ts";
import {normalizeEntryQuantity,tradingAssert,type EntryContractRule} from "./unified-trading-policy.ts";

export type StrategySizingMode="FIXED_NOTIONAL"|"EXCHANGE_MINIMUM";

export function minimumCompliantOrder(price:number,rule:EntryContractRule){
  tradingAssert(Number.isFinite(price)&&price>0&&Number.isFinite(rule.quantityStep)&&rule.quantityStep>0&&[rule.minOrderQty,rule.minNotionalUsdt].every(v=>Number.isFinite(v)&&v>=0),"缓存价格或合约最小下单规则缺失");
  const floor=Math.max(rule.minOrderQty,rule.quantityStep);
  let quantity=alignOrderQuantityUp(rule.minNotionalUsdt/price,floor,rule.quantityStep);
  if(quantity*price+1e-8<rule.minNotionalUsdt)quantity=alignOrderQuantityUp(quantity+rule.quantityStep,floor,rule.quantityStep);
  const notional=quantity*price;
  tradingAssert(Number.isFinite(quantity)&&quantity>0&&quantity+1e-12>=rule.minOrderQty&&Number.isFinite(notional)&&notional+1e-8>=rule.minNotionalUsdt,"无法计算有效的最小合规订单");
  return {quantity,notional};
}

export function strategyEntryQuantity(cap:number,price:number,rule:EntryContractRule,mode:StrategySizingMode="FIXED_NOTIONAL"){
  tradingAssert(mode==="FIXED_NOTIONAL"||mode==="EXCHANGE_MINIMUM","下单数量模式无效");
  if(mode==="FIXED_NOTIONAL")return normalizeEntryQuantity(cap,price,rule);
  tradingAssert(Number.isFinite(cap)&&cap>0,"单笔名义金额上限无效");
  const {quantity,notional}=minimumCompliantOrder(price,rule);
  tradingAssert(notional<=cap+1e-8,`最小合规订单约需 ${Number(notional.toPrecision(10))} USDT，超过单笔名义上限 ${cap} USDT，未下单`);
  return quantity;
}
