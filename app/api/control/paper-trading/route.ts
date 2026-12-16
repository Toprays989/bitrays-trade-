import { env } from "cloudflare:workers";
import { and,desc,eq,inArray } from "drizzle-orm";
import { getDb } from "../../../../db";
import { paperAccounts,paperOrders,paperPositions,paperFills } from "../../../../db/schema";
import { executePaper,closePaper,changePaper } from "../../../../lib/paper-ledger";
import { paperCheck,paperLevels,type PaperDirection } from "../../../../lib/paper-execution-model";
import { paperMark,runPaperEngine } from "../../../../lib/paper-runtime";
import { isResponse,requirePermission } from "../shared";
export const dynamic="force-dynamic";

export async function GET(request:Request){
  const user=await requirePermission(request,"trade:dashboard:view");if(isResponse(user))return user;
  const db=getDb(),accountId=new URL(request.url).searchParams.get("accountId");
  const accounts=await db.select().from(paperAccounts).where(accountId?and(eq(paperAccounts.ownerEmail,user.email),eq(paperAccounts.accountId,accountId)):eq(paperAccounts.ownerEmail,user.email)).orderBy(desc(paperAccounts.updatedAt));
  const ids=accounts.map(a=>a.id);
  const [orders,positions,fills,heartbeat]=await Promise.all([
    ids.length?db.select().from(paperOrders).where(and(eq(paperOrders.ownerEmail,user.email),inArray(paperOrders.paperAccountId,ids))).orderBy(desc(paperOrders.createdAt)).limit(200):[],
    ids.length?db.select().from(paperPositions).where(and(eq(paperPositions.ownerEmail,user.email),inArray(paperPositions.paperAccountId,ids))).orderBy(desc(paperPositions.updatedAt)).limit(200):[],
    ids.length?db.select().from(paperFills).where(and(eq(paperFills.ownerEmail,user.email),inArray(paperFills.paperAccountId,ids))).orderBy(desc(paperFills.createdAt)).limit(200):[],
    env.DB.prepare("SELECT seen,checked,errors FROM paper_runner_heartbeat WHERE id=1").first<{seen:number;checked:number;errors:number}>(),
  ]);
  return Response.json({environment:"PAPER",accounts,orders,positions,fills,protection:{background:true,online:!!heartbeat&&Date.now()-heartbeat.seen<20000&&heartbeat.errors===0,...heartbeat}});
}
async function bodyOf(request:Request){
  paperCheck(request.headers.get("sec-fetch-site")!=="cross-site"&&request.headers.get("content-type")?.startsWith("application/json"),"请通过站内 JSON 请求操作虚拟盘");
  const body=await request.json() as Record<string,unknown>;
  paperCheck(body&&typeof body==="object"&&!Array.isArray(body),"虚拟请求体无效");
  paperCheck(body.environment===undefined||body.environment==="PAPER","虚拟接口拒绝 LIVE 环境");
  return body;
}
function key(body:Record<string,unknown>){
  const value=body.requestId??crypto.randomUUID();
  paperCheck(typeof value==="string"&&/^[A-Za-z0-9:_-]{8,160}$/.test(value),"虚拟请求编号无效");return value;
}
export async function POST(request:Request){
  const user=await requirePermission(request,"trade:manual:create");if(isResponse(user))return user;
  try{
    const body=await bodyOf(request),requestId=key(body);
    if(body.action==="EVALUATE_PROTECTION")return Response.json(await runPaperEngine(env.DB,user.email));
    if(body.action==="CREATE_ACCOUNT"){
      const accountId=String(body.accountId??"").trim().toUpperCase(),name=String(body.name??"").trim(),balance=Number(body.initialBalanceUsdt);
      paperCheck(/^PAPER-[A-Z0-9_-]{1,20}$/.test(accountId)&&name.length>0&&name.length<=80&&Number.isFinite(balance)&&balance>0,"虚拟账户编号、名称或本金无效");
      const [account]=await getDb().insert(paperAccounts).values({ownerEmail:user.email,accountId,name,initialBalanceUsdt:balance,balanceUsdt:balance,availableBalanceUsdt:balance,ledgerOpeningBalanceUsdt:balance,createdAt:new Date(),updatedAt:new Date()}).returning();
      return Response.json({environment:"PAPER",account},{status:201});
    }
    paperCheck(body.action==="PLACE_ORDER","虚拟盘操作无效");
    const heartbeat=await env.DB.prepare("SELECT seen,errors FROM paper_runner_heartbeat WHERE id=1").first<{seen:number;errors:number}>();
    paperCheck(heartbeat&&Date.now()-heartbeat.seen<20000&&heartbeat.errors===0,"后台虚拟保护未就绪，禁止新建虚拟订单");
    const symbol=String(body.symbol??"").trim().toUpperCase(),direction=body.direction as PaperDirection;
    paperCheck(/^[A-Z0-9]{2,25}USDT$/.test(symbol)&&["LONG","SHORT"].includes(direction),"虚拟交易对或方向无效");
    const price=await paperMark(symbol),orderType=body.orderType;
    paperCheck(orderType==="MARKET"||orderType==="LIMIT","虚拟委托类型无效");
    const reference=orderType==="LIMIT"?Number(body.limitPrice):price;
    let take=paperLevels(body.takeProfitPlan),stop=paperLevels(body.stopLossPlan);
    const tp=Number(body.takeProfitPercent??0),sl=Number(body.stopLossPercent??0),sign=direction==="LONG"?1:-1;
    paperCheck(Number.isFinite(tp)&&tp>=0&&tp<100&&Number.isFinite(sl)&&sl>=0&&sl<100,"虚拟止盈止损百分比无效");
    if(tp>0)take=[reference*(1+sign*tp/100)];
    if(sl>0)stop=[reference*(1-sign*sl/100)];
    paperCheck(take.every(v=>(v-reference)*sign>0)&&stop.every(v=>(v-reference)*sign<0),"止盈止损价格方向不正确");
    const result=await executePaper(env.DB,{owner:user.email,accountId:String(body.accountId??"").trim().toUpperCase(),symbol,direction,quantity:Number(body.quantity),price,requestId,orderType,limitPrice:orderType==="LIMIT"?reference:undefined,takeProfitPlan:take,stopLossPlan:stop,
      sourceBusiness:typeof body.sourceBusiness==="string"?body.sourceBusiness.slice(0,80):undefined,
      strategyId:Number.isInteger(body.strategyId)?Number(body.strategyId):undefined,brainKey:typeof body.brainKey==="string"?body.brainKey.slice(0,120):undefined,
      configVersion:Number.isInteger(body.configVersion)?Number(body.configVersion):undefined,analysisRecordId:Number.isInteger(body.analysisRecordId)?Number(body.analysisRecordId):undefined,
      protectionKey:JSON.stringify({tp,sl,take:body.takeProfitPlan??[],stop:body.stopLossPlan??[]})});
    return Response.json({environment:"PAPER",order:result.order&&{...result.order,clientOrderId:result.order.client_order_id},replayed:result.replayed},{status:201});
  }catch(error){return Response.json({environment:"PAPER",error:error instanceof Error?error.message:"虚拟执行失败"},{status:409});}
}
export async function PATCH(request:Request){
  const user=await requirePermission(request,"trade:manual:create");if(isResponse(user))return user;
  try{
    const body=await bodyOf(request),id=Number(body.id),requestId=key(body);
    paperCheck(Number.isSafeInteger(id)&&id>0,"虚拟对象编号无效");
    if(body.action==="CANCEL_ORDER")return Response.json({environment:"PAPER",...await changePaper(env.DB,user.email,"CANCEL_ORDER",id,requestId)});
    const [p]=await getDb().select().from(paperPositions).where(and(eq(paperPositions.id,id),eq(paperPositions.ownerEmail,user.email),eq(paperPositions.status,"OPEN"))).limit(1);
    paperCheck(p,"可管理的虚拟持仓不存在");
    const price=await paperMark(p.symbol);
    if(body.action==="UPDATE_PROTECTION"){
      const take=paperLevels(body.takeProfitPlan),stop=paperLevels(body.stopLossPlan),sign=p.direction==="LONG"?1:-1;
      paperCheck(take.every(v=>(v-price)*sign>0)&&stop.every(v=>(v-price)*sign<0),"保护价格已触发或方向不正确");
      return Response.json({environment:"PAPER",...await changePaper(env.DB,user.email,"UPDATE_PROTECTION",id,requestId,take,stop,Number(body.revision))});
    }
    paperCheck(body.action==="CLOSE_POSITION","虚拟管理操作无效");
    return Response.json({environment:"PAPER",...await closePaper(env.DB,user.email,id,price,"MANUAL_CLOSE",requestId)});
  }catch(error){return Response.json({environment:"PAPER",error:error instanceof Error?error.message:"虚拟管理失败"},{status:409});}
}
