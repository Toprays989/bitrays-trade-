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
