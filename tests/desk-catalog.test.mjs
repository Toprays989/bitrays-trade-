import { test } from "node:test";
import assert from "node:assert/strict";
import { marketDesk } from "../deploy/kraken-market.mjs";
import { krakenContracts, contractMatches } from "../lib/desk-catalog.ts";
const symbol = "PF_AAVEUSD",
  url = "https://futures.kraken.com/derivatives/api/v3/";
const rule = {
  symbol,
  tradeable: true,
  contractSize: 1,
  tickSize: 0.01,
  contractValueTradePrecision: 2,
  postOnly: false,
};
const q = { symbol, markPrice: 90, suspended: false };
test("Kraken search resolves AAVE by base, pair and venue code; excludes unsupported markets", () => {
  const list = krakenContracts([rule], [q]);
  for (const s of ["aave", "AAVE/USD", "PF_AAVEUSD", "aav"])
    assert.equal(contractMatches(list, s)[0].symbol, symbol);
  for (const patch of [
    { tradeable: false },
    { suspended: true },
    { postOnly: true },
    { contractSize: 10 },
    { tickSize: 0 },
  ])
    assert.equal(krakenContracts([{ ...rule, ...patch }], [q]).length, 0);
  assert.equal(krakenContracts([rule], [{ ...q, suspended: true }]).length, 0);
});
test("one public feed, merged requests, live price and de-duplicated trades", async (t) => {
  const calls = [],
    sent = [];
  let socket, tick;
  t.mock.method(globalThis, "setInterval", (fn, ms) => {
    if (ms === 2000) tick = fn;
    return { unref() {} };
  });
  t.mock.method(globalThis, "WebSocket", function () {
    socket = {readyState:1,send:(data)=>sent.push(JSON.parse(data))}; return socket;
  });
  t.mock.method(globalThis, "fetch", async (path) => {
    calls.push(path);
    return Response.json({
      result: "success",
      instruments: [rule],
      tickers: [q],
      candles: [
        {
          time: Math.floor(Date.now() / 1800000) * 1800000,
          close: 89,
          open: 89,
          low: 89,
          high: 89,
          volume: 1,
        },
      ],
    });
  });
  const desk = marketDesk(() => assert.fail("unexpected private request"));
  const get = async (chart = false) =>
    (
      await desk(
        new Request(url + "tickers", {
          headers: {
            "x-desk-symbol": symbol,
            "x-desk-chart": chart ? "1" : "0",
          },
        }),
      )
    ).json();
  await Promise.all(Array.from({ length: 30 }, () => get()));
  assert.equal(calls.length, 2);
  await get(true);
  tick();
  const event = (data) =>
    socket.onmessage({
      data: JSON.stringify({ ...data, product_id: symbol, time: Date.now() }),
    });
  event({ feed: "ticker", markPrice: 91, suspended: false });
  for (let n = 0; n < 2; n++)
    event({ feed: "trade", seq: 5, price: 91, qty: 2 });
  assert.equal((await get()).tickers[0].markPrice, 91);
  assert.equal((await get(true)).bars.at(-1).volume, 3);
  assert.equal(calls.length, 3);
  assert.equal(sent.filter((x) => x.event === "subscribe").length, 2);
});
test("429 blocks repeated public requests", async (t) => {
  const upstream = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(null, { status: 429, headers: { "Retry-After": "90" } }),
  );
  const desk = marketDesk(() => assert.fail());
  for (let i = 0; i < 8; i++)
    assert.equal((await desk(new Request(url + "instruments"))).status, 503);
  assert.equal(upstream.mock.callCount(), 1);
});
test("Kraken aliases resolve full contract codes and prioritize BTC over wrapped assets",()=>{
 const list=["PF_WBTCUSD","PF_XBTUSD","PF_AAVEUSD"].map(symbol=>({symbol,price:1}));
 for(const text of ["BTC","PF_BTCUSD","BTC-USDT-PERP","BTC/USD 永续合约"])assert.equal(contractMatches(list,text)[0].symbol,"PF_XBTUSD");
 assert.equal(contractMatches(list,"pf_aave-usd")[0].symbol,"PF_AAVEUSD");
});
