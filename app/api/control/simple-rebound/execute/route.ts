import {isResponse,requirePermission} from "../../shared";
export const dynamic="force-dynamic";
// New strategy entries use the persistent unified execution binding and DESK.
export async function POST(request:Request){
 const user=await requirePermission(request,"trade:live_order:create");if(isResponse(user))return user;
 return Response.json({error:"独立直连下单入口已迁移，请在策略自动下单的统一执行面板绑定 LIVE 账户并启动策略",code:"USE_UNIFIED_STRATEGY_EXECUTION"},{status:409});
}
