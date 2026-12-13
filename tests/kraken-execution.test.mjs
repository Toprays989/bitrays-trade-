import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { prepareOrder, signedPost, reconcile, reboundIntent } from "../lib/kraken-execution.ts";
import { runPaperRebound } from "../lib/kraken-rebound.ts";
import { newLedger, submitPaper } from "../lib/kraken-paper.ts";

const symbol = "PF_XBTUSD";
const intent = { symbol, id: "sample-001", direction: "long", action: "open", quantity: 0.1 };
function risk(positions = []) {
  return { snapshot: { positions, orders: [], receivedAt: Date.now() }, mark: 100, maxUsd: 50, available: 60,
    instrument: { symbol, tradeable: true, postOnly: false, tickSize: 0.5, contractValueTradePrecision: 3,
      contractSize: 1, maxPositionSize: 100 } };
}
const long = [{ symbol, side: "long", size: 0.2, price: 98 }];

test("Kraken orders enforce net exposure, order increments, budget and stale snapshot checks", () => {
  assert.equal(prepareOrder(intent, risk()).get("side"), "buy");
  assert.throws(() => prepareOrder(intent, risk(long)));
  assert.throws(() => prepareOrder({ ...intent, action: "add", direction: "short" }, risk(long)));
  for (const patch of [{ price: 99.3 }, { quantity: 0.00001 }, { quantity: 1 }, { quantity: NaN }, { symbol: "BTCUSDT" }]) {
    assert.throws(() => prepareOrder({ ...intent, ...patch }, risk()));
  }
  const stale = risk();
  stale.snapshot.receivedAt -= 20000;
  assert.throws(() => prepareOrder(intent, stale));
});

test("reductions and native triggers cannot reverse a net position", () => {
  for (const [action, price, expected] of [["stop", 95, "stp"], ["target", 110, "take_profit"], ["reduce", 110, "lmt"]]) {
    const params = prepareOrder({ ...intent, action, price }, risk(long));
    assert.equal(params.get("side"), "sell");
    assert.equal(params.get("reduceOnly"), "true");
    assert.equal(params.get("orderType"), expected);
    if (action !== "reduce") assert.equal(params.get("triggerSignal"), "mark");
  }
  assert.throws(() => prepareOrder({ ...intent, action: "close" }, risk(long)));
  assert.throws(() => prepareOrder({ ...intent, action: "stop", price: 105 }, risk(long)));
  const short = risk([{ ...long[0], side: "short" }]);
  assert.equal(prepareOrder({ ...intent, direction: "short", action: "stop", price: 110 }, short).get("side"), "buy");
});

test("POST signs the actual encoded payload and does not retry a timeout", async () => {
  let requests = 0;
  const credentials = { apiKey: "test", secret: btoa("secret") };
  const params = prepareOrder(intent, risk());
  await assert.rejects(signedPost(credentials, async (url, init) => {
    requests++;
    assert.equal(url, "https://futures.kraken.com/derivatives/api/v3/sendorder");
    const hash = createHash("sha256").update(params.toString() + "/api/v3/sendorder").digest();
    assert.equal(init.headers.Authent, createHmac("sha512", "secret").update(hash).digest("base64"));
    assert.equal(init.redirect, "manual");
    throw new Error("timeout");
  }, "sendorder", params), /timeout/);
  assert.equal(requests, 1);
});

test("fills deduplicate and a missing status never implies a rejection", () => {
  const partial = { result: "success", orders: [{ status: "ENTERED_BOOK",
    order: { symbol, cliOrdId: intent.id, quantity: 0.1, filled: 0.05, orderId: "abc" } }] };
  const trade = { symbol, order_id: "abc", fill_id: "1", size: 0.05 };
  const fills = { result: "success", fills: [trade, trade] };
  assert.equal(reconcile(intent, "abc", partial, fills).status, "PARTIAL");
  assert.equal(reconcile(intent, "abc", {}, fills).status, "UNKNOWN");
  fills.fills.push({ ...trade, fill_id: "2" });
  assert.equal(reconcile(intent, "abc", {}, fills).status, "FILLED");
});

test("paper commission is charged exactly once on each fill", () => {
  const book = { bid: 99, ask: 100 };
  const request = { ...intent, symbol: "BTC/USD", quantity: 1 };
  const opened = submitPaper(newLedger(5), request, book);
  assert.equal(opened.balance, 9999.95);
  assert.equal(submitPaper(opened, request, book), opened);
  const closed = submitPaper(opened, { ...request, id: "second", action: "close" }, book);
  assert.equal(closed.fees, 0.0995);
  assert.equal(closed.balance, 9998.9005);
});

test("rebound plans require Kraken symbols and a fresh, explicitly sized USD risk budget", () => {
  const plan = { source: "SIMPLE_REBOUND", side: "LONG", symbol, clientOrderId: "sample123", openedAtMs: Date.now() };
  assert.equal(reboundIntent(plan, symbol, risk(), 20).symbol, symbol);
  assert.throws(() => reboundIntent({ ...plan, symbol: "BTCUSDT" }, symbol, risk(), 20));
  assert.throws(() => reboundIntent(plan, symbol, risk(), 100));
});

test("Kraken price samples drive the existing rebound entry and adverse exit", () => {
  let state = { ...newLedger(5), rebound: { pair: "BTC/USD", samples: [] } };
  const book = { bid: 100, ask: 101 };
  for (let index = 0; index <= 60; index++) {
    state = runPaperRebound(state, book, 200 - index, index * 2000);
  }
  state = runPaperRebound(state, book, 141, 122000);
  assert.ok(state.position);
  assert.equal(state.fills.length, 1);
  const exit = runPaperRebound(state, book, 99, 124000);
  assert.equal(exit.position, null);
  assert.equal(exit.fills.length, 2);
});
