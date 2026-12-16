import {parseTrendExitSettings,defaultTrendExitSettings,type TrendExitSettings} from "./trend-scale-exit.ts";
import { executePaper, type PaperDb } from "./paper-ledger.ts";
import { runSimpleReboundCycle } from "./simple-rebound-runner.ts";
import type { SimpleReboundMarketRow } from "./simple-rebound-scanner.ts";
import { tradingAssert, validateExecutionBinding } from "./unified-trading-policy.ts";
import {strategyEntryQuantity,type StrategySizingMode} from "./strategy-order-sizing.ts";
import {QUICK_TREND_MODEL,MAX_QUICK_STRATEGY_POSITIONS,quickTrendSignal,quickExitPolicy,type QuickMarketRow} from "./quick-three-minute.ts";

export type StrategyBinding = {
  strategy_id:number;owner_email:string;environment:"PAPER"|"LIVE";account_id:string;
  enabled:number;config_version:number;policy_json:string;revision:number;updated_at?:number;
};
export type StrategyRiskPolicy = {exitSettings?:TrendExitSettings;minimumOrderMultiplier?:number;maxPositions:number;orderNotionalUsdt:number;maxGrossNotionalUsdt:number;/** @deprecated Audit compatibility only; not a risk limit. */maxTotalQuantity?:unknown;allowedSymbols:string[];holdMs:number;stopLossPercent?:number;takeProfitPercent?:number;model?:typeof QUICK_TREND_MODEL;sizingMode?:StrategySizingMode};
export function parseStrategyRiskPolicy(value:unknown):StrategyRiskPolicy {
  const p=value as StrategyRiskPolicy;
  tradingAssert(p&&Number.isInteger(p.maxPositions)&&p.maxPositions>=1&&p.maxPositions<=(p.model===QUICK_TREND_MODEL?MAX_QUICK_STRATEGY_POSITIONS:5),`同时持仓合约数上限须为 1–${p.model===QUICK_TREND_MODEL?MAX_QUICK_STRATEGY_POSITIONS:5} 的整数`);
  tradingAssert(p.sizingMode===undefined||p.sizingMode==="FIXED_NOTIONAL"||p.sizingMode==="EXCHANGE_MINIMUM","下单数量模式无效");
  tradingAssert(p.minimumOrderMultiplier===undefined||Number.isInteger(p.minimumOrderMultiplier)&&p.minimumOrderMultiplier>=1&&p.minimumOrderMultiplier<=10,"最小订单倍数须为1–10的整数");
  tradingAssert(p.minimumOrderMultiplier===undefined||p.minimumOrderMultiplier===1||p.sizingMode==="EXCHANGE_MINIMUM","固定金额模式不能使用最小订单倍数");
  tradingAssert(Number.isFinite(p.orderNotionalUsdt)&&p.orderNotionalUsdt>0&&Number.isFinite(p.maxGrossNotionalUsdt)&&p.maxGrossNotionalUsdt>0,"策略单笔或总敞口参数无效");
  tradingAssert(p.sizingMode==="EXCHANGE_MINIMUM"||p.maxGrossNotionalUsdt>=p.orderNotionalUsdt,`单笔名义金额 ${p.orderNotionalUsdt} USDT 超过策略总名义敞口 ${p.maxGrossNotionalUsdt} USDT`);
  tradingAssert(Array.isArray(p.allowedSymbols)&&p.allowedSymbols.length>0&&p.allowedSymbols.length<=100&&p.allowedSymbols.every(s=>typeof s==="string"&&/^[A-Z0-9]{2,25}USDT$/.test(s)),"请明确配置策略允许交易的品种");
  tradingAssert(Number.isFinite(p.holdMs)&&p.holdMs>=1000&&p.holdMs<=86400000,"策略持仓时长无效");
  for(const v of [p.stopLossPercent,p.takeProfitPercent])tradingAssert(v===undefined||Number.isFinite(v)&&v>0&&v<100,"价格止盈止损参数无效");
  tradingAssert(p.model===undefined||p.model===QUICK_TREND_MODEL,"策略模型版本无效");
  return {...(p.minimumOrderMultiplier!==undefined&&p.minimumOrderMultiplier>1?{minimumOrderMultiplier:p.minimumOrderMultiplier}:{}),...(p.exitSettings!==undefined?{exitSettings:parseTrendExitSettings(p.exitSettings)}:{}),maxPositions:p.maxPositions,...(p.maxTotalQuantity!==undefined?{maxTotalQuantity:p.maxTotalQuantity}:{}),orderNotionalUsdt:p.orderNotionalUsdt,maxGrossNotionalUsdt:p.maxGrossNotionalUsdt,allowedSymbols:[...new Set(p.allowedSymbols)].sort(),holdMs:p.holdMs,...(p.stopLossPercent!==undefined?{stopLossPercent:p.stopLossPercent}:{}),...(p.model!==QUICK_TREND_MODEL&&p.takeProfitPercent!==undefined?{takeProfitPercent:p.takeProfitPercent}:{}),...(p.model?{model:p.model}:{}),...(p.sizingMode==="EXCHANGE_MINIMUM"?{sizingMode:p.sizingMode}:{})};
}

