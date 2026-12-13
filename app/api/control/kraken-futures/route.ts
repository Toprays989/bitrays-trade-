import { env } from "cloudflare:workers";
import { decryptCredential } from "../../../../lib/credential-vault";
import { getSession } from "../../../../lib/app-auth";
import { readFlexWallet, readFuturesSnapshot } from "../../../../lib/kraken-futures";
import { requirePermission, isResponse } from "../shared";

export const dynamic = "force-dynamic";

type LocalBindings = {
  NQ_KRAKEN_FLEX_ENVELOPE?: string;
  KRAKEN_READ?: { fetch: typeof fetch };
  NQ_KRAKEN_FUTURES_OWNER?: string;
  NQ_KRAKEN_FUTURES_KEY?: string;
  NQ_KRAKEN_FUTURES_SECRET?: string;
};

export async function GET(request: Request) {
  const headers = { "Cache-Control": "private, no-store" };
  const url = new URL(request.url);
  const envelope = (env as unknown as LocalBindings).NQ_KRAKEN_FLEX_ENVELOPE;
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!local && (!envelope || url.protocol !== "https:")) {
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
  let apiKey = bindings.NQ_KRAKEN_FUTURES_KEY;
  let secret = bindings.NQ_KRAKEN_FUTURES_SECRET;
  if (envelope) {
    try {
      const { ciphertext, iv } = JSON.parse(envelope);
      const clear = await decryptCredential(ciphertext, iv, `nexusquant:${owner}:kraken-flex:v1`);
      ({ apiKey, secret } = JSON.parse(clear));
    } catch {
      return new Response(null, { status: 503, headers });
    }
  }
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
