import test from "node:test";
import assert from "node:assert/strict";
import { deskLedger, deskGross } from "../lib/desk-ledger.ts";
test("plan records separate booked reductions, live inventory and unconfirmed orders", () => {
  const job = {
    id: "grid",
    config: {
      accountId: "a",
      mode: "GRID",
      venue: "KRAKEN_FUTURES",
      symbol: "PF_SOLUSD",
    },
    state: {
      observed: 100,
      previous: 60,
      leg: { price: 57.75, left: 0.07, side: "LONG" },
      ticket: { id: "next", close: true, size: 0.07, limit: 61 },
      history: [
        { id: "reduce", side: "LONG", close: true, size: 0.02, price: 58 },
        { id: "entry", side: "LONG", close: false, size: 0.09, price: 57.75 },
      ],
    },
  };
  const ledger = deskLedger(job, 100);
  assert.equal(ledger.orders.length, 3);
  assert.equal(ledger.orders[2].settled, false);
  assert.equal(deskGross(job), 0.005);
  assert.equal(ledger.position.mark, 60);
  assert.equal(deskLedger(job, 30100).position.mark, undefined);
  job.state.history.pop();
  assert.equal(deskGross(job), undefined);
  job.state.history[0].basis = 57.75;
  job.state.history[0].side = "SHORT";
  assert.equal(deskGross(job), -0.005);
});

test("ledger isolates account, symbol, venue and side and counts cumulative reports once", () => {
  const config = { accountId: "a", symbol: "SOL", venue: "KRAKEN_FUTURES" };
  const entry = { id: "e", size: 1, price: 100, side: "LONG" };
  const close = {
    id: "c",
    size: 1,
    price: 99,
    close: true,
    side: "LONG",
    signalPrice: 100,
  };
  const job = {
    config,
    state: { history: [close, { ...close, size: 0.5 }, entry] },
  };
  assert.equal(deskGross(job), -1);
  assert.equal(deskLedger(job, 1).orders[1].deviation.toFixed(3), "1.000");
  for (const patch of [
    { accountId: "b" },
    { symbol: "BTC" },
    { venue: "BINANCE_USDM" },
    { side: "SHORT" },
  ]) {
    job.state.history = [close, { ...entry, ...patch }];
    assert.equal(deskGross(job), undefined);
  }
  job.state.history = [{ ...close, basis: 90, accountId: "b" }];
  assert.equal(deskGross(job), 0);
  assert.equal(deskLedger(job, 1).orders[0].gross, 9);
});
test("a limit and requested size are never recorded as fills", () => {
  const ticket = { id: "t", size: 2, limit: 110 };
  const job = { config: {}, state: { ticket, history: [] } };
  const row = () => deskLedger(job, 0).orders[0];
  assert.equal(row().size, 0);
  assert.equal(row().price, 0);
  assert.equal(row().limit, 110);
  Object.assign(ticket, { filled: 0.4, average: 108 });
  assert.equal(row().size, 0.4);
  assert.equal(row().price, 108);
  assert.equal(row().requested, 2);
  assert.equal(row().settled, false);
});

test("missing history preserves position visibility without inventing a zero profit", () => {
  const job = {
    config: {},
    state: { leg: { left: 0.03, price: 89.36, side: "LONG" } },
  };
  assert.equal(deskGross(job), undefined);
  assert.equal(deskLedger(job, 100).position.left, 0.03);
  assert.equal(deskGross({ ...job, state: { history: [] } }), 0);
});
