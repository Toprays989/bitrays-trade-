import { env } from "cloudflare:workers";
import { getKrakenQuotes } from "../../../../lib/kraken-public";
import { isResponse, requirePermission } from "../shared";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const user = await requirePermission(request, "trade:dashboard:view");
  if (isResponse(user)) return user;
  const market = new URL(request.url).searchParams.get("market");
  if (market !== "spot" && market !== "futures") {
    return Response.json({ error: "请选择现货或永续合约" }, { status: 400 });
  }
  try {
    const service = (env as unknown as { KRAKEN_READ?: { fetch: typeof fetch } }).KRAKEN_READ;
    const quotes = await getKrakenQuotes(market, market === "futures" ? service?.fetch.bind(service) : undefined);
    if (quotes.length) {
      return Response.json({ quotes, receivedAt: Date.now() }, {
        headers: { "Cache-Control": "no-store" },
      });
    }
  } catch {
    // Keep upstream errors separate from the Binance market feed.
  }
  return Response.json({ error: "Kraken 报价暂不可用" }, { status: 503 });
}
