import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { parseFuturesSnapshot, readFuturesSnapshot } from "../lib/kraken-futures.ts";

const positions = {
  result: "success",
  openPositions: [{ symbol: "PF_XBTUSD", side: "short", price: 100, size: 2, extra: "omit" }],
};
const orders = {
  result: "success",
  openOrders: [{ symbol: "PF_XBTUSD", side: "buy", orderType: "lmt", filledSize: 0.5,
    unfilledSize: 1.5, reduceOnly: true }],
};

test("Kraken private snapshot signs only the two GET paths and strips extra fields", async (t) => {
  const secret = Buffer.from("test-only").toString("base64");
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    assert.equal(options.cache, "no-store");
    const address = new URL(url);
    assert.equal(address.origin, "https://futures.kraken.com");
    const path = address.pathname.slice("/derivatives".length);
    paths.push(path);
    const hash = createHash("sha256").update(path).digest();
    assert.equal(options.headers.Authent, createHmac("sha512", "test-only").update(hash).digest("base64"));
    assert.equal(options.headers.APIKey, "test");
    return Response.json(path.endsWith("orders") ? orders : positions);
  });
  const snapshot = await readFuturesSnapshot({ apiKey: "test", secret });
  assert.deepEqual(paths.sort(), ["/api/v3/openorders", "/api/v3/openpositions"]);
  assert.deepEqual(snapshot.orders, orders.openOrders);
  assert.deepEqual(snapshot.positions, [{ symbol: "PF_XBTUSD", side: "short", price: 100, size: 2 }]);
});

test("missing or invalid account data never turns into an empty portfolio", () => {
  assert.throws(() => parseFuturesSnapshot({ result: "error" }, orders));
  assert.throws(() => parseFuturesSnapshot(positions, { result: "success" }));
  assert.throws(() => parseFuturesSnapshot(positions, { ...orders, openOrders: [{}] }));
  const empty = parseFuturesSnapshot({ ...positions, openPositions: [] }, { ...orders, openOrders: [] });
  assert.deepEqual(empty.positions, []);
  assert.deepEqual(empty.orders, []);
});

test("hosted service permits signed Kraken account reads only", async (t) => {
  const { hostedKrakenRead } = await import("../deploy/kraken-local-read.mjs");
  const base = "https://futures.kraken.com/derivatives/api/v3/";
  const headers = { APIKey: "fixture", Authent: "fixture", Cookie: "omit" };
  const mock = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "error");
    assert.deepEqual(init.headers, { APIKey: "fixture", Authent: "fixture" });
    return Response.json({ result: "success" });
  });
  for (const path of ["accounts", "openorders", "openpositions"])
    assert.equal((await hostedKrakenRead(new Request(base + path, { headers }))).status, 200);
  for (const url of [base + "sendorder", base + "accounts?x", "https://example.org/accounts"])
    assert.equal((await hostedKrakenRead(new Request(url, { headers }))).status, 403);
  assert.equal((await hostedKrakenRead(new Request(base + "accounts", { method: "POST", headers }))).status, 403);
  assert.equal((await hostedKrakenRead(new Request(base + "accounts"))).status, 401);
  assert.equal(mock.mock.callCount(), 3);
});
