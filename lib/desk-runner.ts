import { env } from "cloudflare:workers";
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import { exchangeCredentials, tradingAccounts, userAccess, runtimeControls } from "../db/schema";
import { resolveStoredAccess } from "./control-access-policy";
import { SERVER_LIVE_TRADING_KEY } from "./live-trading-control";
import { check, nextTicket, settle, completeFlatPosition, type Plan, type State } from "./desk-plan";
import { deskRule } from "./desk-market";
import { protectPartialPosition, terminalOrder } from "./desk-partial-protection";
import {assertStrategyEntry,strategyEntryAllowed} from "./strategy-live-dispatch-guard";
import { DeskEntryNotSubmittedError } from "./desk-missing-order";
import { startDeskExitExecutionTiming } from "./desk-execution-timing";
import {
  manageNative,
  prepareExecution,
  lookup,
  cancelTicket,
} from "./desk-broker";

export type Row = {
  id: string;
  owner: string;
  credential_iv: string;
  config: string;
  state: string;
  revision: number;
  active: number;
};
export function unpack(row: Row) {
  return {
    id: row.id,
    active: row.active === 1,
    revision: row.revision,
    config: JSON.parse(row.config) as Plan,
    state: JSON.parse(row.state) as State,
  };
}
export async function authorize(
  owner: string,
  p: Plan,
  iv?: string,
  live = true,
  exit = false,
) {
  return (await readAuthorization(owner,p,iv,live,exit)).c;
}

async function readAuthorization(
  owner:string, p:Plan, iv:string|undefined, live:boolean, exit:boolean,
  exitPlanId?:string, onRead?:()=>void, onQueryReady?:()=>void,
) {
  // The exit needs the peer's side, allocation and outstanding order IDs,
  // not its full history. Read them with authorization in one SQLite snapshot.
  const peerJson = exitPlanId ? sql<string|null>`(SELECT json_object(
      'config',json_object('side',json_extract(config,'$.side'),'leverage',json_extract(config,'$.leverage'),'margin',json_extract(config,'$.margin')),
      'state',json_object('leg',json_extract(state,'$.leg'),'ticket',json_extract(state,'$.ticket'),'protectionTicket',json_extract(state,'$.protectionTicket')))
      FROM desk_plans WHERE owner=${owner} AND account=${p.accountId} AND symbol=${p.symbol} AND active=1 AND id<>${exitPlanId} LIMIT 1)` : sql<null>`NULL`;
  const db = getDb();
  const query = db
    .select({ c: exchangeCredentials, a: {accountType:tradingAccounts.accountType,executionMode:tradingAccounts.executionMode,isActive:tradingAccounts.isActive,riskLocked:tradingAccounts.riskLocked,maxLeverage:tradingAccounts.maxLeverage},
      u: {role:userAccess.role,dataScope:userAccess.dataScope,permissionsJson:userAccess.permissionsJson,isActive:userAccess.isActive,mustChangePassword:userAccess.mustChangePassword},
      serverEnabled: runtimeControls.enabled, peerJson })
    .from(exchangeCredentials)
    .innerJoin(
      tradingAccounts,
      and(
        eq(tradingAccounts.ownerEmail, exchangeCredentials.ownerEmail),
        eq(tradingAccounts.accountId, exchangeCredentials.accountId),
      ),
    )
    .innerJoin(userAccess, eq(userAccess.email, exchangeCredentials.ownerEmail))
    .leftJoin(runtimeControls, eq(runtimeControls.controlKey, SERVER_LIVE_TRADING_KEY))
    .where(
      and(
        eq(exchangeCredentials.id, p.credentialId),
        eq(exchangeCredentials.ownerEmail, owner),
        eq(exchangeCredentials.accountId, p.accountId),
        eq(exchangeCredentials.exchange, p.venue),
      ),
    )
    .limit(1);
  onQueryReady?.();
  const [row] = await query;
  onRead?.();
  check(
    row &&
      row.a.accountType === "STRATEGY" &&
      row.c.environment === "LIVE" &&
      row.a.executionMode === "LIVE" &&
      (!iv || row.c.apiKeyIv === iv),
    "仅限绑定一致的实盘子账户",
  );
  if (!live) return row;
  const rights = resolveStoredAccess(row.u).permissions;
  check(
    row.u.isActive &&
      !row.u.mustChangePassword &&
      rights.includes("trade:live_order:create") &&
      rights.includes("trade:position:close") &&
      rights.includes("trade:manual:create") &&
      (p.mode !== "GRID" || rights.includes("trade:automation:run")),
    "当前账户权限不足",
  );
  check(
    row.a.isActive &&
      row.c.liveTradingEnabled &&
      row.c.connectionStatus === "VERIFIED" &&
      row.c.lastVerifiedAt &&
      (row.c.exchange !== "BINANCE_USDM" || row.c.positionMode) &&
      !row.c.lastError &&
      row.serverEnabled === true,
    "账户未启用、未校验或服务器实盘已关闭",
  );
  if (!exit) {
    if(p.strategy){check(rights.includes("trade:automation:run"),"未授权策略自动交易");await assertStrategyEntry(env.DB,owner,p);}
    check(
      !row.a.riskLocked &&
        p.leverage <= Math.min(row.a.maxLeverage, row.c.maxLeverage),
      "账户风控锁定或杠杆超过限制",
    );
    check(p.cap <= row.c.maxOrderNotionalUsdt, "超过账户单笔限额");
  }
  return row;
}
export async function heartbeat() {
  const r = await env.DB.prepare(
    "SELECT seen FROM desk_heartbeat WHERE id=1",
  ).first<{ seen: number }>();
  return !!r && Date.now() - r.seen < 20000;
}

