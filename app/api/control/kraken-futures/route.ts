import { env } from "cloudflare:workers";
import { getSession } from "../../../../lib/app-auth";
import { readFuturesSnapshot } from "../../../../lib/kraken-futures";
import { requirePermission, isResponse } from "../shared";

export const dynamic = "force-dynamic";

type LocalBindings = {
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
  const user = await requirePermission(request, "trade:dashboard:view");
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
    const snapshot = await readFuturesSnapshot({ apiKey, secret });
    return Response.json(snapshot, { headers });
  } catch {
    return new Response(null, { status: 502, headers });
  }
}
