import { executePaper, type PaperDb } from "./paper-ledger.ts";
import { runSimpleReboundCycle } from "./simple-rebound-runner.ts";
import type { SimpleReboundMarketRow } from "./simple-rebound-scanner.ts";
import { tradingAssert, validateExecutionBinding,normalizeEntryQuantity } from "./unified-trading-policy.ts";

export type StrategyBinding = {
  strategy_id:number;owner_email:string;environment:"PAPER"|"LIVE";account_id:string;
  enabled:number;config_version:number;policy_json:string;revision:number;
};
export type StrategyRiskPolicy = {maxPositions:number;orderNotionalUsdt:number;maxGrossNotionalUsdt:number;allowedSymbols:string[];holdMs:number;stopLossPercent?:number;takeProfitPercent?:number};
export function parseStrategyRiskPolicy(value:unknown):StrategyRiskPolicy {
  const p=value as StrategyRiskPolicy;
  tradingAssert(p&&Number.isInteger(p.maxPositions)&&p.maxPositions>=1&&p.maxPositions<=5,"策略持仓上限须为 1–5");
  tradingAssert(Number.isFinite(p.orderNotionalUsdt)&&p.orderNotionalUsdt>0&&Number.isFinite(p.maxGrossNotionalUsdt)&&p.maxGrossNotionalUsdt>=p.orderNotionalUsdt,"策略单笔或总敞口参数无效");
  tradingAssert(Array.isArray(p.allowedSymbols)&&p.allowedSymbols.length>0&&p.allowedSymbols.length<=100&&p.allowedSymbols.every(s=>typeof s==="string"&&/^[A-Z0-9]{2,25}USDT$/.test(s)),"请明确配置策略允许交易的品种");
  tradingAssert(Number.isFinite(p.holdMs)&&p.holdMs>=1000&&p.holdMs<=86400000,"策略持仓时长无效");
  for(const v of [p.stopLossPercent,p.takeProfitPercent])tradingAssert(v===undefined||Number.isFinite(v)&&v>0&&v<100,"价格止盈止损参数无效");
  return {maxPositions:p.maxPositions,orderNotionalUsdt:p.orderNotionalUsdt,maxGrossNotionalUsdt:p.maxGrossNotionalUsdt,allowedSymbols:[...new Set(p.allowedSymbols)].sort(),holdMs:p.holdMs,...(p.stopLossPercent!==undefined?{stopLossPercent:p.stopLossPercent}:{}),...(p.takeProfitPercent!==undefined?{takeProfitPercent:p.takeProfitPercent}:{})};
}

// Signals have no exchange adapter or credential access. The atomic PAPER ledger
// remains the only fill/reservation/position writer and protection owns all exits.
export async function runStrategyPaperPipeline(db:PaperDb,binding:StrategyBinding,market:readonly SimpleReboundMarketRow[],marks:Map<string,number>,now=Date.now()) {
  validateExecutionBinding(binding.environment,binding.account_id);
  tradingAssert(binding.environment==="PAPER","PAPER 策略拒绝 LIVE，不能自动回退环境");
  const policy=parseStrategyRiskPolicy(JSON.parse(binding.policy_json));
  const positions=(await db.prepare("SELECT p.* FROM paper_positions p JOIN paper_accounts a ON a.id=p.paper_account_id WHERE p.owner_email=? AND a.account_id=? AND p.manager_key=? AND p.status='OPEN' ORDER BY p.id").bind(binding.owner_email,binding.account_id,`STRATEGY:${binding.strategy_id}`).all<{symbol:string;entry_price:number;opened_at:number;quantity:number}>()).results;
  const slots=Array.from({length:5},(_,i)=>positions[i]?{slotId:i+1,symbol:positions[i].symbol,entryPrice:positions[i].entry_price,openedAtMs:positions[i].opened_at}:null);
  const eligible=market.filter(row=>policy.allowedSymbols.includes(row.symbol)&&marks.has(row.symbol));
  const result=runSimpleReboundCycle({market:eligible,slots,nowMs:now});
  const decisions:{symbol:string;outcome:string;reason:string;requestId?:string}[]=[];
  if(!binding.enabled)return {environment:"PAPER",strategyId:binding.strategy_id,decisions,paused:true,positions:positions.length};
  for(const plan of result.orderPlans){
    const signalAt=market.find(row=>row.symbol===plan.symbol)?.eventAtMs;
    if(!signalAt||now-signalAt>5000||signalAt>now+2000){decisions.push({symbol:plan.symbol,outcome:"BLOCKED",reason:"行情时间缺失或过期"});continue;}
    // One entry opportunity per source minute, independent of retry/runner time.
    const requestId=`STRATEGY-${binding.strategy_id}-V${binding.config_version}-${plan.symbol}-${Math.floor(signalAt/60000)}`;
    if(await db.prepare("SELECT event_id FROM paper_execution_events WHERE request_key=?").bind(`${binding.owner_email}:${binding.account_id}:${requestId}`).first()){
      decisions.push({symbol:plan.symbol,outcome:"DUPLICATE",reason:"该信号已执行",requestId});continue;
    }
    try{
      const price=marks.get(plan.symbol)!;
      const rule=market.find(row=>row.symbol===plan.symbol)?.contractRule;
      tradingAssert(rule,"系统缓存缺少合约数量和金额规则");
      const quantity=normalizeEntryQuantity(policy.orderNotionalUsdt,price,rule);
      const owned=(await db.prepare("SELECT p.symbol,p.quantity,p.entry_price FROM paper_positions p JOIN paper_accounts a ON a.id=p.paper_account_id WHERE p.owner_email=? AND a.account_id=? AND p.manager_key=? AND p.status='OPEN'").bind(binding.owner_email,binding.account_id,`STRATEGY:${binding.strategy_id}`).all<{symbol:string;quantity:number;entry_price:number}>()).results;
      tradingAssert(owned.length<policy.maxPositions,"策略持仓席位已满");
      tradingAssert(owned.reduce((n,p)=>n+p.quantity*p.entry_price,0)+policy.orderNotionalUsdt<=policy.maxGrossNotionalUsdt+1e-8,"超过策略总敞口上限");
      await executePaper(db,{owner:binding.owner_email,accountId:binding.account_id,symbol:plan.symbol,direction:"LONG",quantity,price,requestId,orderType:"MARKET",strategyId:binding.strategy_id,configVersion:binding.config_version,managerKey:`STRATEGY:${binding.strategy_id}`,bindingRevision:binding.revision,sourceBusiness:"STRATEGY",exitPolicy:{model:"SIMPLE_REBOUND",holdMs:policy.holdMs},takeProfitPlan:policy.takeProfitPercent?[price*(1+policy.takeProfitPercent/100)]:[],stopLossPlan:policy.stopLossPercent?[price*(1-policy.stopLossPercent/100)]:[]});
      decisions.push({symbol:plan.symbol,outcome:"FILLED",reason:"统一风控通过，PAPER 成交并移交后台仓位保护",requestId});
    }catch(error){decisions.push({symbol:plan.symbol,outcome:"BLOCKED",reason:error instanceof Error?error.message:"执行失败",requestId});}
  }
  if(!result.orderPlans.length)decisions.push({symbol:"*",outcome:"WAIT",reason:positions.length>=policy.maxPositions?"策略持仓席位已满":"允许品种未产生满足条件的新信号"});
  return {environment:"PAPER",strategyId:binding.strategy_id,positions:positions.length,marketRows:eligible.length,signals:result.signals.length,decisions};
}
