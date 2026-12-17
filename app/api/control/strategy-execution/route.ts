import { env } from "cloudflare:workers";
import { isResponse,requirePermission } from "../shared";
import { parseStrategyRiskPolicy } from "../../../../lib/strategy-paper-pipeline";
import { tradingAssert,validateExecutionBinding } from "../../../../lib/unified-trading-policy";
import { saveStrategyBinding,updateStrategySymbols } from "../../../../lib/strategy-execution-binding";
import {getDb} from "../../../../db";
import {tradingAccounts,exchangeCredentials} from "../../../../db/schema";
import {and,eq} from "drizzle-orm";
import {getTradeReadiness} from "../../../../lib/trade-readiness";
import {liveTradingAllowedByServer} from "../../../../lib/live-trading-control";
import {isSecureCredentialRequest} from "../../../../lib/credential-vault";
import {parseLiveStrategyPolicy,liveStrategyConfirmation} from "../../../../lib/strategy-live-policy";
import {strategyLiveContext} from "../../../../lib/strategy-live-context";
import {getBinanceLiveContractUniverse} from "../../../../lib/binance-usdm-live";
import {QUICK_TREND_MODEL} from "../../../../lib/quick-three-minute";
export const dynamic="force-dynamic";

export async function GET(request:Request){
  const user=await requirePermission(request,"trade:dashboard:view");if(isResponse(user))return user;
  const [strategies,bindings,accounts,exits,liveRows,serverAllowed,jobs]=await Promise.all([
    env.DB.prepare("SELECT id,name,strategy_type,published_version,status,json_extract(config_json,'$.model') AS model FROM strategies WHERE owner_email=? AND strategy_type='SIMPLE_REBOUND' AND status<>'ARCHIVED'").bind(user.email).all(),
    env.DB.prepare("SELECT * FROM strategy_execution_bindings WHERE owner_email=?").bind(user.email).all(),
    env.DB.prepare("SELECT account_id,name,max_open_positions,max_entry_notional_usdt,max_gross_notional_usdt FROM paper_accounts WHERE owner_email=? AND status='ACTIVE'").bind(user.email).all(),
    env.DB.prepare("SELECT symbol,position_side,request_id,status,requested_quantity,filled_quantity,updated_at FROM unified_exit_commands WHERE json_valid(account_key) AND json_extract(account_key,'$[1]')=? AND status IN ('SUBMITTING','UNKNOWN','PARTIAL') ORDER BY updated_at DESC LIMIT 50").bind(user.email).all(),
    getDb().select({a:tradingAccounts,c:exchangeCredentials}).from(tradingAccounts).innerJoin(exchangeCredentials,and(eq(exchangeCredentials.ownerEmail,tradingAccounts.ownerEmail),eq(exchangeCredentials.accountId,tradingAccounts.accountId))).where(and(eq(tradingAccounts.ownerEmail,user.email),eq(tradingAccounts.exchange,"BINANCE_USDM"),eq(tradingAccounts.accountType,"STRATEGY"))),
    liveTradingAllowedByServer(),
    env.DB.prepare("SELECT j.strategy_id,j.desk_plan_id,j.symbol,j.config_version,j.created_at,j.settlement_state,j.settlement_json,j.last_error,j.account_id,d.revision,d.active,d.state,json_extract(d.config,'$.strategy.exitPolicy.model') AS model FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id WHERE j.owner_email=? ORDER BY d.active DESC,j.created_at DESC LIMIT 50").bind(user.email).all(),
  ]);
  const secure=isSecureCredentialRequest(request);
  const liveAccounts=liveRows.map(({a,c})=>{
    const readiness=getTradeReadiness(a,c,serverAllowed);
    const blockers=[...readiness.blockers,...(!secure?["请通过系统认可的安全连接启用实盘"]:[]),...(a.riskLocked?["账户风控锁定"]:[]),...(a.executionMode!=="LIVE"||c.environment!=="LIVE"?["账户执行环境不是 LIVE"]:[])];
    return {account_id:a.accountId,name:a.name,liveReady:!blockers.length,blockers,maxLeverage:Math.min(a.maxLeverage,c.maxLeverage),maxOrderNotionalUsdt:c.maxOrderNotionalUsdt};
  });
  return Response.json({strategies:strategies.results,bindings:bindings.results,accounts:accounts.results,exits:exits.results,liveAccounts,liveReady:secure&&serverAllowed,jobs:jobs.results});
}

