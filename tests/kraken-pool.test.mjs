import { test } from "node:test";
import assert from "node:assert/strict";
import { poolRows, visibleRows } from "../lib/kraken-pool.ts";
const symbols = [
  "PF_XBTUSD",
  "PF_AAVEUSD",
  "PF_ETHUSD",
  "PI_ETHUSD",
  "PF_SOLUSD",
];
const rules = symbols.map((symbol) => ({
  symbol,
  contractValueTradePrecision: 3,
  contractSize: 1,
  tickSize: 0.1,
  tradeable: true,
  postOnly: false,
}));
const rows = poolRows(
  rules,
  symbols.map((symbol, i) => ({
    symbol,
    markPrice: 100,
    suspended: i === 4,
    last: 101 - i * 2,
    open24h: i === 2 ? 0 : 100,
    volumeQuote: [0, 20][i],
  })),
);
test("Kraken pool follows desk eligibility and distinguishes last, mark and missing statistics", () => {
  assert.equal(rows.length, 3);
  const r = visibleRows(rows, "BTC/USD", "SYMBOL")[0];
  assert.equal(r.symbol, "PF_XBTUSD");
  assert.equal(r.step, 0.001);
  assert.equal(r.price, 100);
  assert.equal(r.last, 101);
  assert.equal(r.high, null);
  assert.equal(r.volume, 0);
  assert.equal(visibleRows(rows, "AAVE", "SYMBOL")[0].symbol, "PF_AAVEUSD");
});
test("Kraken sorting puts unavailable data last in both directions", () => {
  for (const sort of ["CHANGE_ASC", "VOLUME_DESC", "CHANGE_DESC"]) {
    const sorted = visibleRows(rows, "", sort);
    assert.equal(sorted[2].change, null);
    assert.equal(
      sorted[0].symbol,
      sort === "CHANGE_DESC" ? "PF_XBTUSD" : "PF_AAVEUSD",
    );
  }
});
