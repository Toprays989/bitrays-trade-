import {quickExitReason,QUICK_TREND_MODEL,type QuickExitPolicy,type PositionCosts} from "./quick-three-minute.ts";
export type TradingEnvironment = "PAPER" | "LIVE";
export type ExitReason = "MANUAL_CLOSE" | "TAKE_PROFIT" | "STOP_LOSS" | "STRUCTURE_INVALID" | "STRATEGY_EXIT";
export type ExitPolicy = { take: number[]; stop: number[]; expiresAt?: number };
export type EntryContractRule={quantityStep:number;minOrderQty:number;minNotionalUsdt:number};

export function normalizeEntryQuantity(notional:number,price:number,rule:EntryContractRule){
  tradingAssert([notional,price,rule.quantityStep].every(v=>Number.isFinite(v)&&v>0)&&[rule.minOrderQty,rule.minNotionalUsdt].every(v=>Number.isFinite(v)&&v>=0),"下单金额、价格或合约规则缺失");
  const quantity=Number((Math.floor(notional/price/rule.quantityStep+1e-9)*rule.quantityStep).toFixed(12));
  tradingAssert(quantity>0&&quantity+1e-12>=rule.minOrderQty,"数量低于最小下单量，未自动增加预算");
  tradingAssert(quantity*price+1e-8>=rule.minNotionalUsdt,"金额低于最小名义金额，未自动增加预算");
  tradingAssert(quantity*price<=notional+1e-8,"数量取整超过预算");
  return quantity;
}

export function tradingAssert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export function decidePositionExit(direction: "LONG" | "SHORT", price: number, policy: ExitPolicy, now = Date.now()): ExitReason | null {
  tradingAssert(Number.isFinite(price) && price > 0, "行情缺失或过期，不能评估退出");
  const long = direction === "LONG";
  if (policy.stop.some(v => long ? price <= v : price >= v)) return "STOP_LOSS";
  if (policy.take.some(v => long ? price >= v : price <= v)) return "TAKE_PROFIT";
  if (policy.expiresAt !== undefined && now >= policy.expiresAt) return "STRATEGY_EXIT";
  return null;
}

// Omit maxPositions only when a separate strategy-scoped seat check is mandatory.
export function checkEntryBudget(input: {
  notional: number; grossNotional: number; positionCount: number; newSymbol: boolean;
  maxPositions?: number; maxEntryNotional: number; maxGrossNotional: number;
}) {
  tradingAssert(Number.isFinite(input.notional) && input.notional > 0, "下单名义金额无效");
  tradingAssert(input.maxPositions===undefined || !input.newSymbol || input.positionCount < input.maxPositions, "账户持仓及挂单席位已满");
  tradingAssert(input.maxEntryNotional <= 0 || input.notional <= input.maxEntryNotional + 1e-8, "超过账户单笔金额上限");
  tradingAssert(input.maxGrossNotional <= 0 || input.grossNotional <= input.maxGrossNotional + 1e-8, "超过账户总敞口上限");
}

export function validateExecutionBinding(environment: unknown, accountId: string) {
  tradingAssert(accountId.length>0&&accountId===accountId.trim(),"执行账户编号无效");
  tradingAssert(environment === "PAPER" || environment === "LIVE", "必须明确指定 PAPER 或 LIVE");
  tradingAssert((environment === "PAPER") === accountId.startsWith("PAPER-"), "执行环境与账户类型不匹配");
  return environment;
}

export function decideManagedExit(position: {direction:"LONG"|"SHORT";entry_price:number;opened_at:number;quantity?:number;exit_policy_json?:string;take_profit_plan_json:string;stop_loss_plan_json:string}, price:number, now=Date.now(),costs?:PositionCosts): ExitReason|null {
  const take=JSON.parse(position.take_profit_plan_json) as number[], stop=JSON.parse(position.stop_loss_plan_json) as number[];
  const exit=decidePositionExit(position.direction,price,{take,stop},now);
  if(exit)return exit;
  const policy=JSON.parse(position.exit_policy_json??"{}") as {model?:string;holdMs?:number};
  if(policy.model==="BTC_5M_MARGIN_PAPER"){
    const fee=Number(JSON.parse(position.exit_policy_json!).exitFeeBps)/10000;
    if(!costs?.known||!position.quantity||!Number.isFinite(fee))throw Error("等待虚拟成交费用核对");
    const sign=position.direction==="LONG"?1:-1;
    const net=(price-position.entry_price)*position.quantity*sign-costs.entryFeesUsdt-price*position.quantity*fee;
    const roi=net/(position.quantity*position.entry_price/5);
    return roi<=-.03?"STOP_LOSS":roi>=.10?"TAKE_PROFIT":null;
  }
  if(policy.model===QUICK_TREND_MODEL&&(policy as QuickExitPolicy).trend?.mode==="TREND_SCALE_OUT"){const q=policy as QuickExitPolicy;return position.direction==="LONG"?price<=q.structurePrice?"STRUCTURE_INVALID":null:price>=q.structurePrice?"STRUCTURE_INVALID":null;}
  if(policy.model===QUICK_TREND_MODEL)return quickExitReason({direction:position.direction,entryPrice:position.entry_price,price,quantity:position.quantity??0,openedAt:position.opened_at,policy:policy as QuickExitPolicy,costs,now});
  if(policy.model==="SIMPLE_REBOUND"){
    tradingAssert(position.direction==="LONG"&&Number.isFinite(policy.holdMs)&&policy.holdMs!>0,"策略退出配置无效");
    if(price<position.entry_price||now-position.opened_at>=policy.holdMs!)return "STRATEGY_EXIT";
  }
  return null;
}
