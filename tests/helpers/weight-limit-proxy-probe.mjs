import http from "node:http";

const nativeFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error("External network disabled"); };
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
const metrics = await (await nativeFetch(`http://127.0.0.1:${port}/metrics`)).json();
console.log("WEIGHT_LIMIT_PROBE=" + JSON.stringify(metrics.rest));
process.exit(0);
