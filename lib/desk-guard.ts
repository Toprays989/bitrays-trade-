import { env } from "cloudflare:workers";

export async function deskConflict(
  owner: string,
  account: string,
  symbol?: string,
) {
  const row = await env.DB.prepare(
    "SELECT id FROM desk_plans WHERE owner=? AND account=? AND active=1 AND (? IS NULL OR symbol=?) LIMIT 1",
  )
    .bind(owner, account, symbol ?? null, symbol ?? null)
    .first();
  return row
    ? Response.json(
        { error: symbol ? "该账户同一合约已有活动计划，请在仓位管理核对持仓和挂单，或更换账户或合约" : "该账户有活动的手动或网格任务，请先核对挂单与持仓并结束任务" },
        { status: 409 },
      )
    : null;
}
