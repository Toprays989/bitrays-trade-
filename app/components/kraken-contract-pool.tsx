"use client";
import { useEffect, useState, useRef, type ReactNode } from "react";
import { visibleRows, type PoolSnapshot } from "../../lib/kraken-pool";

const format = (n: number | null, digits = 12) =>
  n === null
    ? "—"
    : n.toLocaleString("en-US", { maximumFractionDigits: digits });

export function KrakenContractPool({ selector }: { selector: ReactNode }) {
  const [data, setData] = useState<PoolSnapshot | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("VOLUME_DESC");
  const refresh = useRef(() => {});
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function load() {
      if (pending || document.hidden) return;
      pending = true;
      setBusy(true);
      try {
        const response = await fetch("/api/control/kraken-pool", {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(15000),
          ]),
        });
        if (controller.signal.aborted) return;
        if ([401, 403].includes(response.status)) {
          setData(null);
          setError("请检查登录状态和合约池查看权限");
          return;
        }
        if (!response.ok) throw Error();
        const value = await response.json();
        if (!Array.isArray(value.rows) || !Number.isFinite(value.time))
          throw Error();
        if (!controller.signal.aborted) {
          setData(value);
          setError("");
        }
      } catch {
        if (!controller.signal.aborted) setError("Kraken 行情刷新失败");
      } finally {
        pending = false;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    refresh.current = load;
    void load();
    const timer = setInterval(load, 60000);
    document.addEventListener("visibilitychange", load);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);
  const rows = visibleRows(data?.rows ?? [], query, sort);
  return (
    <div className="work-page">
      <section className="panel control-panel">
        <div className="panel-head">
          <div>
            <h2>Kraken 合约池</h2>
            <p>
              USD 线性永续合约 · 与手动下单共用合约目录，仅展示行情与交易规格
            </p>
          </div>
          <div className="panel-actions">
            {selector}
            <span
              role="status"
              className={error ? "source-tag danger-source" : "guard"}
            >
              {error}
              {data
                ? (error ? " · 上次快照 " : "行情快照 ") +
                  new Date(data.time).toLocaleTimeString("zh-CN")
                : error
                  ? ""
                  : "加载中…"}
            </span>
            <button onClick={() => refresh.current()} disabled={busy}>
              {busy ? "刷新中…" : "↻ 刷新 Kraken"}
            </button>
          </div>
        </div>
        <div className="symbol-pool-summary">
          <span>
            总数 <b>{data?.rows.length ?? "—"}</b>
          </span>
          <span>
            当前显示 <b>{data ? rows.length : "—"}</b>
          </span>
        </div>
        <div className="filterbar">
          <label>
            ⌕{" "}
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索合约代码或名称"
            />
          </label>
          <select
            aria-label="合约排序"
            value={sort}
            onChange={(e) => setSort(e.target.value)}
          >
            <option value="VOLUME_DESC">按交易金额从高到低</option>
            <option value="CHANGE_DESC">按涨幅从高到低</option>
            <option value="CHANGE_ASC">按跌幅从高到低</option>
            <option value="SYMBOL">按合约名称排序</option>
          </select>
          <span>每分钟刷新 · 数量下限不含网格策略加成</span>
        </div>
        <div className="data-table symbol-pool-table">
          <table>
            <thead>
              <tr>
                {[
                  "合约",
                  "最新价格",
                  "24h 成交额 (USD)",
                  "24h 最高",
                  "24h 最低",
                  "24h 涨跌",
                  "合约最小数量",
                  "数量步长",
                  "价格步长",
                  "标记价格",
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.symbol}>
                  <td>
                    <b>{r.symbol}</b>
                    <small>
                      {r.symbol.slice(3, -3) === "XBT"
                        ? "BTC"
                        : r.symbol.slice(3, -3)}
                    </small>
                  </td>
                  <td>{format(r.last)}</td>
                  <td>{format(r.volume, 2)}</td>
                  <td>{format(r.high)}</td>
                  <td>{format(r.low)}</td>
                  <td
                    className={
                      !r.change ? "" : r.change > 0 ? "positive" : "negative"
                    }
                  >
                    {r.change === null
                      ? "—"
                      : (r.change > 0 ? "+" : "") + format(r.change, 2) + "%"}
                  </td>
                  <td>
                    <b>{format(r.step)}</b>
                  </td>
                  <td>{format(r.step)}</td>
                  <td>{format(r.tick)}</td>
                  <td>{format(r.price)}</td>
                </tr>
              ))}
              {!rows.length && (
                <tr>
                  <td colSpan={10}>
                    {data
                      ? "未找到匹配的 Kraken 合约"
                      : error || "正在读取合约…"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
