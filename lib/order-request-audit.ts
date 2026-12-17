import type {D1Database} from "@cloudflare/workers-types";
type AuditEnv={DB:Pick<D1Database,"prepare">;NQ_RELEASE_ID?:string};

const safe=(value:unknown,length=96)=>typeof value==="string" && /^[\w.:-]+$/.test(value) && value.length<=length?value:null;
const entries=new Set(["MANUAL_BOARD","MANUAL_LEGACY","SEMI_AUTO","MANUAL_GRID","TRADING_DESK","KRAKEN_POSITION","POSITION_DESK"]);
export async function auditOrder(request:Request,operator:string,environment:"PAPER"|"LIVE",run:()=>Promise<Response>,binding?:AuditEnv){
  const env=binding??(await import("cloudflare:workers")).env;
  const path=new URL(request.url).pathname;
  const body=await request.clone().json().catch(()=>null) ?? {};
  if(path.endsWith("/paper-trading") && body.action!=="PLACE_ORDER" ||
     path.endsWith("/desk") && !["SAVE","SUBMIT","START","ADD","CLOSE","PROTECT"].includes(body.action)) return run();
  const attempt=crypto.randomUUID(),now=Date.now();
  const source=entries.has(body.entryPoint)?body.entryPoint:body.orderContext?"SEMI_AUTO":path.endsWith("/live-orders")?"MANUAL_COMPAT_UNKNOWN":path.endsWith("/manual-grid")?"MANUAL_GRID":path.endsWith("/desk")?"TRADING_DESK":"PAPER_TRADING";
  const requestId=safe(body.idempotencyKey)??safe(body.requestId)??attempt;
  let account=safe(body.accountId)??safe(body.config?.accountId);
  if(environment==="LIVE"&&Number.isSafeInteger(body.credentialId)){
    const c=await env.DB.prepare("SELECT account_id FROM exchange_credentials WHERE id=? AND owner_email=?").bind(body.credentialId,operator).first<{account_id:string}>();
    account=c?.account_id??null;
  }
  if(!account && path.endsWith("/desk")&&safe(body.id)){
    account=(await env.DB.prepare("SELECT account FROM desk_plans WHERE id=? AND owner=?").bind(body.id,operator).first<{account:string}>())?.account??null;
  }
  await env.DB.prepare("INSERT INTO order_request_audit(attempt_id,request_id,operator,account,environment,entry_point,page_version,route,server_version,symbol,plan_id,outcome,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'RECEIVED',?,?)")
    .bind(attempt,requestId,operator,account,environment,source,safe(body.pageVersion)??"UNKNOWN",path,(env as unknown as {NQ_RELEASE_ID?:string}).NQ_RELEASE_ID??"UNKNOWN",safe(body.symbol)??safe(body.config?.symbol),path.endsWith("/desk")?safe(body.id):null,now,now).run();
  const result=environment==="LIVE"&&body.environment!==undefined&&body.environment!=="LIVE"
    ? Response.json({error:"实盘入口拒绝虚拟盘请求"},{status:409})
    : await run().catch(()=>Response.json({error:"请求处理异常，请按请求编号核对",executionUnknown:true},{status:503}));
  const data=await result.clone().json().catch(()=>({})) as {error?:string;code?:string;executionUnknown?:boolean;deskPlanId?:string;id?:string;duplicate?:boolean;replayed?:boolean;order?:{status?:string;clientOrderId?:string}};
  const outcome=data.executionUnknown?"UNKNOWN":!result.ok||data.order?.status==="REJECTED"?"REJECTED":data.replayed||data.duplicate?"REPLAY":environment==="PAPER"&&data.order?.status==="FILLED"?"FILLED":"ACCEPTED";
  await env.DB.prepare("UPDATE order_request_audit SET plan_id=coalesce(?,plan_id),client_order_id=?,outcome=?,http_status=?,reason=?,updated_at=? WHERE attempt_id=?")
    .bind(safe(data.deskPlanId)??(path.endsWith("/desk")?safe(data.id):null),safe(data.order?.clientOrderId),outcome,result.status,String(data.code??data.error??"").slice(0,250)||null,Date.now(),attempt).run();
  result.headers.set("x-order-request-id",requestId);
  return result;
}
