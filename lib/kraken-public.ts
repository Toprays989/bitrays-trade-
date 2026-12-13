const instruments = [
  { pair: "BTC/USD", spot: "XXBTZUSD", future: "PF_XBTUSD" },
  { pair: "ETH/USD", spot: "XETHZUSD", future: "PF_ETHUSD" },
];

export type KrakenMarket = "spot" | "futures";
export type KrakenQuote = {
  pair: string;
  bid: string;
  ask: string;
};

type TickerResponse = {
  error?: string[];
  result?: string | Record<string, { a?: string[]; b?: string[] }>;
  tickers?: { symbol: string; bid?: number; ask?: number; suspended?: boolean }[];
};

function price(value: unknown) {
  if ((typeof value !== "number" && typeof value !== "string") ||
      !Number.isFinite(Number(value)) || Number(value) <= 0) return null;
  return String(value);
}

export function parseQuotes(market: KrakenMarket, data: TickerResponse): KrakenQuote[] {
  if (data.error?.length) return [];
  const quotes: KrakenQuote[] = [];
  for (const { pair, spot, future } of instruments) {
    let bid, ask;
    if (market === "spot") {
      if (!data.result || typeof data.result !== "object") return [];
      const ticker = data.result[spot];
      bid = price(ticker?.b?.[0]);
      ask = price(ticker?.a?.[0]);
    } else {
      if (data.result !== "success" || !Array.isArray(data.tickers)) return [];
      const ticker = data.tickers.find((item) => item.symbol === future);
      if (ticker?.suspended) continue;
      bid = price(ticker?.bid);
      ask = price(ticker?.ask);
    }
    if (bid && ask && Number(bid) <= Number(ask)) quotes.push({ pair, bid, ask });
  }
  return quotes;
}

export async function getKrakenQuotes(market: KrakenMarket, read = fetch) {
  const url = market === "spot"
    ? "https://api.kraken.com/0/public/Ticker?pair=XBTUSD,ETHUSD"
    : "https://futures.kraken.com/derivatives/api/v3/tickers";
  const response = await read(url, { cache: "no-store", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("Kraken 行情请求失败");
  return parseQuotes(market, await response.json() as TickerResponse);
}
