import { env } from "cloudflare:workers";
import { evaluateBook, newLedger, submitPaper, type Ledger, type PaperRequest } from "../../../../lib/kraken-paper";
import { getKrakenQuotes } from "../../../../lib/kraken-public";
import { runPaperRebound } from "../../../../lib/kraken-rebound";
import { isResponse, requirePermission } from "../shared";

export const dynamic = "force-dynamic";

type Snapshot = { version: number; ledger: Ledger };
const headers = { "Cache-Control": "private, no-store" };

async function load(owner: string): Promise<Snapshot> {
  const row = await env.DB.prepare("SELECT version,state_json FROM kraken_paper_ledgers WHERE owner_email=?")
    .bind(owner).first<{ version: number; state_json: string }>();
  return row ? { version: row.version, ledger: JSON.parse(row.state_json) } : { version: 0, ledger: newLedger(5) };
}

export async function GET(request: Request) {
  const user = await requirePermission(request, "trade:manual:create");
  if (isResponse(user)) return user;
  return Response.json(await load(user.email), { headers });
}

export async function POST(request: Request) {
  const user = await requirePermission(request, "trade:manual:create");
  if (isResponse(user)) return user;
  if (!request.headers.get("content-type")?.startsWith("application/json")) return new Response(null, { status: 415 });
  const body = await request.json() as {
    version: number; action: "tick" | "cancel" | "submit" | "start" | "stop"; pair: string; order?: PaperRequest;
  };
  const { version, ledger } = await load(user.email);
  const conflict = () => Response.json({ error: "账本已更新，请复核后重试" }, { status: 409 });
  if (version !== body.version) return conflict();
  const symbol = ledger.rebound?.pair ?? ledger.position?.symbol ?? ledger.pending?.symbol ?? body.pair;
  if (symbol !== body.pair || !["BTC/USD", "ETH/USD"].includes(symbol)) return conflict();
  let next = ledger;
  let quote;
  if (body.action === "start" || body.action === "stop") {
    const operator = await requirePermission(request, "trade:automation:run");
    if (isResponse(operator)) return operator;
    if (body.action === "start" && (ledger.rebound || ledger.position || ledger.pending)) return conflict();
    next = { ...ledger, rebound: body.action === "start" ? { pair: symbol, samples: [] } : undefined };
  } else if (body.action === "cancel") {
    if (!ledger.pending) return conflict();
    next = { ...ledger, pending: null };
  } else {
    const service = (env as unknown as { KRAKEN_READ?: { fetch: typeof fetch } }).KRAKEN_READ;
    const rows = await getKrakenQuotes("futures", service?.fetch.bind(service)).catch(() => []);
    const row = rows.find((item) => item.pair === symbol);
    if (!row) return Response.json({ error: "行情断开，暂停模拟撮合" }, { status: 503 });
    quote = { bid: Number(row.bid), ask: Number(row.ask) };
    try {
      if (ledger.rebound && body.action !== "tick") return conflict();
      next = ledger.rebound ? runPaperRebound(ledger, quote, row.mark, Date.now()) : evaluateBook(ledger, quote);
      if (body.action === "submit" && next === ledger) {
        const order = body.order;
        if (!order || order.symbol !== symbol || typeof order.id !== "string" || !/^[\w-]{1,64}$/.test(order.id)) {
          return new Response(null, { status: 400 });
        }
        const { id, direction, quantity, action, limit, stop, target } = order;
        next = submitPaper(ledger, { symbol, id, direction, quantity, action, limit, stop, target }, quote);
      } else if (body.action !== "tick" && body.action !== "submit") {
        return new Response(null, { status: 400 });
      }
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "模拟委托失败" }, { status: 422 });
    }
  }
  if (next !== ledger) {
    const json = JSON.stringify(next);
    const result = version === 0
      ? await env.DB.prepare("INSERT OR IGNORE INTO kraken_paper_ledgers VALUES (?,1,?)").bind(user.email, json).run()
      : await env.DB.prepare("UPDATE kraken_paper_ledgers SET version=version+1,state_json=? WHERE owner_email=? AND version=?")
          .bind(json, user.email, version).run();
    if (result.meta.changes !== 1) return conflict();
  }
  return Response.json({ ledger: next, quote, version: version + Number(next !== ledger),
    superseded: body.action === "submit" && !next.processed.includes(body.order?.id ?? "") }, { headers });
}
