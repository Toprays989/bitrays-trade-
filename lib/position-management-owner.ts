import { env } from "cloudflare:workers";

// Both managers consult the same persisted ownership inventory. Existing
// conflicting rows are never silently adopted or given a second exit writer.
export async function assertPositionManager(owner: string, account: string, symbol: string, manager: "DESK" | "LIFECYCLE") {
  const other = await env.DB.prepare(
    "SELECT source FROM position_management_owners WHERE owner=? AND account=? AND symbol=? AND manager<>? LIMIT 1",
  ).bind(owner, account, symbol, manager).first();
  if (other) throw new Error("该账户合约存在其他仓位管理执行权，请先核对归属");
}
