import { env } from "cloudflare:workers";
import { runPaperEngine } from "../../../../lib/paper-runtime";
export const dynamic="force-dynamic";
export async function POST(request:Request){
  const token=(env as unknown as {NQ_INTERNAL_RISK_TOKEN?:string}).NQ_INTERNAL_RISK_TOKEN;
  if(!token||token.length<32||request.headers.get("authorization")!==`Bearer ${token}`)return Response.json({error:"内部虚拟盘凭据无效"},{status:401});
  return Response.json(await runPaperEngine());
}
