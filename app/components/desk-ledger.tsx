"use client";
import { useState, useEffect, type ReactNode } from "react";
import { deskLedger } from "../../lib/desk-ledger";
import type { Job } from "../../lib/desk-plan";
const unit = (v: string) => (v === "KRAKEN_FUTURES" ? "USD" : "USDT");
const venues = {
  KRAKEN_FUTURES: "Kraken",
  BINANCE_SPOT: "币安现货",
  BINANCE_USDM: "币安合约",
};
const fmt = (v?: number) =>
  v == null ? "—" : Number(v.toFixed(10)).toString();
const pnl = (v?: number) => (
  <b className={!v ? "" : v > 0 ? "position-gain" : "position-loss"}>
    {v && v > 0 ? "+" : ""}
    {fmt(v)}
  </b>
);
const statuses: Record<string, string> = {
  FILLED: "已成交",
  CANCELLED: "已撤销",
  CANCELED: "已撤销",
  EXPIRED: "已过期",
  REJECTED: "已拒绝",
};
export function DeskLedger({
  kind,
  account,
  filter,
}: {
  kind: "positions" | "profit" | "orders";
  account: string;
  filter: ReactNode;
}) {
  const [jobs, setJobs] = useState<Job[]>([]),
    [error, setError] = useState(""),
    [serverNow, setServerNow] = useState(0),
    [updated, setUpdated] = useState(0),
    [refresh, setRefresh] = useState(0),
    [query, setQuery] = useState(""),
    [mode, setMode] = useState("ALL"),
    [limit, setLimit] = useState(20);
  useEffect(() => {
    let alive = true,
      busy = false;
    async function load() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const r = await fetch("/api/control/desk?ledger=1", {
          cache: "no-store",
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) throw Error();
        const data = await r.json();
        if (alive) {
          setJobs(data.jobs);
          setUpdated(Date.now());
          setServerNow(data.serverTime ?? Date.now());
          setError("");
        }
      } catch {
        if (alive) setError("交易记录刷新失败，请重试");
      } finally {
        busy = false;
      }
    }
    void load();
    document.addEventListener("visibilitychange", load);
    const timer = setInterval(load, 15000);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", load);
      clearInterval(timer);
    };
  }, [refresh]);
  useEffect(() => {
    if (kind !== "positions" || !updated) return;
    const timer = setInterval(() => setServerNow((now) => now + 1000), 1000);
    return () => clearInterval(timer);
  }, [kind, updated]);
  const ledgers = jobs.map((j) => deskLedger(j, serverNow));
  const matches = (x: {
    accountId: string;
    symbol: string;
    mode: string;
    planName?: string;
    id?: string;
    exchangeId?: string;
  }) =>
    (account === "ALL" || account === x.accountId) &&
    (mode === "ALL" || mode === x.mode) &&
    [x.accountId, x.symbol, x.planName, x.id, x.exchangeId]
      .join(" ")
      .toUpperCase()
      .includes(query.trim().toUpperCase());
  const positions = ledgers
    .flatMap((x) => (x.position ? [x.position] : []))
    .filter(matches);
  const orders = ledgers
    .flatMap((x) => x.orders)
    .filter(matches)
    .filter(
      (x) =>
        kind !== "profit" ||
        (x.settled && x.close && x.size > 0 && x.price > 0),
    )
    .sort((a, b) => b.time - a.time);
  const profit = kind === "profit",
    book = kind === "positions",
    rows = book ? positions : orders;
  const label = (x: (typeof positions)[number] | (typeof orders)[number]) => (
    <>
      <strong>
        {x.symbol} · {x.side === "LONG" ? "多" : "空"}
      </strong>
      <small>
        {venues[x.venue]} · {x.accountId}
      </small>
      <small>
        {x.mode === "GRID" ? "网格 · " + x.planName : "手动"} ·{" "}
        {x.plan.slice(0, 8)}
      </small>
    </>
  );
  return (
    <section className="panel control-panel">
      <div className="panel-head">
        <div>
          <h2>
            手动与网格 ·{" "}
            {book ? "持仓分配" : profit ? "已实现毛盈亏" : "订单记录"}
          </h2>
          <p>
            {book
              ? "按计划计算浮盈亏，交易所实际仓位见下方。"
              : "最近 200 个计划，每个计划最多 100 条历史记录。"}{" "}
            未扣手续费及资金费，不与下方报表重复相加。
            {kind === "orders" &&
              "偏差按成交均价对比下单信号价计算，正值表示成交更贵或卖价更低。"}
          </p>
        </div>
        <div className="panel-actions">
          {filter}
          <select
            aria-label="计划来源"
            value={mode}
            onChange={(e) => setMode(e.target.value)}
          >
            <option value="ALL">全部来源</option>
            <option value="MANUAL">手动</option>
            <option value="GRID">网格</option>
          </select>
          <input
            placeholder="合约、计划或订单号"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            className="primary-btn"
            onClick={() => setRefresh((v) => v + 1)}
          >
            刷新
          </button>
        </div>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !updated ? (
        <p>加载中…</p>
      ) : (
        <>
          <p>
            {new Date(updated).toLocaleTimeString()} · {rows.length} 条　
            {kind !== "orders" && rows.some((x) => x.gross == null) && (
              <span>行情或成本缺失，合计仅含可计算记录　</span>
            )}
            {kind !== "orders" &&
              ["USD", "USDT"].map((u) => {
                const values = rows.filter(
                  (x) => unit(x.venue) === u && x.gross != null,
                );
                return values.length ? (
                  <span key={u}>
                    {pnl(values.reduce((sum, x) => sum + (x.gross ?? 0), 0))}{" "}
                    {u}　
                  </span>
                ) : null;
              })}
          </p>
          <div className="data-table">
            <table>
              <thead>
                <tr>
                  {(book
                    ? [
                        "仓位 / 来源",
                        "数量",
                        "计划均价",
                        "标记价",
                        "浮动盈亏",
                        "异常",
                      ]
                    : [
                        "合约 / 来源",
                        "记录时间",
                        "用途",
                        profit ? "成交量" : "成交量 / 委托量",
                        profit ? "成交均价 / 成本" : "成交均价 / 委托信息",
                        profit ? "已实现毛盈亏" : "状态",
                        "订单号",
                      ]
                  ).map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {book
                  ? positions.slice(0, limit).map((x) => (
                      <tr key={x.plan}>
                        <td>{label(x)}</td>
                        <td>{x.left}</td>
                        <td>{fmt(x.price)}</td>
                        <td>{fmt(x.mark)}</td>
                        <td>
                          {pnl(x.gross)} {unit(x.venue)}
                        </td>
                        <td>{x.error || "—"}</td>
                      </tr>
                    ))
                  : orders.slice(0, limit).map((x) => (
                      <tr key={x.plan + x.id}>
                        <td>{label(x)}</td>
                        <td>
                          {x.time ? new Date(x.time).toLocaleString() : "—"}
                        </td>
                        <td>{x.purpose}</td>
                        <td>
                          {x.size}
                          {!profit && <> / {x.requested ?? "—"}</>}
                        </td>
                        <td>
                          {fmt(x.price || undefined)} {unit(x.venue)}
                          {!profit && x.limit != null && (
                            <small>限价 {fmt(x.limit)}</small>
                          )}
                          {!profit && x.trigger != null && (
                            <small>触发价 {fmt(x.trigger)}</small>
                          )}
                          {!profit && x.signalPrice != null && (
                            <small>
                              信号价 {fmt(x.signalPrice)}
                              {x.deviation != null &&
                                ` · 偏差 ${x.deviation.toFixed(4)}%`}
                            </small>
                          )}
                          {profit && <small>成本 {fmt(x.basis)}</small>}
                        </td>
                        <td>
                          {profit ? (
                            <>
                              {pnl(x.gross)} {unit(x.venue)}
                            </>
                          ) : (
                            (statuses[x.status] ?? x.status)
                          )}
                        </td>
                        <td>
                          {x.exchangeId || "—"}
                          <small>{x.id}</small>
                        </td>
                      </tr>
                    ))}
                {!rows.length && (
                  <tr>
                    <td className="empty-table-cell" colSpan={book ? 6 : 7}>
                      暂无匹配记录
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {rows.length > limit && (
            <button onClick={() => setLimit(limit + 30)}>加载更多</button>
          )}
        </>
      )}
    </section>
  );
}
