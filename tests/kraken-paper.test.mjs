import assert from "node:assert/strict";
import test from "node:test";
import { evaluateBook, newLedger, orderFields, submitPaper } from "../lib/kraken-paper.ts";
import { parseFlexWallet } from "../lib/kraken-futures.ts";
import { localKrakenRead } from "../deploy/kraken-local-read.mjs";

const book = { bid: 99, ask: 100 };
const buy = { id: "first", symbol: "BTC/USD", direction: "long", action: "open", quantity: 2 };

test("Flex preserves negative PnL, ignores unrelated accounts and rejects missing data", () => {
  const flex = { balanceValue: 100, portfolioValue: 98, availableMargin: 42,
    marginEquity: 90, futuresPnl: -2, initialMargin: 0, initialMarginWithOrders: 48 };
  const response = { result: "success", accounts: { flex, cash: { balanceValue: 500 } } };
  const wallet = parseFlexWallet(response);
  assert.equal(wallet.balance, 100);
  assert.equal(wallet.futuresPnl, -2);
  assert.equal(wallet.available, 42);
  delete flex.availableMargin;
  assert.throws(() => parseFlexWallet(response));
  assert.throws(() => parseFlexWallet({ result: "error" }));
});

test("loopback reader rejects foreign hosts, order writes and unexpected paths", async () => {
  const read = localKrakenRead(39476);
  const base = "https://futures.kraken.com/derivatives/api/v3/";
  for (const request of [new Request(base + "sendorder"), new Request(base + "accounts", { method: "POST" }),
    new Request("https://example.org/derivatives/api/v3/tickers"), new Request(base + "tickers?test=true")]) {
    assert.equal((await read(request)).status, 403);
  }
  assert.equal((await read(new Request(base + "accounts"))).status, 401);
});

test("open, add, reduce and close update one isolated net position once", () => {
  const first = submitPaper(newLedger(), buy, book);
  assert.equal(submitPaper(first, buy, book), first);
  const second = submitPaper(first, { ...buy, id: "add", action: "add" }, { bid: 109, ask: 110 });
  assert.equal(second.position.average, 105);
  const reduce = { ...buy, id: "reduce", action: "reduce", quantity: 1 };
  assert.equal(orderFields(second.position, reduce).reduceOnly, true);
  const third = submitPaper(second, reduce, { bid: 120, ask: 121 });
  assert.equal(third.position.quantity, 3);
  assert.equal(third.balance, 10015);
  const last = submitPaper(third, { ...buy, id: "close", action: "close", quantity: 3 }, book);
  assert.equal(last.position, null);
  assert.equal(last.balance, 9997);
});

test("reject reversal, wrong instrument, oversized reductions, invalid quotes and overspending", () => {
  const state = submitPaper(newLedger(), buy, book);
  for (const patch of [{ direction: "short" }, { symbol: "ETH/USD" }, { action: "reduce", quantity: 3 },
    { quantity: 101 }, { quantity: NaN }, { stop: 110 }, { target: 75 }]) {
    assert.throws(() => submitPaper(state, { ...buy, action: "add", id: "next", ...patch }, book));
  }
  assert.throws(() => evaluateBook(state, { bid: 101, ask: 100 }));
});

test("limit order fills once, stop cancels an outstanding add and closes the short", () => {
  const request = { ...buy, direction: "short", limit: 110, stop: 115, target: 80 };
  const queued = submitPaper(newLedger(), request, book);
  assert.equal(queued.position, null);
  const filled = evaluateBook(queued, { bid: 110, ask: 111 });
  assert.equal(filled.fills.length, 1);
  const pending = submitPaper(filled, { ...request, action: "add", id: "add", limit: 113 }, book);
  const closed = evaluateBook(pending, { bid: 115, ask: 116 });
  assert.equal(closed.position, null);
  assert.equal(closed.pending, null);
  assert.equal(closed.balance, 9988);
  assert.equal(evaluateBook(closed, book), closed);
});

test("Flex separates collateral quantities from USD margin and missing currencies", () => {
  const flex = { balanceValue: 100, portfolioValue: 100, availableMargin: 99,
    marginEquity: 99, futuresPnl: 0, initialMargin: 0, initialMarginWithOrders: 0,
    currencies: { USD: { quantity: 10 } } };
  const read = () => parseFlexWallet({ result: "success", accounts: { flex, cash: { balances: { usdt: 24 } } } });
  assert.equal(read().cashUsdt, 24);
  assert.equal(read().usdt, null);
  assert.equal(read().usd, 10);
  flex.currencies.USDT = { quantity: 90 };
  assert.equal(read().usdt, 90);
  assert.equal(read().available, 99);
  flex.currencies.USDT.quantity = 0;
  assert.equal(read().usdt, 0);
});
