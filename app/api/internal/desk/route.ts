import { env } from "cloudflare:workers";
import { runDesk } from "../../../../lib/desk-runner";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  const token = (env as unknown as { NQ_INTERNAL_RISK_TOKEN?: string })
    .NQ_INTERNAL_RISK_TOKEN;
  if (
    !token ||
    token.length < 32 ||
    request.headers.get("authorization") !== "Bearer " + token
  )
    return new Response(null, { status: 403 });
  return Response.json({ checked: await runDesk() });
}
