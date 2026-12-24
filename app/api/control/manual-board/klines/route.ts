import {
  BinanceLiveError,
  getBinanceLiveKlines,
} from "../../../../../lib/binance-usdm-live";
import { isResponse, requirePermission } from "../../shared";

export const dynamic = "force-dynamic";

const SYMBOL_RE = /^[A-Z0-9]{2,30}USDT$/;

function requestedSymbols(request: Request) {
  return [
    ...new Set(
      (new URL(request.url).searchParams.get("symbols") ?? "")
        .split(",")
        .map((value) => value.trim().toUpperCase())
        .filter((value) => SYMBOL_RE.test(value)),
    ),
  ].slice(0, 6);
}

export async function GET(request: Request) {
  const user = await requirePermission(request, "trade:manual:create");
  if (isResponse(user)) return user;

  const charts = new URL(request.url).searchParams.get("charts");
  const requests = charts === null
    ? requestedSymbols(request).map(symbol => ({ symbol, interval: "1m", limit: 1440 }))
    : [...new Set(charts.split(","))].slice(0, 6).flatMap(value => {
        const [symbol, interval] = value.split(":");
        return SYMBOL_RE.test(symbol) && ["1m", "5m", "15m", "1h"].includes(interval)
          ? [{ symbol, interval, limit: 240 }] : [];
      });
  const rows = await Promise.all(requests.map(async ({ symbol, interval, limit }) => {
    try {
      const candles = await getBinanceLiveKlines(symbol, interval, limit, { includeCurrent: true });
      return { symbol, interval, candles, error: null as string | null };
    } catch (error) {
      return {
        symbol, interval,
        candles: [],
        error: error instanceof BinanceLiveError ? error.message : "行情暂时不可用",
      };
    }
  }));

  return Response.json({
    source: "BINANCE_LIVE",
    updatedAt: new Date().toISOString(),
    rows,
  });
}
