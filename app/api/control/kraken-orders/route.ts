import { env } from "cloudflare:workers";
import { getSession } from "../../../../lib/app-auth";
import { liveTradingAllowedByServer } from "../../../../lib/live-trading-control";
import { readFlexWallet, readFuturesSnapshot, readResource } from "../../../../lib/kraken-futures";
import { markets, prepareOrder, reconcile, signedPost, type Instrument, type Intent } from "../../../../lib/kraken-execution";
import { requirePermission, isResponse } from "../shared";

export const dynamic = "force-dynamic";

type Service = { fetch: typeof fetch };
type Bindings = {
  KRAKEN_READ?: Service; KRAKEN_TRADE?: Service;
  NQ_KRAKEN_FUTURES_OWNER?: string; NQ_KRAKEN_FUTURES_KEY?: string;
  NQ_KRAKEN_FUTURES_SECRET?: string; NQ_KRAKEN_MAX_USD?: string;
};
type Entry = { intent_json: string; exchange_id: string | null; status: string; filled: number; updated_at: number };

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  if (url.hostname !== "127.0.0.1" || request.headers.get("origin") !== url.origin ||
      !request.headers.get("content-type")?.startsWith("application/json")) return reply({ error: "仅允许本机同源访问" }, 403);
  const body = await request.json() as { operation: string; intent?: Intent; id?: string; confirm?: string };
  const { operation, intent } = body;
  const permission = operation === "cancel" ? "trade:order:cancel" : operation === "status" || operation === "list"
    ? "trade:dashboard:view" : intent?.action === "stop" || intent?.action === "target"
      ? "trade:position:risk_edit" : intent?.action === "close" || intent?.action === "reduce"
        ? "trade:position:close" : "trade:live_order:create";
  const user = await requirePermission(request, permission);
  if (isResponse(user)) return user;
  const config = env as unknown as Bindings;
  const owner = user.email;
  if (user.role !== "ADMIN" || config.NQ_KRAKEN_FUTURES_OWNER?.trim().toLowerCase() !== owner ||
      !await getSession(request, owner)) return reply({ error: "账户未授权" }, 403);
  const apiKey = config.NQ_KRAKEN_FUTURES_KEY;
  const secret = config.NQ_KRAKEN_FUTURES_SECRET;
  const read = config.KRAKEN_READ;
  const trade = config.KRAKEN_TRADE;
  if (!apiKey || !secret || !read || !trade) return reply({ error: "Kraken 实盘通道未启用" }, 403);
  const reader = read.fetch.bind(read);
  const credentials = { apiKey, secret, reader };
  const transport = trade.fetch.bind(trade);
  const account = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKey))))
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const db = env.DB;
  if (operation === "list") {
    const rows = await db.prepare("SELECT client_id,symbol,status,filled,updated_at FROM kraken_order_requests WHERE owner_email=? AND account_key=? ORDER BY updated_at DESC LIMIT 50")
      .bind(owner, account).all();
    return reply({ orders: rows.results });
  }
  const id = operation === "submit" ? intent?.id : body.id;
  if (!id || !/^[a-zA-Z0-9_-]{8,100}$/.test(id)) return reply({ error: "请求编号无效" }, 400);
  const key = [owner, account, id];
  const where = "owner_email=? AND account_key=? AND client_id=?";
  const lookup = () => db.prepare("SELECT * FROM kraken_order_requests WHERE " + where).bind(...key).first<Entry>();
  const current = await lookup();
  if (operation === "submit" && current) return reply({ status: current.status, filled: current.filled, replay: true });
  if (operation !== "submit" && !current) return reply({ error: "没有该账户的订单" }, 404);
  const order: Intent | undefined = current ? JSON.parse(current.intent_json) : intent;
  if (!order || !Object.hasOwn(markets, order.symbol)) return reply({ error: "合约无效" }, 400);
  const post = (path: Parameters<typeof signedPost>[2], params: URLSearchParams) =>
    signedPost(credentials, transport, path, params);
  if (operation === "status" && current) {
    if (["SENDING", "CANCELLING"].includes(current.status) && Date.now() - current.updated_at < 60000) {
      return reply(currentResult(current), 202);
    }
    if (["FILLED", "BLOCKED", "REJECTED", "CANCELLED"].includes(current.status)) return reply(currentResult(current));
    try {
      const [reported, fills] = await Promise.all([
        post("orders/status", new URLSearchParams({ cliOrdIds: id })),
        readResource(credentials, "fills"),
      ]);
      const result = reconcile(order, current.exchange_id, reported, fills);
      const filled = Math.max(current.filled, result.filled);
      const updated = await db.prepare("UPDATE kraken_order_requests SET status=?,exchange_id=?,filled=?,updated_at=? WHERE " + where + " AND updated_at=? AND status=?")
        .bind(result.status, result.id, filled, Date.now(), ...key, current.updated_at, current.status).run();
      if (!updated.meta.changes) return reply({ error: "状态已变化，请重新查询" }, 409);
      return reply({ status: result.status, filled });
    } catch {
      return reply({ error: "核对未完成，请勿重发" }, 503);
    }
  }
  if (body.confirm !== "KRAKEN " + operation + " " + id || !await liveTradingAllowedByServer()) {
    return reply({ error: "请检查实盘总开关及确认内容" }, 403);
  }
  if (operation === "cancel" && current) {
    if (!current.exchange_id || !["OPEN", "PARTIAL", "UNKNOWN"].includes(current.status)) return reply({ error: "请先核对订单" }, 409);
    const claim = await db.prepare("UPDATE kraken_order_requests SET status='CANCELLING',updated_at=? WHERE " + where + " AND status=?")
      .bind(Date.now(), ...key, current.status).run();
    if (!claim.meta.changes) return reply({ error: "正在处理" }, 409);
    let status = "UNKNOWN";
    try {
      const result = await post("cancelorder", new URLSearchParams({ order_id: current.exchange_id }));
      if (result.result === "success" && result.cancelStatus?.status === "cancelled" &&
          result.cancelStatus.order_id === current.exchange_id) status = "CANCEL_PENDING";
    } catch { /* Recover from authoritative status instead of retrying the mutation. */ }
    await db.prepare("UPDATE kraken_order_requests SET status=?,updated_at=? WHERE " + where + " AND status='CANCELLING'")
      .bind(status, Date.now(), ...key).run();
    return reply({ status });
  }
  if (operation !== "submit" || !intent) return reply({ error: "操作无效" }, 400);
  const claim = await db.prepare(`
    INSERT OR IGNORE INTO kraken_order_requests
      (owner_email,account_key,client_id,symbol,intent_json,status,updated_at)
    SELECT ?,?,?,?,?,'SENDING',? WHERE NOT EXISTS (
      SELECT 1 FROM kraken_order_requests WHERE owner_email=? AND account_key=? AND symbol=?
      AND status IN ('SENDING','UNKNOWN','CANCELLING','CANCEL_PENDING')
    )`)
    .bind(...key, order.symbol, JSON.stringify(order), Date.now(), owner, account, order.symbol).run();
  if (!claim.meta.changes) return reply({ error: "存在待核对委托，已拦截重复请求" }, 409);
  let status = "BLOCKED";
  let exchangeId: string | null = null;
  let error = "行情、账户或交易规则无法核实";
  try {
    const marketData = async (path: string) => {
      const response = await reader("https://futures.kraken.com/derivatives/api/v3/" + path);
      if (!response.ok) throw new Error();
      const data = await response.json() as { result: string; instruments: Instrument[]; tickers: {symbol: string; markPrice: number; suspended: boolean}[] };
      if (data.result !== "success") throw new Error();
      return data;
    };
    const [catalog, ticker, snapshot, wallet] = await Promise.all([
      marketData("instruments"), marketData("tickers"), readFuturesSnapshot(credentials), readFlexWallet(credentials),
    ]);
    const instrument = catalog.instruments.find((item) => item.symbol === order.symbol);
    const quote = ticker.tickers.find((item) => item.symbol === order.symbol);
    if (!instrument || !quote || quote.suspended) throw new Error();
    let fields;
    try {
      fields = prepareOrder(order, { instrument, snapshot, mark: quote.markPrice,
        available: wallet.available, maxUsd: Number(config.NQ_KRAKEN_MAX_USD) });
    } catch (failure) {
      error = (failure as Error).message;
      throw failure;
    }
    if (!await liveTradingAllowedByServer()) throw new Error();
    status = "UNKNOWN";
    const result = await post("sendorder", fields);
    const sent = result.sendStatus;
    if (result.result === "success" && sent?.order_id) {
      exchangeId = sent.order_id;
      if (sent.status === "placed") status = "OPEN";
    }
  } catch { /* Persist the stage reached. Never re-submit after an ambiguous transport failure. */ }
  await db.prepare("UPDATE kraken_order_requests SET status=?,exchange_id=?,updated_at=? WHERE " + where + " AND status='SENDING'")
    .bind(status, exchangeId, Date.now(), ...key).run();
  return status === "BLOCKED" ? reply({ status, error }, 422) : reply({ status, id }, 202);
}

function currentResult(row: Entry) {
  return { status: row.status, filled: row.filled };
}
