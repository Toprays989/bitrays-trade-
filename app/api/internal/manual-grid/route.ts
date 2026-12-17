import { env } from "cloudflare:workers";
export const dynamic = "force-dynamic";

function authorized(request: Request) {
  const configured = (env as unknown as { NQ_INTERNAL_RISK_TOKEN?: string }).NQ_INTERNAL_RISK_TOKEN ?? "";
  return configured.length >= 32 && request.headers.get("authorization") === `Bearer ${configured}`;
}

export async function POST(request: Request) {
  if (!authorized(request)) return Response.json({error:"内部网格触发凭据无效"},{status:401});
  return Response.json({ok:true,plane:"MANUAL_GRID",executionCenter:"DESK",checked:0,triggered:0});
}
