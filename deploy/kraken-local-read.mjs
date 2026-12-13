import { get } from "node:https";

const paths = new Set(["accounts", "openpositions", "openorders", "tickers"]
  .map((name) => "/derivatives/api/v3/" + name));

// Only the TCP connection goes through the loopback SSH forward.
// Node verifies the upstream certificate against Kraken's hostname.
export function localKrakenRead(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Kraken 转发端口无效");
  return async (request) => {
    const url = new URL(request.url);
    const host = "futures.kraken.com";
    if (request.method !== "GET" || url.origin !== "https://" + host ||
        url.search || !paths.has(url.pathname)) return new Response(null, { status: 403 });
    const headers = { Host: host };
    if (!url.pathname.endsWith("/tickers")) {
      headers.APIKey = request.headers.get("APIKey");
      headers.Authent = request.headers.get("Authent");
      if (!headers.APIKey || !headers.Authent) return new Response(null, { status: 401 });
    }
    return new Promise((resolve) => {
      const fail = () => resolve(new Response(null, { status: 502 }));
      const connection = get({
        host: "127.0.0.1", port, servername: host, headers, path: url.pathname,
        signal: AbortSignal.timeout(12000),
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return fail();
        }
        const chunks = [];
        let size = 0;
        res.on("error", fail);
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) {
            res.destroy();
            return fail();
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), {
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        })));
      });
      connection.on("error", fail);
    });
  };
}
