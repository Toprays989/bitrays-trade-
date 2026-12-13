import { request as send } from "node:https";

const paths = new Set(["accounts", "openpositions", "openorders", "tickers", "instruments", "fills"]
  .map((name) => "/derivatives/api/v3/" + name));

// Only the TCP connection goes through the loopback SSH forward.
// Node verifies the upstream certificate against Kraken's hostname.
export function localKrakenRead(port, allowTrading = false) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Kraken 转发端口无效");
  return async (request) => {
    const url = new URL(request.url);
    const host = "futures.kraken.com";
    const post = request.method === "POST" && allowTrading &&
      ["/derivatives/api/v3/sendorder", "/derivatives/api/v3/cancelorder", "/derivatives/api/v3/orders/status"].includes(url.pathname);
    if (url.origin !== "https://" + host || url.search ||
        (!post && (request.method !== "GET" || !paths.has(url.pathname)))) return new Response(null, { status: 403 });
    const headers = { Host: host };
    if (!url.pathname.endsWith("/tickers") && !url.pathname.endsWith("/instruments")) {
      headers.APIKey = request.headers.get("APIKey");
      headers.Authent = request.headers.get("Authent");
      if (!headers.APIKey || !headers.Authent) return new Response(null, { status: 401 });
    }
    const body = post ? await request.text() : undefined;
    if (post) headers["Content-Type"] = "application/x-www-form-urlencoded";
    return new Promise((resolve) => {
      const fail = () => resolve(new Response(null, { status: 502 }));
      const connection = send({
        method: request.method,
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
      connection.end(body);
    });
  };
}

// Miniflare service binding. Forward only the three signed account reads over Node TLS.
export async function hostedKrakenRead(request) {
  const url = new URL(request.url);
  const prefix = "https://futures.kraken.com/derivatives/api/v3/";
  if (request.method !== "GET" ||
      !["accounts", "openpositions", "openorders"].some(name => url.href === prefix + name))
    return new Response(null, { status: 403 });
  const APIKey = request.headers.get("APIKey");
  const Authent = request.headers.get("Authent");
  if (!APIKey || !Authent) return new Response(null, { status: 401 });
  try {
    const response = await fetch(url, {
      headers: { APIKey, Authent }, redirect: "error", signal: AbortSignal.timeout(9000),
    });
    if (response.ok) return new Response(await response.arrayBuffer(), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch {
    // Never include upstream errors or authentication headers in the response.
  }
  return new Response(null, { status: 502 });
}

// Separate from KRAKEN_READ. Only the authenticated order worker gets this binding.
export async function krakenDeskTransport(request) {
  const url = new URL(request.url);
  const path = url.pathname.slice("/derivatives/api/v3/".length);
  const publicData = ["tickers", "instruments"].includes(path);
  const method = publicData || path === "fills" ? "GET" : "POST";
  if (url.href !== "https://futures.kraken.com/derivatives/api/v3/" + path ||
      request.method !== method || (!publicData && !["fills", "sendorder", "cancelorder", "orders/status"].includes(path)))
    return new Response(null, { status: 403 });
  const headers = new Headers();
  if (!publicData) {
    for (const key of ["APIKey", "Authent"]) {
      const value = request.headers.get(key);
      if (!value) return new Response(null, {status:401});
      headers.set(key,value);
    }
  }
  const body = method === "POST" ? await request.text() : undefined;
  if (body) headers.set("content-type", "application/x-www-form-urlencoded");
  try {
    const res = await fetch(url, {method, headers, body, redirect:"error", signal:AbortSignal.timeout(9000)});
    return new Response(await res.arrayBuffer(), {status:res.status, headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
  } catch { return new Response(null, {status:502}); }
}
