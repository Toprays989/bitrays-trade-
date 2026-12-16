import test from "node:test";
import assert from "node:assert/strict";
import { createMarkPriceHistory } from "../deploy/mark-price-history.mjs";

test("400 full-market symbols cannot evict an explicitly watched short history", () => {
  const cache = createMarkPriceHistory();
  const symbols = Array.from({ length: 400 }, (_, i) => `S${i}USDT`);
  const start = 1_800_000_000_000;
  cache.watch([symbols[0]], start);
  for (let i = 0; i < 30; i++) {
    const time = start + i * 1000;
    for (const symbol of symbols) cache.record({ symbol, markPrice: 100 + i, eventAtMs: time, receivedAtMs: time });
  }
  assert.equal(cache.snapshot(symbols[0], start + 29000).length, 30);
  assert.equal(cache.metrics(start + 29000).watchedSymbols, 1);
  assert.equal(cache.metrics(start + 29000).volatilitySymbols, 400);
  assert.equal(cache.snapshot(symbols[1], start + 29000).length, 0);
  assert.equal(cache.volatility(symbols[1], start + 86_400_000, 1).days.length, 1);
});

test("watch expiry and reconnect start a new short window without erasing daily ranges", () => {
  const cache = createMarkPriceHistory({ watchTtlMs: 1000 });
  const time = 1_800_000_000_000;
  cache.watch(["BTCUSDT"], time);
  cache.record({ symbol: "BTCUSDT", markPrice: 100, eventAtMs: time });
  cache.metrics(time + 2000);
  cache.record({ symbol: "BTCUSDT", markPrice: 110, eventAtMs: time + 2000 });
  cache.watch(["BTCUSDT"], time + 3000);
  cache.record({ symbol: "BTCUSDT", markPrice: 105, eventAtMs: time + 3000 });
  assert.equal(cache.snapshot("BTCUSDT", time + 3000).length, 1);
  assert.equal(cache.volatility("BTCUSDT", time + 86_400_000, 1).days[0].high, 110);
});

test("websocket mark cache aggregates completed daily ranges without REST data", () => {
  const cache = createMarkPriceHistory({ watchTtlMs: 10 * 24 * 60 * 60_000 });
  const day = 86_400_000;
  const now = 8 * day + 12 * 60 * 60_000;
  cache.watch(["BTCUSDT"], now);
  for (const [offset, low, high] of [[0, 100, 110], [day, 90, 99], [2 * day, 80, 88]]) {
    cache.record({ symbol: "BTCUSDT", markPrice: low, eventAtMs: offset + 1_000, receivedAtMs: offset + 1_000 });
    cache.record({ symbol: "BTCUSDT", markPrice: high, eventAtMs: offset + 2_000, receivedAtMs: offset + 2_000 });
  }
  const profile = cache.volatility("BTCUSDT", now, 3);
  assert.equal(profile.days.length, 3);
  assert.deepEqual(profile.days.map((row) => row.rangePercent), [10, 10, 10]);
  assert.equal(profile.complete, true);
});
