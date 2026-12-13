import test from "node:test";
import assert from "node:assert/strict";
import { parseQuotes } from "../lib/kraken-public.ts";

test("spot maps XBT to BTC and keeps bid and ask precision", () => {
  const data = { error: [], result: { XXBTZUSD: { a: ["101.30"], b: ["101.20"] } } };
  assert.deepEqual(parseQuotes("spot", data), [{ pair: "BTC/USD", bid: "101.20", ask: "101.30" }]);
  assert.deepEqual(parseQuotes("futures", data), []);
  assert.deepEqual(parseQuotes("spot", { ...data, error: ["unavailable"] }), []);
});

test("only active linear perpetuals with valid quotes are shown", () => {
  const data = { result: "success", tickers: [
    { symbol: "PF_ETHUSD", bid: 110, ask: 111 },
    { symbol: "PI_XBTUSD", bid: 101, ask: 102 },
    { symbol: "PF_XBTUSD", bid: 101, ask: 102, suspended: true },
  ] };
  assert.deepEqual(parseQuotes("futures", data), [{ pair: "ETH/USD", bid: "110", ask: "111" }]);
  assert.deepEqual(parseQuotes("spot", data), []);
  for (const bid of [0, -1, NaN, Infinity, 112]) {
    data.tickers[0].bid = bid;
    assert.deepEqual(parseQuotes("futures", data), []);
  }
});
