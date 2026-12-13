import { krakenContracts, contractMatches } from "./desk-catalog.ts";
type Inputs = Parameters<typeof krakenContracts>;
type Ticker = Inputs[1][number] & {
  last?: number;
  open24h?: number;
  volumeQuote?: number;
  high24h?: number;
  low24h?: number;
};
function positive(n?: number) {
  return n && n > 0 && Number.isFinite(n) ? n : null;
}
export function poolRows(instruments: Inputs[0], tickers: Ticker[]) {
  const rules = new Map(instruments.map((x) => [x.symbol, x]));
  const quotes = new Map(tickers.map((x) => [x.symbol, x]));
  return krakenContracts(instruments, tickers).map(({ symbol, price }) => {
    const i = rules.get(symbol)!,
      q = quotes.get(symbol)!;
    const last = positive(q.last),
      open = positive(q.open24h);
    return {
      symbol,
      price,
      last,
      high: positive(q.high24h),
      low: positive(q.low24h),
      volume:
        q.volumeQuote != null &&
        Number.isFinite(q.volumeQuote) &&
        q.volumeQuote >= 0
          ? q.volumeQuote
          : null,
      change: last && open ? (last / open - 1) * 100 : null,
      step: Number("1e" + -i.contractValueTradePrecision),
      tick: i.tickSize,
    };
  });
}
export type PoolSnapshot = { time: number; rows: ReturnType<typeof poolRows> };
export function visibleRows(
  rows: PoolSnapshot["rows"],
  query: string,
  sort: string,
) {
  const matches = new Set(contractMatches(rows, query).map((x) => x.symbol));
  return rows
    .filter((x) => matches.has(x.symbol))
    .sort((a, b) => {
      const name = a.symbol.localeCompare(b.symbol);
      if (sort === "SYMBOL") return name;
      const key = sort === "VOLUME_DESC" ? "volume" : "change";
      const x = a[key],
        y = b[key];
      if (x === null || y === null)
        return Number(x === null) - Number(y === null) || name;
      return (sort === "CHANGE_ASC" ? x - y : y - x) || name;
    });
}
