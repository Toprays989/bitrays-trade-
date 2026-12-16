import test from "node:test";
import assert from "node:assert/strict";
import { initialState, settle, nextTicket } from "../lib/desk-plan.ts";
import { deskLedger } from "../lib/desk-ledger.ts";
import { protectPartialPosition } from "../lib/desk-partial-protection.ts";

const plan = { mode: "MANUAL", venue: "BINANCE_USDM", symbol: "BTCUSDT", accountId: "test", leverage: 1,
  split: false, take: 10, stop: -3, parts: 1 };
const rule = (price) => ({ symbol: plan.symbol, price, time: Date.now(), step: 1, minimum: 1, tick: 1 });
const state = () => ({ ...initialState(), paused: false,
  ticket: { id: "entry", side: "LONG", size: 10, key: "MANUAL", close: false, sent: Date.now() } });

test("first 4 fill immediately protect; cancel races with 2 late fills and restart preserves only net 2", async () => {
  let s = state();
  settle(plan, s, rule(100), 4, 100, "PARTIALLY_FILLED", false);
  assert.equal(s.leg.left, 4);
  let writes = 0, persisted;
  const inputs = () => ({ plan, state: s, rule: rule(96),
    persist: async () => { persisted = JSON.stringify(s); return true; },
    lookup: async () => ({ id: "exit", filled: 4, price: 96, status: "FILLED" }),
    prepare: async (t) => { assert.equal(t.close, true); assert.equal(t.size, 4); return async () => {
      assert.equal(JSON.parse(persisted).protectionTicket.id, t.id); writes++; return "exit";
    }; } });
  await protectPartialPosition(inputs());
  assert.equal(writes, 1);
  s = JSON.parse(persisted);
  // More fills arrive while the protective order is in flight.
  settle(plan, s, rule(100), 6, 100, "PARTIALLY_FILLED", false);
  await protectPartialPosition(inputs());
  assert.equal(s.leg.left, 2);
  assert.equal(s.ticket.id, "entry");
  assert.equal(writes, 1);
  settle(plan, s, rule(100), 6, 100, "CANCELED");
  assert.equal(s.leg.left, 2);
  assert.equal(s.total, 1);
  assert.equal(s.history.filter(h => h.id === "entry").length, 1);
  assert.equal(s.history.find(h => h.id === "entry").size, 6);
  // A rebound cannot cancel an already-triggered stop on the late remainder.
  s.ticket = nextTicket(plan, s, rule(110));
  assert.equal(s.ticket.key, "STOP");
  assert.equal(s.ticket.size, 2);
  settle(plan, s, rule(110), 2, 110, "FILLED");
  assert.equal(s.leg, undefined);
  assert.equal(s.done, true);
  assert.equal(s.history.filter(h => h.close).reduce((n, h) => n + h.size, 0), 6);
});

test("lost protection acknowledgement is reconciled after restart, never resent", async () => {
  let s = state(), saved, writes = 0;
  settle(plan, s, rule(100), 4, 100, "PARTIALLY_FILLED", false);
  const input = () => ({ plan, state: s, rule: rule(96), persist: async () => { saved = JSON.stringify(s); return true; },
    lookup: async () => ({ id: "exit", filled: 4, price: 96, status: "FILLED" }),
    prepare: async () => async () => { writes++; throw Error("timeout"); } });
  await assert.rejects(protectPartialPosition(input()), /timeout/);
  s = JSON.parse(saved);
  await protectPartialPosition(input());
  assert.equal(writes, 1);
  assert.equal(s.leg, undefined);
  assert.equal(s.ticket.id, "entry");
  settle(plan, s, rule(100), 6, 100, "CANCELED");
  assert.equal(s.leg.left, 2);
});

test("cumulative partial entry and exit reports book only deltas and reject regressions", () => {
  const s = state();
  for (const n of [4, 4, 6, 6]) settle(plan, s, rule(100), n, 100, "PARTIALLY_FILLED", false);
  assert.equal(s.leg.left, 6);
  assert.throws(() => settle(plan, s, rule(100), 5, 100, "NEW", false), /回退/);
  settle(plan, s, rule(100), 6, 100, "CANCELED");
  s.ticket = { id: "close", side: "LONG", close: true, key: "STOP", size: 6, sent: Date.now() };
  settle(plan, s, rule(96), 2, 96, "PARTIALLY_FILLED", false);
  assert.equal(s.leg.left, 4);
  settle(plan, s, rule(96), 2, 96, "PARTIALLY_FILLED", false);
  assert.equal(s.leg.left, 4);
  settle(plan, s, rule(96), 6, 96, "FILLED");
  assert.equal(s.leg, undefined);
  assert.equal(s.done, true);
});

test("pending ledger shows one cumulative order and the protected live position", () => {
  const s = state();
  settle(plan, s, rule(100), 4, 100, "PARTIALLY_FILLED", false);
  const ledger = deskLedger({ id: "p", config: plan, state: s }, Date.now());
  assert.equal(ledger.position.left, 4);
  assert.equal(ledger.orders.length, 1);
  assert.equal(ledger.orders[0].size, 4);
  assert.equal(ledger.orders[0].settled, false);
});

test("failed persistence prohibits a protection write and keeps the entry ID", async () => {
  const s = state();
  settle(plan, s, rule(100), 4, 100, "PARTIALLY_FILLED", false);
  let writes = 0;
  await protectPartialPosition({ plan, state: s, rule: rule(96), persist: async () => false,
    lookup: async () => { throw Error("unexpected"); },
    prepare: async () => async () => { writes++; return "exit"; } });
  assert.equal(writes, 0);
  assert.equal(s.ticket.id, "entry");
});
