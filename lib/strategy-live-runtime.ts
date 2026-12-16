import {env} from "cloudflare:workers";
import {loadSimpleReboundMarketRows} from "./simple-rebound-market-adapter";
import {runSimpleReboundCycle} from "./simple-rebound-runner";
import {getBinanceLiveAccountBalance,getLiveAccountPositionSnapshots} from "./binance-usdm-live";
import {deskRule} from "./desk-market";
import {strategyLiveContext} from "./strategy-live-context";
import {parseLiveStrategyPolicy,buildStrategyDeskPlan} from "./strategy-live-policy";
import {reserveStrategyLivePlan} from "./strategy-live-admission";
import type {StrategyBinding} from "./strategy-paper-pipeline";
import {tradingAssert} from "./unified-trading-policy";
import {loadQuickStrategyMarket} from "./quick-strategy-market";
import {QUICK_TREND_MODEL,quickTrendSignal,type QuickMarketRow,type QuickSignal} from "./quick-three-minute";
import {recordFlatLiveFillCoverage} from './live-fill-coverage';

export async function runBoundLiveStrategies(strategyId?:number){
 const bindings=(await env.DB.prepare("SELECT b.* FROM strategy_execution_bindings b JOIN strategies s ON s.id=b.strategy_id WHERE b.environment='LIVE' AND s.strategy_type='SIMPLE_REBOUND' AND (? IS NULL OR b.strategy_id=?) ORDER BY coalesce(b.last_seen,0),b.strategy_id LIMIT 10").bind(strategyId??null,strategyId??null).all<StrategyBinding>()).results;
 if(!bindings.length)return null;
 const results=[];
 let protecting=false;
 let entering=false;
 // Risk snapshots continue for paused/archived bindings with owned positions.
 let market:Awaited<ReturnType<typeof loadSimpleReboundMarketRows>>|undefined;
 let quick:QuickMarketRow[]|undefined;
 for(const binding of bindings){
  const decisions:{symbol:string;outcome:string;reason:string}[]=[];
  try{
   const owned=(await env.DB.prepare("SELECT d.* FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id WHERE j.strategy_id=? AND (d.active=1 OR json_extract(d.state,'$.leg') IS NOT NULL OR json_extract(d.state,'$.ticket') IS NOT NULL)").bind(binding.strategy_id).all<{id:string;config:string;state:string}>()).results;
   const archived=await env.DB.prepare("SELECT id FROM strategies WHERE id=? AND status NOT IN ('READY','PAUSED','RUNNING')").bind(binding.strategy_id).first();
   protecting||=owned.length>0;
   if((!binding.enabled||archived)&&!owned.length) {
    const result={environment:"LIVE",strategyId:binding.strategy_id,paused:true};
    await env.DB.prepare("UPDATE strategy_execution_bindings SET last_seen=?,last_result_json=? WHERE strategy_id=? AND revision=?").bind(Date.now(),JSON.stringify(result),binding.strategy_id,binding.revision).run();
    results.push(result);continue;
   }
   entering||=!!binding.enabled&&!archived;
   const context=await strategyLiveContext(binding.owner_email,binding.account_id,!!binding.enabled&&!archived);
   const now=Date.now(),prior=await env.DB.prepare("SELECT seen FROM strategy_live_account_snapshots WHERE owner_email=? AND account_id=?").bind(binding.owner_email,binding.account_id).first<{seen:number}>();
   if(!prior||now-prior.seen>10000||prior.seen<(binding.updated_at??0)){
    const observedAt=Date.now(),book=await getLiveAccountPositionSnapshots(context.keys);
    const wallet=await getBinanceLiveAccountBalance(context.keys);
    tradingAssert(wallet.canTrade,"币安账户当前不允许交易，请检查账户交易权限");
    tradingAssert(Number.isFinite(wallet.totalMarginBalance)&&wallet.totalMarginBalance>0,"币安合约账户权益不足，无法新增风险");
    tradingAssert(Number.isFinite(wallet.availableBalance)&&wallet.availableBalance>=0,"币安可用保证金异常或为负，无法新增风险");
    const day=new Date(now).toISOString().slice(0,10);
    await env.DB.prepare(`INSERT INTO strategy_live_account_snapshots(owner_email,account_id,day_key,opening_equity,peak_equity,equity,available,position_count,seen,position_keys_json) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_email,account_id) DO UPDATE SET opening_equity=CASE WHEN day_key=excluded.day_key THEN opening_equity ELSE excluded.equity END,peak_equity=CASE WHEN day_key=excluded.day_key THEN MAX(peak_equity,excluded.equity) ELSE excluded.equity END,day_key=excluded.day_key,equity=excluded.equity,available=excluded.available,position_count=excluded.position_count,seen=excluded.seen,position_keys_json=excluded.position_keys_json WHERE strategy_live_account_snapshots.seen<=excluded.seen`).bind(binding.owner_email,binding.account_id,day,wallet.totalMarginBalance,wallet.totalMarginBalance,wallet.totalMarginBalance,wallet.availableBalance,book.positions.length,observedAt,JSON.stringify(book.positions.map(p=>`${p.symbol}:${p.positionSide}`))).run();
    await recordFlatLiveFillCoverage(env.DB,binding.owner_email,binding.account_id);
   }
   if(!binding.enabled||archived){decisions.push({symbol:"*",outcome:"PAUSED",reason:"停止新增风险，已有 DESK 仓位继续保护"});}
   else{
    const heartbeat=await env.DB.prepare("SELECT seen FROM desk_heartbeat WHERE id=1").first<{seen:number}>();
    tradingAssert(heartbeat&&Date.now()-heartbeat.seen<20000,"实盘仓位执行器离线，禁止新增风险");
    const policy=parseLiveStrategyPolicy(JSON.parse(binding.policy_json));
    tradingAssert(policy.leverage<=Math.min(context.account.maxLeverage,context.credential.maxLeverage)&&(policy.sizingMode==="EXCHANGE_MINIMUM"||policy.orderNotionalUsdt<=context.credential.maxOrderNotionalUsdt),"策略单笔金额或杠杆超出账户上限");
    if(policy.model===QUICK_TREND_MODEL){
     const symbols=[...new Set(bindings.filter(b=>b.enabled&&JSON.parse(b.policy_json).model===QUICK_TREND_MODEL).flatMap(b=>JSON.parse(b.policy_json).allowedSymbols as string[]))];
     quick??=await loadQuickStrategyMarket(symbols);
    }else market??=await loadSimpleReboundMarketRows();
    const slots=Array.from({length:5},(_,i)=>owned[i]?{slotId:i+1,symbol:(JSON.parse(owned[i].config)).symbol,entryPrice:(JSON.parse(owned[i].state)).leg?.price??1,openedAtMs:Date.now()}:null);
    const ownedSymbols=new Set(owned.map(o=>JSON.parse(o.config).symbol as string));
    const ownedDirections=new Set(owned.map(o=>{const p=JSON.parse(o.config);return `${p.symbol}:${p.side}`;}));
    const signal=policy.model===QUICK_TREND_MODEL?{orderPlans:quick!.filter(row=>policy.allowedSymbols.includes(row.symbol)).map(row=>quickTrendSignal(row)).filter((s):s is QuickSignal=>!!s&&!ownedDirections.has(`${s.symbol}:${s.direction}`))}:runSimpleReboundCycle({market:market!.filter(row=>policy.allowedSymbols.includes(row.symbol)),slots,nowMs:Date.now()});
    const reservedSymbols=new Set(ownedSymbols);
    for(const candidate of signal.orderPlans){
     if(!reservedSymbols.has(candidate.symbol)&&reservedSymbols.size>=policy.maxPositions){decisions.push({symbol:candidate.symbol,outcome:"WAIT",reason:"策略持仓合约席位已满"});continue;}
     try{
      tradingAssert(!ownedSymbols.has(candidate.symbol)||context.credential.positionMode==='HEDGE',"保留反向仓需要 Binance 双向持仓模式；本次未下单");
      if(ownedSymbols.has(candidate.symbol))tradingAssert(await env.DB.prepare('SELECT id FROM strategy_directional_rollout WHERE id=1 AND live_enabled=1').first(),"双向仓位发布校验尚未完成，原仓位继续保护");
      const fast="candleAt" in candidate?candidate:undefined;
      const source=fast?{eventAtMs:fast.signalAt}:market!.find(row=>row.symbol===candidate.symbol);tradingAssert(source?.eventAtMs,"缺少缓存行情时间");
      const rule=await deskRule("BINANCE_USDM",candidate.symbol);
      const signalId=fast?`QUICK-LIVE-${binding.strategy_id}-V${binding.config_version}-${candidate.symbol}-${fast.candleAt}`:`LIVE-${binding.strategy_id}-V${binding.config_version}-${candidate.symbol}-${Math.floor(source.eventAtMs/60000)}`;
      const built=buildStrategyDeskPlan({strategyId:binding.strategy_id,bindingRevision:binding.revision,configVersion:binding.config_version,signalId,accountId:binding.account_id,credentialId:context.credential.id,policy,rule,signalAt:source.eventAtMs,signal:fast});
      tradingAssert(built.plan.cap<=context.credential.maxOrderNotionalUsdt,`执行预留名义金额 ${Number(built.plan.cap.toFixed(6))} USDT 超过密钥单笔上限 ${context.credential.maxOrderNotionalUsdt} USDT（策略单笔上限 ${policy.orderNotionalUsdt} USDT），未下单`);
      const admitted=await reserveStrategyLivePlan(env.DB,{owner:binding.owner_email,accountId:binding.account_id,credentialIv:context.credential.apiKeyIv,signalId,strategyId:binding.strategy_id,configVersion:binding.config_version,bindingRevision:binding.revision,policy,...built,reservePercent:context.account.reservePercent,equityLimit:context.account.equityLimit,maxSymbolMarginPercent:context.account.maxSymbolMarginPercent,dailyLossLimitPercent:context.account.dailyLossLimitPercent});
      decisions.push({symbol:candidate.symbol,outcome:admitted.replayed?"DUPLICATE":"QUEUED",reason:admitted.replayed?`本根15分钟K线信号已处理（DESK #${admitted.id}），不重复提交；后续新K线继续评估`:`DESK #${admitted.id} 已预留预算，等待实盘执行与成交对账`});
      if(!admitted.replayed)reservedSymbols.add(candidate.symbol);
     }catch(error){decisions.push({symbol:candidate.symbol,outcome:"BLOCKED",reason:error instanceof Error?error.message:"准入失败"});}
    }
    if(!signal.orderPlans.length)decisions.push({symbol:"*",outcome:"WAIT",reason:policy.model===QUICK_TREND_MODEL?"等待新方向趋势；已有同方向仓位或完整K线尚未就绪":"允许品种暂无新信号"});
   }
  }catch(error){decisions.push({symbol:"*",outcome:"BLOCKED",reason:error instanceof Error?error.message:"实盘策略检查失败"});}
  const result={environment:"LIVE",strategyId:binding.strategy_id,decisions};
  await env.DB.prepare("UPDATE strategy_execution_bindings SET last_seen=?,last_result_json=? WHERE strategy_id=? AND revision=?").bind(Date.now(),JSON.stringify(result),binding.strategy_id,binding.revision).run();
  results.push(result);
 }
 return {environment:"LIVE",readOnly:!protecting&&!entering,results};
}
