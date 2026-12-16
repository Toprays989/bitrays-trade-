import { env } from "cloudflare:workers";
import { AccountDrawdownConfigurationError, readAccountDrawdownProtections, updateAccountDrawdownLimit } from "../../../../../lib/account-daily-drawdown";
import { isResponse, requirePermission } from "../../shared";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store" };

export async function GET(request: Request) {
  const user = await requirePermission(request, "sys:account:view");
  if (isResponse(user)) return user;
  return Response.json({ protections: await readAccountDrawdownProtections(env.DB, user.email) }, { headers });
}

export async function PATCH(request: Request) {
  const user = await requirePermission(request, "sys:account:manage");
  if (isResponse(user)) return user;
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "回撤保护参数无效" }, { status: 400, headers });
    const protection = await updateAccountDrawdownLimit(env.DB, user.email, body);
    return Response.json({ protection }, { headers });
  } catch (error) {
    if (error instanceof AccountDrawdownConfigurationError) return Response.json({ error: error.message }, { status: error.status, headers });
    if (error instanceof SyntaxError) return Response.json({ error: "回撤保护参数无效" }, { status: 400, headers });
    throw error;
  }
}
