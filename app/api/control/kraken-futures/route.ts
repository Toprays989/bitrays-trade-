import { env } from "cloudflare:workers";
import { getSession } from "../../../../lib/app-auth";
import { readFlexWallet, readFuturesSnapshot } from "../../../../lib/kraken-futures";
import { requirePermission, isResponse } from "../shared";

export const dynamic = "force-dynamic";

type LocalBindings = {
  KRAKEN_READ?: { fetch: typeof fetch };
  NQ_KRAKEN_FUTURES_OWNER?: string;
  NQ_KRAKEN_FUTURES_KEY?: string;
  NQ_KRAKEN_FUTURES_SECRET?: string;
};

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const host = new URL(request.url).hostname;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) {
    return new Response(null, { status: 404, headers });
  }
  const wallet = new URL(request.url).searchParams.get("view") === "wallet";
  const user = await requirePermission(request, wallet ? "sys:account:view" : "trade:dashboard:view");
  if (isResponse(user)) return user;
  const bindings = env as unknown as LocalBindings;
  const owner = bindings.NQ_KRAKEN_FUTURES_OWNER?.trim().toLowerCase();
  if (!owner || user.email !== owner || user.role !== "ADMIN" || !await getSession(request, owner)) {
    return new Response(null, { status: 403, headers });
  }
  const apiKey = bindings.NQ_KRAKEN_FUTURES_KEY;
  const secret = bindings.NQ_KRAKEN_FUTURES_SECRET;
  if (!apiKey || !secret) return new Response(null, { status: 503, headers });
  try {
    const reader = bindings.KRAKEN_READ?.fetch.bind(bindings.KRAKEN_READ);
    const credentials = { apiKey, secret, reader };
    const snapshot = wallet
      ? await readFlexWallet(credentials)
      : await readFuturesSnapshot(credentials);
    return Response.json(snapshot, { headers });
  } catch {
    return new Response(null, { status: 502, headers });
  }
}
