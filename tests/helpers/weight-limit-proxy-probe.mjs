import http from "node:http";

const nativeFetch = globalThis.fetch;
let responseHeaders = {};
let dispatched = 0;
globalThis.fetch = async () => {
  if (!process.env.WEIGHT_ACCOUNTING_PROBE) throw Error("External network disabled");
  dispatched++;
  return Response.json({}, {headers: responseHeaders});
};
globalThis.WebSocket = class extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 0;
  send() {}
  close() { this.readyState = 3; }
};
process.env.PORT = "0";
const createServer = http.createServer;
let ready;
const listening = new Promise(resolve => { ready = resolve; });
http.createServer = (...args) => {
  const server = createServer(...args);
  server.once("listening", () => ready(server.address().port));
  return server;
};
await import("../../deploy/binance-proxy.mjs");
const port = await listening;
if (process.env.WEIGHT_ACCOUNTING_PROBE) {
  const root = `http://127.0.0.1:${port}`;
  const baseline = (await (await nativeFetch(root + "/metrics")).json()).rest.localEstimatedWeight;
  const initialDispatches = dispatched;
  const samples = [];
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  for (const [method, route, used, minute] of [
    ["GET", "openOrders?symbol=AAAUSDT", 35, 0],
    ["GET", "openOrders", null, 0],
    ["GET", "accountConfig", 31, 0],
    ["POST", "marginType", 36, 0],
    ["POST", "leverage", 1, 1],
    ["POST", "order", 39, 0],
    ["GET", "order", 2, 1],
    ["DELETE", "order", null, 1],
    ["GET", "leverageBracket", 3, 1],
  ]) {
    responseHeaders = {date: new Date(now + minute * 60_000).toUTCString()};
    if (used !== null) responseHeaders["x-mbx-used-weight-1m"] = String(used);
    const res = await nativeFetch(root + "/live/fapi/v1/" + route, {method});
    if (!res.ok) throw Error(await res.text());
    const {rest} = await (await nativeFetch(root + "/metrics")).json();
    samples.push([rest.localEstimatedWeight - baseline, rest.binanceObservedWeight]);
  }
  console.log("ACCOUNTING=" + JSON.stringify({samples, dispatched: dispatched - initialDispatches}));
  process.exit(0);
}
const metrics = await (await nativeFetch(`http://127.0.0.1:${port}/metrics`)).json();
console.log("WEIGHT_LIMIT_PROBE=" + JSON.stringify(metrics.rest));
process.exit(0);