export async function peerPlan(owner: string, p: Plan, id: string) {
  const peer = await env.DB.prepare(
    "SELECT * FROM desk_plans WHERE owner=? AND account=? AND symbol=? AND active=1 AND id<>? LIMIT 1",
  )
    .bind(owner, p.accountId, p.symbol, id)
    .first<Row>();
  return peer ? unpack(peer) : undefined;
}
export async function save(
  row: Row,
  s: State,
  delay = 0,
  expectedPeer?: string | null,
  onWriteReady?:()=>void,
) {
  const now = Date.now();
  const active = Number(
    !!s.native || !!s.ticket || !!s.protectionTicket || !!s.leg || (!s.done && !s.paused),
  );
  const stateJson = JSON.stringify(s);
  const write = env.DB.prepare(
    "UPDATE OR IGNORE desk_plans SET state=?,active=?,revision=revision+1,due=?,updated=? WHERE id=? AND owner=? AND revision=? AND deleted=0 AND (?=0 OR (SELECT other.id || ':' || coalesce(json_extract(other.state,'$.leg'),'') FROM desk_plans other WHERE other.owner=desk_plans.owner AND other.account=desk_plans.account AND other.symbol=desk_plans.symbol AND other.active=1 AND other.id<>desk_plans.id LIMIT 1) IS ?)",
  )
    .bind(
      stateJson,
      active,
      now + delay,
      now,
      row.id,
      row.owner,
      row.revision,
      Number(expectedPeer !== undefined),
      expectedPeer ?? null,
    );
  onWriteReady?.();
  const res = await write.run();
  if (res.meta.changes !== 1) return false;
  row.revision++;
  row.state = stateJson;
  row.active = active;
  return true;
}