export async function runQuickPaperPipeline(db:PaperDb,binding:StrategyBinding,market:QuickMarketRow[],now=Date.now()){
  tradingAssert(binding.environment==="PAPER","虚拟策略拒绝实盘环境");
  const policy=parseStrategyRiskPolicy(JSON.parse(binding.policy_json)),decisions:{symbol:string;outcome:string;reason:string}[]=[];
  if(!binding.enabled)return {environment:"PAPER",decisions,paused:true};
  let occupiedSlots=(await db.prepare("SELECT COUNT(*) AS n FROM paper_positions p JOIN paper_accounts a ON a.id=p.paper_account_id WHERE p.owner_email=? AND a.account_id=? AND p.manager_key=? AND p.status='OPEN'").bind(binding.owner_email,binding.account_id,`STRATEGY:${binding.strategy_id}`).first<{n:number}>())?.n??0;
  for(const symbol of policy.allowedSymbols){
    if(occupiedSlots>=policy.maxPositions){decisions.push({symbol:"*",outcome:"WAIT",reason:"策略持仓席位已满"});break;}
    const row=market.find(r=>r.symbol===symbol),signal=row&&quickTrendSignal(row,now);
    if(!row||!signal){decisions.push({symbol,outcome:"WAIT",reason:row?"前三根15分钟K线趋势持平或入场结构已失效":"等待完整、连续且新鲜的15分钟K线缓存"});continue;}
    try{
      const requestId=`QUICK-${binding.strategy_id}-V${binding.config_version}-${symbol}-${signal.candleAt}`;
      if(await db.prepare("SELECT event_id FROM paper_execution_events WHERE request_key=?").bind(`${binding.owner_email}:${binding.account_id}:${requestId}`).first()){
        decisions.push({symbol,outcome:"DUPLICATE",reason:"本根15分钟K线信号已经执行"});continue;
      }
      const occupied=await db.prepare("SELECT id FROM paper_positions WHERE owner_email=? AND symbol=? AND paper_account_id=(SELECT id FROM paper_accounts WHERE owner_email=? AND account_id=?) AND status='OPEN' UNION ALL SELECT id FROM paper_orders WHERE owner_email=? AND symbol=? AND paper_account_id=(SELECT id FROM paper_accounts WHERE owner_email=? AND account_id=?) AND status='NEW' LIMIT 1").bind(binding.owner_email,symbol,binding.owner_email,binding.account_id,binding.owner_email,symbol,binding.owner_email,binding.account_id).first();
      tradingAssert(!occupied,"该合约已有持仓或在途订单");
      const factor=signal.direction==="LONG"?1:-1;
      await executePaper(db,{owner:binding.owner_email,accountId:binding.account_id,symbol,direction:signal.direction,quantity:strategyEntryQuantity(policy.orderNotionalUsdt,row.price,row.rule,policy.sizingMode,policy.minimumOrderMultiplier),price:row.price,requestId,orderType:"MARKET",strategyId:binding.strategy_id,configVersion:binding.config_version,managerKey:`STRATEGY:${binding.strategy_id}`,bindingRevision:binding.revision,sourceBusiness:"STRATEGY",exitPolicy:{...quickExitPolicy(signal.structurePrice,policy.exitSettings??defaultTrendExitSettings()),quantityRule:row.rule},takeProfitPlan:[],stopLossPlan:policy.stopLossPercent?[row.price*(1-factor*policy.stopLossPercent/100)]:[]});
      decisions.push({symbol,outcome:"FILLED",reason:`15分钟趋势${signal.direction==="LONG"?"做多":"做空"}，移交统一仓位管理`});
      occupiedSlots++;
    }catch(error){decisions.push({symbol,outcome:"BLOCKED",reason:error instanceof Error?error.message:"快单准入失败"});}
  }
  return {environment:"PAPER",strategyId:binding.strategy_id,decisions};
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
      const quantity=strategyEntryQuantity(policy.orderNotionalUsdt,price,rule,policy.sizingMode,policy.minimumOrderMultiplier);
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
