import {auditOrderPermissionFailure} from "../shared";
import {auditOrder} from "../../../../lib/order-request-audit";
import {readStrategyProfitPeriod} from "../../../../lib/strategy-profit-period";
import {readDeskManagement} from "../../../../lib/desk-management-read-model";
import { env } from "cloudflare:workers";
import {assertStrategyDeskAction} from "../../../../lib/strategy-live-dispatch-guard";
import { requirePermission, isResponse } from "../shared";
import { deskConflict } from "../../../../lib/desk-guard";
import { getSession } from "../../../../lib/app-auth";
import { isSecureCredentialRequest } from "../../../../lib/credential-vault";
import { isExchange } from "../../../../lib/account-exchange";
import {
  deskRule,
  krakenCatalog,
  krakenBars,
} from "../../../../lib/desk-market";
import {
  authorize,
  heartbeat,
  unpack,
  peerPlan,
  save,
  safeMessage,
  type Row,
} from "../../../../lib/desk-runner";
import {
  initialState,
  shareable,
  checkAddition,
  nativeOrders,
  validate,
  check,
  type Plan,
} from "../../../../lib/desk-plan";
import {
  getBinanceLiveKlines,
  getBinanceLiveOpenInterestHistory,
} from "../../../../lib/binance-usdm-live";

export const dynamic = "force-dynamic";
function reply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}
export async function GET(req: Request) {
  const user = await requirePermission(req, new URL(req.url).searchParams.has("ledger")?"trade:dashboard:view":"trade:manual:create");
  if (isResponse(user)) return user;
  const params = new URL(req.url).searchParams;
  const venue = params.get("venue"),
    symbol = params.get("symbol") ?? "";
  try {
    if (params.has("ledger") && params.has("profitPeriod")) return reply(await readStrategyProfitPeriod(env.DB,user.email,params));
    if (venue) {
      check(isExchange(venue), "交易所无效");
      if (venue === "KRAKEN_FUTURES" && params.has("chart"))
        return reply({ bars: await krakenBars(symbol) });
      if (venue === "KRAKEN_FUTURES" && params.has("catalog"))
        return reply({ contracts: await krakenCatalog() });
      if (
        params.has("chart") &&
        venue === "BINANCE_USDM" &&
        /^[A-Z0-9]{2,25}USDT$/.test(symbol)
      ) {
        const [bars, oi] = await Promise.all([
          getBinanceLiveKlines(symbol, "30m", 48, { includeCurrent: true }),
          getBinanceLiveOpenInterestHistory(symbol, "30m", 48).catch(() => []),
        ]);
        return reply({
          bars: bars.map((b) => ({
            time: b.openTime,
            close: b.close,
            volume: b.volume,
            interest: oi.find((o) => o.timestamp === b.openTime)?.value,
          })),
        });
      }
      return reply({ rule: await deskRule(venue, symbol) });
    }
    return reply(await readDeskManagement(env.DB,user.email,params.has("ledger")));
  } catch (e) {
    return reply({ error: safeMessage(e) }, 400);
  }
}

