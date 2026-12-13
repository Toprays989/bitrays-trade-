type Contract = {
  symbol: string;
  tradeable: boolean;
  postOnly: boolean;
  suspended?: boolean;
  contractSize: number;
  contractValueTradePrecision: number;
  tickSize: number;
};
type Quote = {
  symbol: string;
  suspended: boolean;
  postOnly?: boolean;
  markPrice: number;
};

export function krakenContracts(instruments: Contract[], tickers: Quote[]) {
  const prices = new Map(tickers.map((q) => [q.symbol, q]));
  return instruments
    .flatMap((i) => {
      const q = prices.get(i.symbol);
      if (
        !/^PF_[A-Z0-9]+USD$/.test(i.symbol) ||
        !i.tradeable ||
        i.postOnly ||
        i.suspended ||
        i.contractSize !== 1 ||
        !Number.isInteger(i.contractValueTradePrecision) ||
        !(i.tickSize > 0) ||
        !q ||
        q.suspended ||
        q.postOnly ||
        !(q.markPrice > 0)
      )
        return [];
      return [{ symbol: i.symbol, price: q.markPrice }];
    })
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export function contractMatches(
  list: { symbol: string; price: number }[],
  query: string,
) {
  const term = query
    .trim()
    .toUpperCase()
    .replace(/^PF[_ /-]?/, "")
    .replace(/[\s/_:-]/g, "")
    .replace(/(PERPETUAL|PERP|永续合约|永续)$/, "")
    .replace(/USDT?$/, "");
  const exact = term === "BTC" ? "XBT" : term;
  const base = (s: string) => s.slice(3, -3);
  return list
    .filter(
      (x) =>
        base(x.symbol).includes(term) ||
        (term === "BTC" && base(x.symbol) === "XBT"),
    )
    .sort(
      (a, b) =>
        Number(base(b.symbol) === exact) - Number(base(a.symbol) === exact),
    );
}
