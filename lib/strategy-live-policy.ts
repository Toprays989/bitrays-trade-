import {parseStrategyRiskPolicy,type StrategyRiskPolicy} from "./strategy-paper-pipeline.ts";
import {tradingAssert,normalizeEntryQuantity} from "./unified-trading-policy.ts";
import {initialState,validate,type Plan,type Rule,type State} from "./desk-plan.ts";
import {QUICK_TREND_MODEL,quickExitPolicy,type QuickSignal} from "./quick-three-minute.ts";

export type LiveStrategyRiskPolicy=StrategyRiskPolicy&{leverage:number;stopLossPercent:number};
export function parseLiveStrategyPolicy(value:unknown):LiveStrategyRiskPolicy{
  const base=parseStrategyRiskPolicy(value),p=value as LiveStrategyRiskPolicy;
  tradingAssert(Number.isInteger(p.leverage)&&p.leverage>=1&&p.leverage<=125,"实盘杠杆须为 1–125 的整数");
  tradingAssert([p.stopLossPercent,...(base.model===QUICK_TREND_MODEL?[]:[p.takeProfitPercent])].every(x=>typeof x==="number"&&Number.isFinite(x)&&x>0&&x<100),"实盘必须设置有效的保护参数");
  return {...base,leverage:p.leverage,stopLossPercent:p.stopLossPercent};
}
export function liveStrategyConfirmation(account:string,strategyId:number,version:number){return `LIVE ${account} STRATEGY ${strategyId} V${version}`;}

export function buildStrategyDeskPlan(input:{strategyId:number;bindingRevision:number;configVersion:number;signalId:string;accountId:string;credentialId:number;policy:LiveStrategyRiskPolicy;rule:Rule;signalAt:number;now?:number;signal?:QuickSignal}):{plan:Plan;state:State}{
  const {policy,rule}=input,now=input.now??Date.now();
  tradingAssert(now-input.signalAt>=-2000&&now-input.signalAt<=5000&&now-rule.time>=-2000&&now-rule.time<=5000,"策略信号或缓存行情已过期");
  tradingAssert(policy.allowedSymbols.includes(rule.symbol),"品种不在策略允许范围");
  if(policy.model===QUICK_TREND_MODEL)tradingAssert(input.signal&&input.signal.symbol===rule.symbol&&(input.signal.direction==="LONG"?rule.price>input.signal.structurePrice:rule.price<input.signal.structurePrice),"快单方向或结构保护无效");
  const quantity=normalizeEntryQuantity(policy.orderNotionalUsdt,rule.price,{quantityStep:rule.step,minOrderQty:rule.minimum,minNotionalUsdt:rule.notional});
  const band={enabled:false,low:0,high:0,minShift:0,maxShift:0};
  const plan:Plan={mode:"MANUAL",venue:"BINANCE_USDM",accountId:input.accountId,credentialId:input.credentialId,name:`策略 #${input.strategyId}`,symbol:rule.symbol,side:"LONG",type:"MARKET",price:0,quantity,at:0,leverage:policy.leverage,margin:"ISOLATED",take:(policy.takeProfitPercent??1)*policy.leverage,stop:-policy.stopLossPercent*policy.leverage,split:false,start:0,end:0,parts:1,trail:false,floor:0,cells:1,hits:1,rounds:1,multiple:1,LONG:band,SHORT:{...band},cap:policy.orderNotionalUsdt,
    strategy:{id:input.strategyId,bindingRevision:input.bindingRevision,configVersion:input.configVersion,signalId:input.signalId,expiresAt:input.signalAt+10000,holdMs:policy.holdMs}};
  if(policy.model===QUICK_TREND_MODEL&&input.signal){plan.side=input.signal.direction;plan.strategy!.exitPolicy=quickExitPolicy(input.signal.structurePrice);}
  validate(plan,rule);
  return {plan,state:{...initialState(),paused:false}};
}