export async function POST(req: Request) {
  const user = await requirePermission(req, "trade:manual:create");
  if (isResponse(user)) return auditOrderPermissionFailure(req,user,"LIVE");
  return auditOrder(req,user.email,"LIVE",async()=>{
  if (
    !(await getSession(req, user.email)) ||
    !req.headers.get("content-type")?.startsWith("application/json") ||
    req.headers.get("sec-fetch-site") === "cross-site"
  )
    return reply({ error: "请从站内登录后操作" }, 403);
  try {
    const {
      action,
      id,
      config,
      confirmation,
      revision,
      ticketId,
      quantity,
      expectedSize,
      legId,
      environment,
    } = (await req.json()) as {
      action: string;
      id: string;
      config?: Plan;
      confirmation?: string;
      revision?: number;
      ticketId?: string;
      quantity?: number;
      expectedSize?: number;
      legId?: number;
      environment?: string;
    };
    check(typeof id === "string" && /^[a-f0-9-]{36}$/.test(id), "请求编号无效");
    const db = env.DB,
      now = Date.now();
    check(environment === "LIVE", "仅接受实盘环境确认");
    const existing = await db
      .prepare("SELECT * FROM desk_plans WHERE owner=? AND id=? AND deleted=0")
      .bind(user.email, id)
      .first<Row>();
    const current = existing ? unpack(existing) : null;
    if(action==="SAVE"||action==="SUBMIT")check(!current?.config.confirmedOrder,"已确认的订单不能覆盖入场配置");
    assertStrategyDeskAction(action,config,current?.config);
    check(!config?.confirmedOrder&&!config?.entryGrid,"确认单和分档网格请使用原始入口");
    check(
      !existing ||
        existing.revision === revision ||
        (action === "CANCEL" &&
          ticketId &&
          ticketId === current?.state.ticket?.id) ||
        ((action === "CLOSE" || action === "ADD" || action === "PROTECT") &&
          legId &&
          legId === current?.state.lastAt) ||
        (action === "PAUSE" && existing.active === 1),
      "状态变化，请刷新重试",
    );
    const p =
      action === "SAVE" || action === "SUBMIT" ? config : current?.config;
    check(
      p &&
        isExchange(p.venue) &&
        Number.isSafeInteger(p.credentialId) &&
        typeof p.accountId === "string",
      "交易账户无效",
    );
    const s = current?.state ?? initialState();
    const control =
      action === "START" ||
      action === "SUBMIT" ||
      action === "CLOSE" ||
      action === "ADD" ||
      action === "PROTECT";
    if (control) {
      check(isSecureCredentialRequest(req), "请通过安全连接启用实盘");
      check(
        confirmation === "LIVE " + p.accountId + " " + p.symbol + " " + action,
        "确认信息不符",
      );
      check(await heartbeat(), "执行器离线，禁止提交");
    }
    if (p.mode === "GRID")
      check(
        user.permissions.includes("trade:automation:run"),
        "未授权自动交易",
      );
    if (action === "SAVE" || action === "SUBMIT") {
      const grid = action === "SAVE";
      check(
        grid ? p.mode === "GRID" : p.mode === "MANUAL" && !existing,
        "类型不符或重复提交",
      );
      check(
        !existing ||
          (!existing.active &&
            current?.config.mode === "GRID" &&
            !s.leg &&
            !s.ticket),
        "请先暂停并完成仓位核对",
      );
      const c = await authorize(user.email, p, undefined, !grid);
      check(!p.at || p.at > now, "请设置未来的下单时间");
      const rule = await deskRule(p.venue, p.symbol);
      validate(p, rule);
      check(
        p.cap <= c.maxOrderNotionalUsdt && p.leverage <= c.maxLeverage,
        "请核对账户单笔及杠杆上限",
      );
      if (!grid) {
        const peer = await peerPlan(user.email, p, id);
        check(
          !peer || shareable(p, peer),
          "同合约仅可共用同向的 Kraken 手动市价单与网格，原生保护需独占",
        );
      }
      const state = initialState();
      state.paused = grid;
      if (existing) {
        const update = await db
          .prepare(
            "UPDATE desk_plans SET account=?,symbol=?,config=?,state=?,credential_iv=?,updated=?,revision=revision+1 WHERE id=? AND owner=? AND revision=? AND active=0",
          )
          .bind(
            p.accountId,
            p.symbol,
            JSON.stringify(p),
            JSON.stringify({
              ...state,
              history: s.history.map((h) => ({
                ...h,
                accountId: h.accountId ?? current?.config.accountId,
                venue: h.venue ?? current?.config.venue,
                symbol: h.symbol ?? current?.config.symbol,
                planName: h.planName ?? current?.config.name,
              })),
              realizedGross:
                p.accountId === current?.config.accountId &&
                p.symbol === current.config.symbol
                  ? s.realizedGross
                  : undefined,
              total: s.total,
              lastAt: s.lastAt,
            }),
            c.apiKeyIv,
            now,
            id,
            user.email,
            existing.revision,
          )
          .run();
        check(update.meta.changes === 1, "配置已发生变化");
      } else {
        const result = await db
          .prepare(
            "INSERT OR IGNORE INTO desk_plans(id,owner,account,symbol,credential_iv,config,state,active,due,updated) VALUES(?,?,?,?,?,?,?,?,?,?)",
          )
          .bind(
            id,
            user.email,
            p.accountId,
            p.symbol,
            c.apiKeyIv,
            JSON.stringify(p),
            JSON.stringify(state),
            Number(!grid),
            p.at || now,
            now,
          )
          .run();
        check(
          result.meta.changes === 1,
          "重复请求或同一账户同币种已有活动计划",
        );
      }
      return reply({ id, queued: !grid }, 201);
    }
    check(
      (existing && !s.done) || (existing && action === "DELETE"),
      "计划不存在或已结束",
    );
    if (action === "DELETE") {
      check(
        !existing.active && !s.leg && !s.ticket,
        "运行中或存在仓位，不能删除",
      );
      const result = await db
        .prepare(
          "UPDATE desk_plans SET deleted=1,revision=revision+1 WHERE id=? AND owner=? AND active=0 AND revision=?",
        )
        .bind(id, user.email, existing.revision)
        .run();
      check(result.meta.changes === 1, "状态变化，请刷新");
      return reply({ id });
    }
    if (action === "START") {
      check(
        p.mode === "GRID" && s.paused && !s.ticket && !s.leg,
        "只可启动空仓的暂停网格",
      );
      const peer = await peerPlan(user.email, p, id);
      check(
        !peer || shareable(p, peer),
        "同合约仅可共用同向的 Kraken 手动市价单与网格，原生保护需独占",
      );
      await authorize(user.email, p, existing.credential_iv);
      validate(p, await deskRule(p.venue, p.symbol));
      delete s.previous;
      delete s.error;
      s.paused = false;
    } else if (action === "PAUSE") {
      s.paused = true;
      if (p.mode === "MANUAL" && !s.ticket && !s.leg) s.done = true;
    } else if (action === "CANCEL") {
      check(
        s.ticket &&
          !s.ticket.close &&
          user.permissions.includes("trade:order:cancel"),
        "无可撤销开仓单或未授权",
      );
      s.ticket.cancel = true;
      s.paused = true;
    } else if (action === "PROTECT") {
      check(
        existing.active &&
          s.leg &&
          s.lastAt === legId &&
          s.leg.left === expectedSize &&
          user.permissions.includes("trade:position:risk_edit") &&
          user.permissions.includes("trade:order:cancel"),
        "持仓已变化或缺少保护单权限",
      );
      await authorize(user.email, p, existing.credential_iv, true, true);
      check(
        !(await peerPlan(user.email, p, id)),
        "共享仓位使用各计划独立的服务器止盈止损，不能启用原生保护",
      );
      const orders = nativeOrders(p, s, await deskRule(p.venue, p.symbol));
      s.native = {
        orders,
        side: s.leg.side,
        basis: s.leg.price,
        expires: now + 60000,
        status: "待提交",
      };
    } else if (action === "ADD") {
      check(
        existing.active &&
          s.leg &&
          s.lastAt === legId &&
          s.leg.left === expectedSize &&
          !s.addition &&
          typeof quantity === "number",
        "仓位已变化或加仓处理中，请刷新",
      );
      await authorize(user.email, p, existing.credential_iv);
      const rule = await deskRule(p.venue, p.symbol);
      checkAddition(p, s, rule, quantity);
      s.addition = { size: quantity, expires: now + 15000 };
    } else if (action === "CLOSE") {
      check(
        !s.native || !s.native.orders.some((o) => o.sent && !o.exchangeId),
        "保护单回报待核对",
      );
      check(
        !s.forceClose &&
          (expectedSize === undefined || expectedSize === s.leg?.left),
        "平仓处理中或仓位已变化，请刷新",
      );
      delete s.addition;
      check(s.leg && !s.ticket, "当前无可平仓数量或已有未决委托");
      await authorize(user.email, p, existing.credential_iv, true, true);
      s.manualExit = { actor: "MANUAL", user: user.email, requestedAt: Date.now(), requestId: crypto.randomUUID() };
      s.forceClose = true;
      s.paused = true;
    } else throw new Error("未知操作");
    if (!(await save(existing, s))) {
      if (action === "START") {
        const conflict = await deskConflict(user.email, p.accountId, p.symbol);
        if (conflict) return conflict;
      }
      return reply({ error: "计划状态变化，请刷新核对" }, 409);
    }
    return reply({ id });
  } catch (e) {
    return reply({ error: safeMessage(e) }, 409);
  }
  });
}