export function safeMessage(e: unknown) {
  if (e instanceof DeskEntryNotSubmittedError) return `${e.message}${e.code === undefined ? "" : `，错误码 ${e.code}`}`;
  if (e instanceof Error && "code" in e && typeof e.code === "number") return `交易所请求失败，错误码 ${e.code}`;
  const message = e instanceof Error ? e.message : "";
  if (message.includes("POSITION_MANAGEMENT_OWNER_CONFLICT")) return "该账户合约已有其他仓位管理执行权，请先核对归属";
  return /^[\u4e00-\u9fa5A-Za-z0-9 ，、。%–，；或：/]+$/.test(message) &&
    /[\u4e00-\u9fa5]/.test(message) &&
    message.length < 90
    ? message
    : "交易所连接或回报异常，请核对订单";
}
async function run(row: Row, costWake = false) {
  const { config: p, state: s } = unpack(row);
  const db = env.DB;
  const lock = await db
    .prepare(
      "UPDATE desk_plans SET revision=revision+1,due=? WHERE id=? AND revision=? AND active=1 AND (due<=? OR (?=1 AND due=updated+1500))",
    )
    .bind(Date.now() + 60000, row.id, row.revision, Date.now(),Number(costWake))
    .run();
  if (!lock.meta.changes) return;
  row.revision++;
  try {
    const c = await authorize(row.owner, p, row.credential_iv, false);
    delete s.error;
    if(p.strategy){
      if(p.strategy.exitPolicy){
        const costs=await db.prepare("SELECT management_json FROM strategy_live_jobs WHERE desk_plan_id=?").bind(row.id).first<{management_json:string|null}>();
        s.strategyCosts=costs?.management_json?JSON.parse(costs.management_json):undefined;
      }
      if(s.ticket&&!s.ticket.close&&!(await strategyEntryAllowed(db,row.owner,p)))s.ticket.cancel=true;
      const risk=await db.prepare("SELECT a.equity,a.opening_equity,a.peak_equity,a.seen,t.daily_loss_limit_percent FROM strategy_live_account_snapshots a JOIN trading_accounts t ON t.owner_email=a.owner_email AND t.account_id=a.account_id WHERE a.owner_email=? AND a.account_id=?").bind(row.owner,p.accountId).first<{equity:number;opening_equity:number;peak_equity:number;seen:number;daily_loss_limit_percent:number}>();
      if(s.leg&&risk&&Date.now()-risk.seen<30000&&(Math.max(risk.opening_equity,risk.peak_equity)-risk.equity)/Math.max(risk.opening_equity,risk.peak_equity)*100>=risk.daily_loss_limit_percent){s.forceClose=true;s.forceCloseReason="ACCOUNT_DRAWDOWN";}
    }
    if (s.ticket) {
      const t = s.ticket;
      const protect = (rule: Awaited<ReturnType<typeof deskRule>>) => protectPartialPosition({
        plan: p, state: s, rule,
        persist: () => save(row, s, 1500),
        lookup: (ticket) => lookup(c, p, ticket, s),
        prepare: async (ticket) => {
          await authorize(row.owner, p, row.credential_iv, true, true);
          const peer = await peerPlan(row.owner, p, row.id);
          check(p.venue==='BINANCE_USDM'||!peer?.state.ticket && !peer?.state.protectionTicket, "同合约委托待核对");
          return prepareExecution(c, p, s, ticket, rule, peer?.state.leg,[peer?.state.ticket?.id,peer?.state.protectionTicket?.id].filter((x):x is string=>!!x),peer?.config);
        },
      });
      let result: Awaited<ReturnType<typeof lookup>>;
      try { result = await lookup(c, p, t, s); t.reconciliationFailures = 0; }
      catch (error) {
        // Failure to query the unfilled remainder cannot suspend protection
        // of an already confirmed quantity.
        if (s.leg || s.protectionTicket) await protect(await deskRule(p.venue, p.symbol));
        throw error;
      }
      if (result.id) t.exchangeId = result.id;
      t.filled = result.filled;
      t.average = result.filled > 0 && result.price > 0 ? result.price : undefined;
      const rule = await deskRule(p.venue, p.symbol);
      // Book every cumulative fill before attempting cancellation or any network write.
      // While protection is pending, retain the entry ID even after it terminates.
      const terminal = terminalOrder(result.status);
      settle(p, s, rule, result.filled, result.price, result.status, false);
      if (!(await save(row, s, 1500))) return;
      await protect(rule);
      if (terminal && !s.protectionTicket) {
        settle(p, s, rule, result.filled, result.price, result.status);
        if (!s.leg) {
          delete s.forceClose;
          delete s.manualExit;
          completeFlatPosition(p, s, rule);
        }
      } else if (!terminal &&
        ["NEW", "OPEN", "PARTIAL", "PARTIALLY_FILLED"].includes(result.status)
      ) {
        if (t.cancel || result.filled > 0 || Date.now() - t.sent > (p.confirmedOrder?.cancelAfterMs || 180000)) {
          t.cancel = true;
          if (!(await save(row, s, 30000))) return;
          await cancelTicket(c, p, t);
        }
      } else if (!terminal) s.error = "订单状态未知，只查询不重发";
    } else if (s.native && (!s.forceClose || !s.leg)) {
      await authorize(row.owner, p, row.credential_iv, true, true);
      await manageNative(c, p, s, async () => {
        check(await save(row, s, 60000), "保护单状态已变化");
      });
    } else {
      const rule = await deskRule(p.venue, p.symbol);
      const ticket = nextTicket(p, s, rule);
      if (ticket) {
        const exitTrace = ticket.close ? startDeskExitExecutionTiming(ticket.id) : undefined;
        if (exitTrace) s.lastExitExecution = exitTrace.timing;
        // Kraken and entry paths still need the full peer plan.
        const combinedExit = ticket.close && p.venue === "BINANCE_USDM";
        const peer = combinedExit
          ? await readAuthorization(row.owner,p,row.credential_iv,true,true,row.id,
              () => exitTrace?.mark("initialAccessRead"), () => exitTrace?.mark("accessQueryReady")).then(access =>
                access.peerJson ? JSON.parse(access.peerJson) as ReturnType<typeof unpack> : undefined)
          : (await Promise.all([
              authorize(row.owner,p,row.credential_iv,true,ticket.close),
              peerPlan(row.owner,p,row.id),
            ]))[1];
        exitTrace?.mark("authorizedAndPeerChecked");
        if (peer?.state.ticket && (p.venue!=='BINANCE_USDM'||peer.config.side===ticket.side)) {
          s.error = ticket.close
            ? "同合约委托核对中，暂缓平仓"
            : "同合约委托核对中，本次未开仓";
          if (p.mode === "MANUAL" && !s.leg) s.paused = true;
          await save(row, s, 2000);
          return;
        }
        if (
          peer &&
          !(p.venue === "BINANCE_USDM" && p.strategy?.exitPolicy?.model === "QUICK_TREND_15M") &&
          !ticket.close &&
          (peer.state.leg?.side ??
            (peer.config.mode === "MANUAL"
              ? peer.config.side
              : ticket.side)) !== ticket.side
        ) {
          s.error = "同合约已有反向计划，本次信号未执行";
          if (p.mode === "MANUAL" && !s.leg) s.paused = true;
          await save(row, s, 2000);
          return;
        }
        const expectedPeer =
          p.venue === "KRAKEN_FUTURES"
            ? peer
              ? peer.id +
                ":" +
                (peer.state.leg ? JSON.stringify(peer.state.leg) : "")
              : null
            : undefined;
        const send = await prepareExecution(
          c,
          p,
          s,
          ticket,
          rule,
          peer?.state.leg,
          [peer?.state.ticket?.id,peer?.state.protectionTicket?.id].filter((x):x is string=>!!x),
          peer?.config,
          exitTrace,
        );
        exitTrace?.mark("executionPrepared");
        await readAuthorization(row.owner,p,row.credential_iv,true,ticket.close,undefined,
          () => exitTrace?.mark("finalAccessRead"));
        exitTrace?.mark("finalAuthorization");
        check(Date.now() - rule.time < 15000, "行情已过期，请重新确认");
        ticket.signalPrice = rule.price;
        s.ticket = ticket;
        // Commit the client ID before any order write. A lost response is queried, never replayed.
        if (!(await save(row, s, 60000, expectedPeer, () => exitTrace?.mark("ticketWriteReady")))) {
          delete s.ticket;
          s.error = "同合约持仓变化，本次未发单";
          if (p.mode === "MANUAL" && !s.leg) s.paused = true;
          await save(row, s, 2000);
          return;
        }
        exitTrace?.mark("ticketPersisted");
        // Current exposure and wallet reservations are checked before this point.
        // Historical turnover is not an opening budget: do not read or append
        // the legacy rolling-day desk_reservations ledger here.
        if (ticket.key === "ADD" && Date.now() - ticket.sent > 15000) {
          delete s.ticket;
          throw new Error("加仓核验超时，未提交");
        }
        ticket.exchangeId = await send();
        if (exitTrace) exitTrace.timing.outcome = ticket.exchangeId ? "ACKNOWLEDGED" : "FAILED_OR_UNCERTAIN";
        if (!ticket.exchangeId) s.error = "订单待核对，禁止重发";
      }
    }
  } catch (e) {
    if (s.lastExitExecution && s.ticket?.id === s.lastExitExecution.requestId &&
        s.lastExitExecution.outcome !== "ACKNOWLEDGED") {
      s.lastExitExecution.outcome = "FAILED_OR_UNCERTAIN";
    }
    if (e instanceof DeskEntryNotSubmittedError && s.ticket && !s.ticket.close && !s.leg && !s.protectionTicket) {
      s.ticket.submissionFailureCode = e.code;
      const rule = await deskRule(p.venue, p.symbol).catch(() => null);
      if (rule) settle(p, s, rule, 0, 0, "REJECTED");
    }
    if (s.native && !s.native.orders.some((o) => o.sent)) delete s.native;
    if (s.native && s.forceClose && !s.ticket && s.leg) {
      delete s.forceClose;
      delete s.manualExit;
    }
    delete s.addition;
    s.error = s.ticket
      ? "待核对，禁止重发 · " + safeMessage(e)
      : safeMessage(e);
    if (!s.ticket && !s.leg) s.paused = true;
    if (s.ticket && !s.leg && !s.protectionTicket) s.ticket.reconciliationFailures = Math.min(4, (s.ticket.reconciliationFailures ?? 0) + 1);
  }
  await save(
    row,
    s,
    s.native && !s.ticket && !s.forceClose
      ? s.error
        ? 20000
        : s.native.checked
          ? 15000
          : 1000
      : s.error
        ? s.ticket && !s.leg && !s.protectionTicket ? Math.min(30_000, 5000 * 2 ** (s.ticket.reconciliationFailures ?? 0)) : 5000
        : 1500,
  );
}
// Only advance the normal 1.5s idle position delay. A runner lease, manual
// action, exchange ticket or error backoff must keep its existing schedule.
export async function reevaluateDeskCosts(id:string){
 const row=await env.DB.prepare("SELECT * FROM desk_plans WHERE id=? AND active=1 AND deleted=0 AND (due<=? OR due=updated+1500) AND json_extract(state,'$.leg') IS NOT NULL AND json_extract(state,'$.ticket') IS NULL AND json_extract(state,'$.protectionTicket') IS NULL AND json_extract(state,'$.native') IS NULL").bind(id,Date.now()).first<Row>();
 if(row)await run(row,true);
}
export async function runDesk() {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO desk_heartbeat(id,seen) VALUES(1,?)",
  )
    .bind(now)
    .run();
  const rows = await env.DB.prepare(
    "SELECT * FROM desk_plans WHERE active=1 AND due<=? ORDER BY due LIMIT 4",
  )
    .bind(now)
    .all<Row>();
  await Promise.all(rows.results.map(row=>run(row)));
  return rows.results.length;
}
