import assert from "node:assert/strict";
import test from "node:test";
import {
  summarizeBalances,
  summarizeDesk,
} from "../lib/operations-overview.ts";
const now = Date.parse("2026-12-01T00:00:01+08:00");
const usd = "KRAKEN_FUTURES",
  usdt = "BINANCE_USDM";
const balance = {
  exchange: usd,
  availableBalance: 3,
  totalMarginBalance: 4,
  totalUnrealizedProfit: -1,
  balanceSyncedAt: new Date(now),
};
test("separate USD, USDT and spot with no conversion or mixed asset totals", () => {
  const markets = summarizeBalances(
    [
      balance,
      { ...balance, exchange: usdt, totalMarginBalance: 10 },
      { ...balance, exchange: "BINANCE_SPOT", totalMarginBalance: 8000 },
    ],
    now,
  );
  assert.deepEqual(
    markets.map((m) => [m.unit, m.equity, m.available]),
    [
      ["USDT", 10, 3],
      ["USDT", null, 3],
      ["USD", 4, 3],
    ],
  );
});
test("missing, future and expired snapshots prevent partial market totals", () => {
  for (const date of [null, new Date(now - 90000), new Date(now + 1)]) {
    const [r] = summarizeBalances(
      [balance, { ...balance, balanceSyncedAt: date }],
      now,
    );
    assert.equal(r.fresh, 1);
    assert.equal(r.available, null);
    assert.equal(r.equity, null);
  }
});
test("desk reports follow original account and venue, China month and order IDs", () => {
  const close = {
    id: "fill",
    accountId: "old",
    venue: usd,
    time: now - 1000,
    side: "LONG",
    close: true,
    price: 102,
    basis: 100,
    size: 0.01,
  };
  const job = {
    active: true,
    config: { accountId: "new", mode: "GRID", venue: usdt },
    state: {
      ticket: { id: "waiting" },
      history: [close, close, { ...close, id: "prior", time: now - 1001 }],
    },
  };
  const [old] = summarizeDesk([job], new Set(["old"]), now);
  assert.equal(old.gross, 0.02);
  assert.equal(old.fills, 1);
  assert.equal(old.pending, 0);
  const [current] = summarizeDesk([job], new Set(["new"]), now);
  assert.equal(current.grids, 1);
  assert.equal(current.pending, 1);
  assert.equal(current.exits, 0);
  assert.deepEqual(summarizeDesk([job], new Set(), now), []);
});
