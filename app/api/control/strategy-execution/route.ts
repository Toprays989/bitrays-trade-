import { env } from "cloudflare:workers";
import { isResponse,requirePermission } from "../shared";
import { parseStrategyRiskPolicy } from "../../../../lib/strategy-paper-pipeline";
import { tradingAssert,validateExecutionBinding } from "../../../../lib/unified-trading-policy";
import { saveStrategyBinding } from "../../../../lib/strategy-execution-binding";
export const dynamic="force-dynamic";

export async function GET(request:Request){
  const user=await requirePermission(request,"trade:dashboard:view");if(isResponse(user))return user;
  const [strategies,bindings,accounts,exits]=await Promise.all([
    env.DB.prepare("SELECT id,name,strategy_type,published_version FROM strategies WHERE owner_email=? AND strategy_type='SIMPLE_REBOUND' AND status<>'ARCHIVED'").bind(user.email).all(),
    env.DB.prepare("SELECT * FROM strategy_execution_bindings WHERE owner_email=?").bind(user.email).all(),
    env.DB.prepare("SELECT account_id,name,max_open_positions,max_entry_notional_usdt,max_gross_notional_usdt FROM paper_accounts WHERE owner_email=? AND status='ACTIVE'").bind(user.email).all(),
    env.DB.prepare("SELECT symbol,position_side,request_id,status,requested_quantity,filled_quantity,updated_at FROM unified_exit_commands WHERE json_valid(account_key) AND json_extract(account_key,'$[1]')=? AND status IN ('SUBMITTING','UNKNOWN','PARTIAL') ORDER BY updated_at DESC LIMIT 50").bind(user.email).all(),
  ]);
  return Response.json({strategies:strategies.results,bindings:bindings.results,accounts:accounts.results,exits:exits.results,liveReady:false});
}

export async function PATCH(request:Request){
  const user=await requirePermission(request,"trade:strategy:edit");if(isResponse(user))return user;
  try{
    tradingAssert(request.headers.get("sec-fetch-site")!=="cross-site"&&request.headers.get("content-type")?.startsWith("application/json"),"请通过站内 JSON 操作策略执行绑定");
    const body=await request.json() as Record<string,unknown>;
    const id=Number(body.strategyId);
    tradingAssert(Number.isSafeInteger(id)&&id>0,"策略编号无效");
    const strategy=await env.DB.prepare("SELECT id,published_version,status FROM strategies WHERE id=? AND owner_email=? AND strategy_type='SIMPLE_REBOUND'").bind(id,user.email).first<{id:number;published_version:number;status:string}>();
    tradingAssert(strategy&&strategy.status!=="ARCHIVED","策略不存在或已归档");
    const prior=await env.DB.prepare("SELECT * FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=?").bind(id,user.email).first<{revision:number;environment:string;account_id:string;config_version:number;policy_json:string;enabled:number}>();
    if(prior)tradingAssert(Number(body.revision)===prior.revision,"执行配置已被修改，请刷新后重试");
    const now=Date.now();
    if(body.action==="PAUSE"){
      tradingAssert(prior,"执行绑定不存在");
      const result=await env.DB.prepare("UPDATE strategy_execution_bindings SET enabled=0,revision=revision+1,updated_at=? WHERE strategy_id=? AND owner_email=? AND revision=?").bind(now,id,user.email,prior.revision).run();
      tradingAssert(result.meta.changes===1,"执行配置已变化");
      return Response.json({environment:prior.environment,enabled:false,message:"已停止新增风险，现有仓位仍由后台保护；未成交策略挂单将撤销"});
    }
    tradingAssert(body.action==="SAVE"||body.action==="START","执行操作无效");
    const account=String(body.accountId??"").trim().toUpperCase();
    const environment=validateExecutionBinding(body.environment,account);
    tradingAssert(environment==="PAPER","新统一执行链路目前只开放 PAPER 验证；LIVE 自动启动保持关闭");
    const policy=parseStrategyRiskPolicy(body.policy);
    const liveLeg=await env.DB.prepare("SELECT id FROM simple_rebound_slots WHERE strategy_id=? AND owner_email=? UNION ALL SELECT p.id FROM live_positions p JOIN strategy_execution_traces t ON t.position_id=CAST(p.id AS TEXT) AND t.owner_email=p.owner_email WHERE t.strategy_id=? AND p.owner_email=? AND p.status IN ('OPEN','EXECUTION_UNKNOWN') LIMIT 1").bind(id,user.email,id,user.email).first();
    tradingAssert(!liveLeg,"策略仍有实盘仓位或席位，必须先由原管理器完成退出，不能切换执行绑定");
    const a=await env.DB.prepare("SELECT id FROM paper_accounts WHERE owner_email=? AND account_id=? AND status='ACTIVE'").bind(user.email,account).first();
    tradingAssert(a,"PAPER 账户不存在或已暂停");
    const held=await env.DB.prepare("SELECT id FROM paper_positions WHERE owner_email=? AND manager_key=? AND status='OPEN' UNION ALL SELECT id FROM paper_orders WHERE owner_email=? AND manager_key=? AND status='NEW' LIMIT 1").bind(user.email,`STRATEGY:${id}`,user.email,`STRATEGY:${id}`).first();
    if(held&&prior)tradingAssert(prior.account_id===account&&prior.environment===environment&&prior.config_version===strategy.published_version&&prior.policy_json===JSON.stringify(policy),"仍有仓位或挂单，必须沿用已冻结的账户、版本和保护参数");
    if(body.action==="START"){
      const trader=await requirePermission(request,"trade:manual:create");if(isResponse(trader))return trader;
      const heartbeat=await env.DB.prepare("SELECT seen,errors FROM paper_runner_heartbeat WHERE id=1").first<{seen:number;errors:number}>();
      tradingAssert(heartbeat&&now-heartbeat.seen<20000&&!heartbeat.errors,"后台仓位保护未就绪，不能启动策略");
    }
    await saveStrategyBinding(env.DB,{strategyId:id,owner:user.email,accountId:account,enabled:body.action==="START",configVersion:strategy.published_version,policy,expectedRevision:prior?.revision??-1});
    return Response.json({environment,enabled:body.action==="START"});
  }catch(error){return Response.json({error:error instanceof Error?error.message:"执行配置失败"},{status:409});}
}