export async function PATCH(request:Request){
  const user=await requirePermission(request,"trade:strategy:edit");if(isResponse(user))return user;
  try{
    tradingAssert(request.headers.get("sec-fetch-site")!=="cross-site"&&request.headers.get("content-type")?.startsWith("application/json"),"请通过站内 JSON 操作策略执行绑定");
    const body=await request.json() as Record<string,unknown>;
    const id=Number(body.strategyId);
    tradingAssert(Number.isSafeInteger(id)&&id>0,"策略编号无效");
    const strategy=await env.DB.prepare("SELECT id,published_version,status,config_json FROM strategies WHERE id=? AND owner_email=? AND strategy_type='SIMPLE_REBOUND'").bind(id,user.email).first<{id:number;published_version:number;status:string;config_json:string}>();
    tradingAssert(strategy&&strategy.status!=="ARCHIVED","策略不存在或已归档");
    const prior=await env.DB.prepare("SELECT * FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=?").bind(id,user.email).first<{revision:number;environment:string;account_id:string;config_version:number;policy_json:string;enabled:number}>();
    if(prior)tradingAssert(Number(body.revision)===prior.revision,"执行配置已被修改，请刷新后重试");
    const now=Date.now();
    if(body.action==='SYMBOLS'){
      tradingAssert(JSON.parse(strategy.config_json).model!=='BTC_5M_MARGIN_PAPER','BTC 波段实验仅支持 BTCUSDT');
      tradingAssert(prior,'请先配置执行绑定');
      const policy=parseStrategyRiskPolicy({...JSON.parse(prior.policy_json),allowedSymbols:body.allowedSymbols});
      const catalog=new Set((await getBinanceLiveContractUniverse()).map(c=>c.symbol));
      tradingAssert(policy.allowedSymbols.every(s=>catalog.has(s)),'所选合约已停用或不在系统币安合约列表中');
      if(prior.environment==='LIVE'){
        for(const permission of ['trade:live_order:create','trade:automation:run'] as const){const allowed=await requirePermission(request,permission);if(isResponse(allowed))return allowed;}
        tradingAssert(isSecureCredentialRequest(request),'请通过系统认可的安全连接修改实盘合约');
        tradingAssert(body.confirmation===liveStrategyConfirmation(prior.account_id,id,prior.config_version),'实盘确认口令不匹配');
      }
      await updateStrategySymbols(env.DB,{strategyId:id,owner:user.email,expectedRevision:prior.revision,symbols:policy.allowedSymbols});
      return Response.json({message:'合约列表已更新，运行状态和资金上限不变；已持仓合约继续受保护，新增合约等待缓存就绪后评估'});
    }
    if(body.action==="PAUSE"){
      tradingAssert(prior,"执行绑定不存在");
      const result=await env.DB.prepare("UPDATE strategy_execution_bindings SET enabled=0,revision=revision+1,updated_at=? WHERE strategy_id=? AND owner_email=? AND revision=?").bind(now,id,user.email,prior.revision).run();
      tradingAssert(result.meta.changes===1,"执行配置已变化");
      return Response.json({environment:prior.environment,enabled:false,message:"已停止新增风险，现有仓位仍由后台保护；未成交策略挂单将撤销"});
    }
    tradingAssert(body.action==="SAVE"||body.action==="START","执行操作无效");
    const account=body.environment==="PAPER"?String(body.accountId??"").trim().toUpperCase():String(body.accountId??"").trim();
    if(JSON.parse(strategy.config_json).model==="BTC_5M_MARGIN_PAPER"){
      tradingAssert(body.environment==="PAPER"&&prior?.environment==="PAPER"&&prior.account_id===account,"BTC 波段实验仅使用已绑定的虚拟账户");
      tradingAssert(body.action==="START","BTC 波段实验使用冻结的 5 分钟规则");
      const perm=await requirePermission(request,"trade:manual:create");if(isResponse(perm))return perm;
      const health=await env.DB.prepare("SELECT seen,errors FROM paper_runner_heartbeat WHERE id=1").first<{seen:number;errors:number}>();
      tradingAssert(health&&now-health.seen<20000&&!health.errors,"虚拟保护后台尚未就绪");
      const result=await env.DB.prepare("UPDATE strategy_execution_bindings SET enabled=1,revision=revision+1,updated_at=? WHERE strategy_id=? AND owner_email=? AND revision=? AND environment='PAPER'").bind(now,id,user.email,prior.revision).run();
      tradingAssert(result.meta.changes===1,"执行配置已变化");
      return Response.json({environment:"PAPER",enabled:true});
    }
    const environment=validateExecutionBinding(body.environment,account);
    const policy=environment==="LIVE"?parseLiveStrategyPolicy(body.policy):parseStrategyRiskPolicy(body.policy);
    const publishedModel=JSON.parse(strategy.config_json).model;
    tradingAssert((policy.model===QUICK_TREND_MODEL)===(publishedModel===QUICK_TREND_MODEL),"执行模型与已发布策略不一致，请先在策略配置中发布3分钟趋势快单新版本");
    if(policy.model===QUICK_TREND_MODEL){
      const catalog=new Set((await getBinanceLiveContractUniverse()).map(c=>c.symbol));
      tradingAssert(policy.allowedSymbols.every(s=>catalog.has(s)),"所选合约已停用或不在系统币安合约列表中");
    }
    const liveLeg=await env.DB.prepare("SELECT id FROM simple_rebound_slots WHERE strategy_id=? AND owner_email=? UNION ALL SELECT p.id FROM live_positions p JOIN strategy_execution_traces t ON t.position_id=CAST(p.id AS TEXT) AND t.owner_email=p.owner_email WHERE t.strategy_id=? AND p.owner_email=? AND p.status IN ('OPEN','EXECUTION_UNKNOWN') LIMIT 1").bind(id,user.email,id,user.email).first();
    tradingAssert(!liveLeg,"策略仍有实盘仓位或席位，必须先由原管理器完成退出，不能切换执行绑定");
    if(environment==="PAPER"){
      const a=await env.DB.prepare("SELECT id FROM paper_accounts WHERE owner_email=? AND account_id=? AND status='ACTIVE'").bind(user.email,account).first();
      tradingAssert(a,"PAPER 账户不存在或已暂停");
    }else{
      const a=await env.DB.prepare("SELECT id FROM trading_accounts WHERE owner_email=? AND account_id=? AND account_type='STRATEGY' AND exchange='BINANCE_USDM' AND execution_mode='LIVE'").bind(user.email,account).first();
      tradingAssert(a,"Binance USDT 合约实盘子账户不存在");
    }
    const held=await env.DB.prepare("SELECT id FROM paper_positions WHERE owner_email=? AND manager_key=? AND status='OPEN' UNION ALL SELECT id FROM paper_orders WHERE owner_email=? AND manager_key=? AND status='NEW' LIMIT 1").bind(user.email,`STRATEGY:${id}`,user.email,`STRATEGY:${id}`).first();
    if(held&&prior)tradingAssert(prior.account_id===account&&prior.environment===environment&&(policy.model===QUICK_TREND_MODEL||prior.config_version===strategy.published_version&&prior.policy_json===JSON.stringify(policy)),"持仓期间不能切换账户或执行环境；新参数与规则版本仅用于后续开仓");
    const willRun=body.action==="START"||body.action==="SAVE"&&prior?.enabled===1&&policy.model===QUICK_TREND_MODEL&&prior.account_id===account&&prior.environment===environment;
    if(willRun){
      if(policy.model===QUICK_TREND_MODEL)tradingAssert(strategy.published_version>0&&["READY","PAUSED","RUNNING"].includes(strategy.status),"请先发布3分钟趋势快单规则，再启动自动下单");
      const trader=await requirePermission(request,"trade:manual:create");if(isResponse(trader))return trader;
      if(environment==="LIVE"){
        tradingAssert(["READY","PAUSED","RUNNING"].includes(strategy.status)&&strategy.published_version>0,"请先发布策略配置，草稿、退出中或异常策略不能实盘启动");
        for(const permission of ["trade:live_order:create","trade:automation:run","trade:position:close"] as const){const allowed=await requirePermission(request,permission);if(isResponse(allowed))return allowed;}
        tradingAssert(isSecureCredentialRequest(request),"请通过系统认可的安全连接启用实盘");
        tradingAssert(body.confirmation===liveStrategyConfirmation(account,id,strategy.published_version),"实盘确认口令不匹配，请核对账户、策略和发布版本");
        const context=await strategyLiveContext(user.email,account,true),p=parseLiveStrategyPolicy(policy);
        tradingAssert(p.leverage<=Math.min(context.account.maxLeverage,context.credential.maxLeverage)&&(p.sizingMode==="EXCHANGE_MINIMUM"||p.orderNotionalUsdt<=context.credential.maxOrderNotionalUsdt),"策略杠杆或单笔名义金额超过账户上限");
        const h=await env.DB.prepare("SELECT seen FROM desk_heartbeat WHERE id=1").first<{seen:number}>();tradingAssert(h&&now-h.seen<20000,"实盘执行器离线，不能启动策略");
      }else{
        const heartbeat=await env.DB.prepare("SELECT seen,errors FROM paper_runner_heartbeat WHERE id=1").first<{seen:number;errors:number}>();
        tradingAssert(heartbeat&&now-heartbeat.seen<20000&&!heartbeat.errors,"后台仓位保护未就绪，不能启动策略");
      }
    }
    if(body.strategyName!==undefined)tradingAssert(typeof body.strategyName==="string"&&body.strategyName.trim().length>0&&body.strategyName.trim().length<=120,"策略名称须为1–120个字符");
    await saveStrategyBinding(env.DB,{strategyId:id,owner:user.email,accountId:account,environment,enabled:willRun,configVersion:strategy.published_version,policy,expectedRevision:prior?.revision??-1,futureEntriesOnly:policy.model===QUICK_TREND_MODEL});
    if(typeof body.strategyName==="string")await env.DB.prepare("UPDATE strategies SET name=?,updated_at=? WHERE id=? AND owner_email=?").bind(body.strategyName.trim(),Date.now(),id,user.email).run();
    return Response.json({environment,enabled:willRun,message:willRun?"已应用新参数并继续运行；后续开仓使用新配置，现有仓位与已发送委托保留原保护规则":"已保存后续开仓配置；策略未启动，现有仓位继续使用原保护规则"});
  }catch(error){return Response.json({error:error instanceof Error?error.message:"执行配置失败"},{status:409});}
}
