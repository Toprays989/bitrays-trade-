"use client";
import {ORDER_PAGE_VERSION} from "../client/order-audit";
import { TradeRefresh } from "./trade-controls";

import {deskGross} from "../../lib/desk-ledger";
import { PositionTableHead } from "./position-table-head";
import { rounded, targets, type Job } from "../../lib/desk-plan";
import { useState, useCallback, useRef, useEffect } from "react";
import type { FuturesSnapshot } from "../../lib/kraken-futures";

export function KrakenFuturesSnapshot({ accountId }: { accountId: string }) {
  const [snapshot, setSnapshot] = useState<FuturesSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [jobs, setJobs] = useState<Job[]>([]);
  const [online, setOnline] = useState(false);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [now, setNow] = useState(Date.now);
  const lock = useRef(false);
  const refresh = useCallback(async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const res = await fetch(
        "/api/control/kraken-futures?accountId=" +
          encodeURIComponent(accountId),
        { cache: "no-store", signal: AbortSignal.timeout(15000) },
      );
      if (!res.ok) throw Error();
      const data: FuturesSnapshot = await res.json();
      if (!Array.isArray(data.positions) || !Array.isArray(data.orders))
        throw Error();
      setSnapshot(data);
      setError("");
    } catch {
      setError("Kraken 查询失败，持仓与挂单状态未知，请刷新核对");
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }, [accountId]);
  useEffect(() => {
    let alive = true,
      loading = false;
    async function poll() {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const response = await fetch("/api/control/desk", {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw Error();
        const data: { jobs: Job[]; online: boolean } = await response.json();
        if (alive) {
          setJobs(
            data.jobs.filter(
              (j) =>
                j.config.venue === "KRAKEN_FUTURES" &&
                j.config.accountId === accountId &&
                (j.active || !!j.state.leg),
            ),
          );
          setOnline(data.online);
        }
      } catch {
        if (alive) setOnline(false);
      } finally {
        loading = false;
      }
    }
    const start = setTimeout(() => {
      void refresh();
      void poll();
    }, 0);
    const clock = setInterval(() => {
      setNow(Date.now());
      void poll();
    }, 5000);
    const book = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 60000);
    return () => {
      alive = false;
      clearTimeout(start);
      clearInterval(clock);
      clearInterval(book);
    };
  }, [accountId, refresh]);
  async function act(job: Job, action: "CLOSE" | "ADD" | "PROTECT") {
    if (sending || !job.state.leg) return;
    const { config: p, state: s } = job;
    const l = job.state.leg;
    const add = action === "ADD";
    const title =
      (p.mode === "GRID" ? "网格 " + p.name : "手动") +
      " · " +
      accountId +
      " · " +
      p.symbol +
      " · " +
      (l.side === "LONG" ? "多" : "空");
    setMessage("");
    let quantity: number | undefined;
    if (add) {
      const input = window.prompt(
        title +
          "\n当前数量 " +
          l.left +
          "，输入同方向市价加仓数量（原单上限 " +
          p.cap +
          " USD）",
      );
      if (input === null) return;
      quantity = Number(input);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        setMessage("请输入正数数量");
        return;
      }
    }
    if (
      !window.confirm(
        title +
          "\n" +
          (action === "PROTECT"
            ? "实盘挂出只减仓止损 " +
              p.stop +
              "% 和止盈 " +
              targets(p).join(" / ") +
              "%，按标记价格触发市价单。切换后停止本地重复触发，禁止加仓。若仅部分挂单成功，请立即核对交易所。"
            : add
              ? "实盘市价加仓 " + quantity + "，成交后按新均价重算止盈止损。"
              : "实盘只减仓市价平仓 " + l.left + "，并停止此计划继续开仓。") +
          "\n确认提交？",
      )
    )
      return;
    setSending(true);
    try {
      const response = await fetch("/api/control/desk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({entryPoint:"KRAKEN_POSITION",pageVersion:ORDER_PAGE_VERSION,
          action,
          id: job.id,
          revision: job.revision,
          environment: "LIVE",
          legId: s.lastAt,
          expectedSize: l.left,
          quantity,
          confirmation: "LIVE " + p.accountId + " " + p.symbol + " " + action,
        }),
      });
      const data = await response.json();
      setMessage(
        response.ok
          ? action === "PROTECT"
            ? "已申请原生保护，请等待交易所逐单核对。"
            : "已提交执行请求，等待交易所成交。请刷新核对持仓。"
          : data.error || "请求被拒绝，请刷新核对",
      );
      if (response.ok) {
        setOnline(false);
        setTimeout(() => void refresh(), 7000);
      }
    } catch {
      setMessage("回报未知，请先核对订单和持仓，勿重复提交");
      setOnline(false);
    } finally {
      setSending(false);
    }
  }
  return (
    <section className="panel control-panel live-position-panel trade-kraken">
      <div className="panel-head">
        <div>
          <h2>{accountId} · Kraken 合约</h2>
          <p>
            默认由服务器监控，停机或关闭实盘时无法触发。原生保护按 Kraken
            标记价格触发，以交易所实际挂单为准。预估浮盈亏未计手续费及资金费。
          </p>
        </div>
        <TradeRefresh busy={busy} scope="Kraken 持仓与挂单" onClick={refresh} />
      </div>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {snapshot &&
        !error &&
        jobs.some(
          (j) =>
            !!j.state.leg &&
            !snapshot.positions.some(
              (p) =>
                p.symbol === j.config.symbol &&
                p.side.toUpperCase() === j.state.leg?.side,
            ),
        ) && <p role="alert">托管记录与交易所快照不一致，请刷新核对。</p>}
      {snapshot && !error && (
        <div className="data-table">
          <p>
            接收时间 {new Date(snapshot.receivedAt).toLocaleString()} · 持仓{" "}
            {snapshot.positions.length} · 挂单 {snapshot.orders.length}
          </p>
          {!snapshot.positions.length && !snapshot.orders.length && !error && <p className="trade-empty">暂无持仓或挂单</p>}
          {snapshot.positions.length > 0 && (
            <table>
              <PositionTableHead />
              <tbody>
                {snapshot.positions.flatMap((position) => {
                  const group = jobs.filter(
                    (j) => j.config.symbol === position.symbol,
                  );
                  const allocations = group.filter(
                    (j) =>
                      j.config.symbol === position.symbol &&
                      j.state.leg?.side === position.side.toUpperCase(),
                  );
                  const total = rounded(
                    allocations.reduce(
                      (sum, j) => sum + (j.state.leg?.left ?? 0),
                      0,
                    ),
                  );
                  return (allocations.length ? allocations : [undefined]).map(
                    (job) => {
                      const p = job?.config,
                        s = job?.state,
                        l = s?.leg;
                      const realized=job?deskGross(job):undefined;
                      const matched =
                        l &&
                        total === position.size &&
                        !group.some(
                          (j) => j.state.leg && j.state.leg.side !== l.side,
                        );
                      const fresh =
                        !!s?.observed && Math.abs(now - s.observed) < 20000;
                      const mark = fresh ? s?.previous : undefined;
                      const sign = position.side === "long" ? 1 : -1;
                      const pnl =
                        mark === undefined
                          ? undefined
                          : (mark - (l?.price ?? position.price)) *
                            (l?.left ?? position.size) *
                            sign;
                      const trigger = (percent: number) =>
                        rounded(
                          l!.price *
                            (1 + (sign * percent) / (100 * p!.leverage)),
                        );
                      const blocked =
                        busy ||
                        sending ||
                        !!error ||
                        !matched ||
                        !online ||
                        group.some((j) => !!j.state.ticket) ||
                        !!s?.forceClose ||
                        snapshot.orders.some(
                          (o) =>
                            o.symbol === position.symbol &&
                            !(
                              o.reduceOnly &&
                              o.orderId &&
                              s?.native?.orders.some(
                                (g) => g.exchangeId === o.orderId,
                              )
                            ),
                        ) ||
                        now - snapshot.receivedAt > 90000;
                      return (
                        <tr key={job?.id ?? position.symbol + position.side}>
                          <td>
                            <strong>{position.symbol}</strong>
                            <br />
                            {sign === 1 ? "多" : "空"} · Kraken
                            <small>
                              {p?.mode === "GRID"
                                ? "网格 · " + p.name
                                : p
                                  ? "手动"
                                  : "外部仓位"}
                            </small>
                          </td>
                          <td>
                            {l?.left ?? position.size}
                            <small>交易所合计 {position.size}</small>
                            <br />
                            Flex · 杠杆未返回
                          </td>
                          <td>
                            交易所均价 {position.price}
                            <br />持 {l?.price ?? "—"}
                            <br />标 {mark ?? "—"}
                          </td>
                          <td>—</td>
                          <td>
                            <b
                              className={
                                pnl === undefined || pnl === 0
                                  ? ""
                                  : pnl > 0
                                    ? "position-gain"
                                    : "position-loss"
                              }
                            >
                              {pnl === undefined
                                ? "—"
                                : (pnl > 0 ? "+" : "") +
                                  pnl.toFixed(5) +
                                  " USD"}
                            </b>
                            {s && (
                              <small
                                className={
                                  !realized
                                    ? ""
                                    : realized > 0
                                      ? "position-gain"
                                      : "position-loss"
                                }
                              >
                                已实现毛盈亏 {realized ?? "—"} USD
                              </small>
                            )}
                            <br />
                            ROE —
                          </td>
                          <td>
                            {!online
                              ? "执行状态未知"
                              : !job
                                ? "未匹配托管计划"
                                : !matched
                                  ? "数量不一致"
                                  : s?.ticket
                                    ? "委托待核对"
                                    : s?.addition
                                      ? "加仓待执行"
                                      : s?.forceClose
                                        ? "平仓待执行"
                                        : !fresh
                                          ? "监控数据过期"
                                          : s?.error
                                            ? "执行异常"
                                            : "数量及方向一致"}
                            {s?.error && <p role="alert">{s.error}</p>}
                          </td>
                          <td>
                            {p && l ? (
                              <>
                                <strong>
                                  {s?.native
                                    ? s.error ||
                                      !online ||
                                      !matched ||
                                      (s.native.checked &&
                                        now - s.native.checked > 40000)
                                      ? "原生保护待核对"
                                      : s.native.status
                                    : matched &&
                                        online &&
                                        fresh &&
                                        !s?.ticket &&
                                        !s?.error &&
                                        !s?.forceClose
                                      ? "服务器监控中"
                                      : "计划参数 · 请核对"}
                                </strong>
                                {targets(p).map((v, i) => (
                                  <div key={i}>
                                    止盈 {v}% ·{" "}
                                    {s?.native?.orders[i + 1]?.trigger ??
                                      trigger(v)}{" "}
                                    {s?.native
                                      ? s.native.orders[i + 1]?.filled ===
                                        s.native.orders[i + 1]?.size
                                        ? "已执行"
                                        : s.native.orders[i + 1]?.filled
                                          ? "部分成交"
                                          : ""
                                      : i < l.taken
                                        ? "已执行"
                                        : ""}
                                  </div>
                                ))}
                                <div>
                                  止损 {p.stop}% ·{" "}
                                  {s?.native?.orders[0]?.trigger ??
                                    trigger(p.stop)}
                                </div>
                                {s?.native && (
                                  <small>
                                    已获订单号{" "}
                                    {
                                      s.native.orders.filter(
                                        (o) => o.exchangeId,
                                      ).length
                                    }
                                    /{s.native.orders.length} ·{" "}
                                    {s.native.checked
                                      ? new Date(
                                          s.native.checked,
                                        ).toLocaleTimeString()
                                      : "未完成核验"}
                                  </small>
                                )}
                                {p.split && p.trail && (
                                  <div>
                                    末格回撤 {p.floor}% ·{" "}
                                    {l.trailing ? "已启用" : "待触发"}
                                  </div>
                                )}
                              </>
                            ) : (
                              "无匹配计划"
                            )}
                          </td>
                          <td>
                            <div className="live-position-actions">
                              {group.length > 1 && (
                                <small>共享 · 服务器保护</small>
                              )}
                              {group.length === 1 && job && !s?.native && (
                                <button
                                  className="text-action"
                                  type="button"
                                  disabled={
                                    blocked ||
                                    !fresh ||
                                    !!s?.addition ||
                                    !!l?.taken ||
                                    !!(p?.split && p.trail)
                                  }
                                  onClick={() => act(job, "PROTECT")}
                                >
                                  原生保护
                                </button>
                              )}
                              <button
                                className="text-action"
                                type="button"
                                disabled={blocked}
                                onClick={() => job && act(job, "CLOSE")}
                              >
                                平仓
                              </button>
                              <button
                                className="text-action"
                                type="button"
                                disabled={
                                  blocked ||
                                  !!s?.native ||
                                  !fresh ||
                                  !!s?.addition ||
                                  !!s?.error ||
                                  s?.paused ||
                                  !!l?.taken ||
                                  l?.left !== l?.original ||
                                  p?.mode !== "MANUAL"
                                }
                                onClick={() => job && act(job, "ADD")}
                              >
                                加仓
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    },
                  );
                })}
              </tbody>
            </table>
          )}
          {snapshot.orders.length > 0 && (
            <table className="trade-working-orders">
              <thead>
                <tr>
                  <th>挂单合约</th>
                  <th>方向</th>
                  <th>类型</th>
                  <th>触发价</th>
                  <th>已成交</th>
                  <th>剩余</th>
                  <th>只减仓</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.orders.map((order, index) => (
                  <tr key={index}>
                    <td>{order.symbol}</td>
                    <td>{order.side === "buy" ? "买" : "卖"}</td>
                    <td>{order.orderType}</td>
                    <td>{order.stopPrice ?? "—"}</td>
                    <td>{order.filledSize}</td>
                    <td>{order.unfilledSize}</td>
                    <td>{order.reduceOnly ? "是" : "否"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
