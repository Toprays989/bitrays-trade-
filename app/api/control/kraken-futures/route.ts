import { and, eq } from "drizzle-orm";
import { getDb } from "../../../../db";
import { exchangeCredentials, tradingAccounts } from "../../../../db/schema";
import { getSession } from "../../../../lib/app-auth";
import { krakenAccountKeys } from "../../../../lib/kraken-account";
import { readFlexWallet, readFuturesSnapshot } from "../../../../lib/kraken-futures";
import { requirePermission, isResponse } from "../shared";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const params = new URL(request.url).searchParams;
  const wallet = params.get("view") === "wallet";
  const user = await requirePermission(request, wallet ? "sys:account:view" : "trade:dashboard:view");
  if (isResponse(user)) return user;
  if (!await getSession(request, user.email)) return new Response(null, { status: 403, headers });
  const [row] = await getDb().select({ credential: exchangeCredentials })
    .from(exchangeCredentials)
    .innerJoin(tradingAccounts, and(
      eq(tradingAccounts.accountId, exchangeCredentials.accountId),
      eq(tradingAccounts.ownerEmail, exchangeCredentials.ownerEmail),
    ))
    .where(and(
      eq(exchangeCredentials.ownerEmail, user.email),
      eq(exchangeCredentials.accountId, params.get("accountId") ?? ""),
      eq(exchangeCredentials.exchange, "KRAKEN_FUTURES"),
      eq(exchangeCredentials.connectionStatus, "VERIFIED"),
      eq(tradingAccounts.isActive, true),
    )).limit(1);
  if (!row) return new Response(null, { status: 404, headers });
  try {
    const credentials = await krakenAccountKeys(row.credential);
    return Response.json(wallet ? await readFlexWallet(credentials) : await readFuturesSnapshot(credentials), { headers });
  } catch {
    return new Response(null, { status: 502, headers });
  }
}
