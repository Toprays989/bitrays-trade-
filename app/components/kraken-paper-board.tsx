"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { newLedger, type Book, type PaperIntent, type PaperRequest } from "../../lib/kraken-paper";

const labels = { open: "开仓", add: "补仓", reduce: "减仓", close: "平仓" };
type PaperResponse = {
  version: number; ledger: ReturnType<typeof newLedger>; quote?: Book; error?: string; superseded?: boolean;
};

export function KrakenPaperBoard() {
  const [ledger, setLedger] = useState(newLedger);
  const version = useRef<number | null>(null);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [pair, setPair] = useState("BTC/USD");
  const [quote, setQuote] = useState<(Book & { at: number }) | null>(null);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [action, setAction] = useState<PaperIntent>("add");
  const position = ledger.position;

  const sync = useCallback(async (operation: "tick" | "submit" | "cancel" | "start" | "stop", order?: PaperRequest) => {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    try {
      const path = "/api/control/kraken-paper";
      if (version.current === null) {
        const result = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(10000) });
        if (!result.ok) throw new Error("模拟账本加载失败");
        const saved = await result.json() as PaperResponse;
        version.current = saved.version;
        setLedger(saved.ledger);
        const restored = saved.ledger.rebound?.pair ?? saved.ledger.position?.symbol ?? saved.ledger.pending?.symbol;
        if (restored && restored !== pair) {
          setPair(restored);
          return false;
        }
        if (operation !== "tick") return false;
      }
      const response = await fetch(path, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: version.current, action: operation, pair, order }),
        signal: AbortSignal.timeout(16000),
      });
      const data = await response.json() as PaperResponse;
      if (!response.ok) throw new Error(data.error ?? "账本更新失败");
      version.current = data.version;
      setLedger(data.ledger);
      if (data.quote) setQuote({ ...data.quote, at: Date.now() });
      setOffline(false);
      setError(data.superseded ? "持仓已变化，本次委托未提交" : "");
      return !data.superseded;
    } catch (failure) {
      version.current = null;
      setQuote(null);
      setOffline(true);
      setError((failure as Error).message);
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }, [pair]);

  const interval = ledger.rebound ? 2000 : 15000;
  useEffect(() => {
    const first = setTimeout(() => void sync("tick"), 0);
    const timer = setInterval(() => void sync("tick"), interval);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [sync, interval]);

  return (
    <section className="panel control-panel">
      <div className="panel-head">
        <div>
          <h2>Kraken 永续 · 模拟下单</h2>
          <p>独立练习账户，初始 10,000 USD，按 1 倍名义金额计算。按账户保存，关闭面板后暂停撮合。</p>
          <p>每 {interval / 1000} 秒按买一卖一模拟全额成交，每次成交模拟手续费 0.05%，未计资金费。</p>
        </div>
        <select aria-label="模拟合约" value={pair} disabled={busy || !!ledger.rebound || !!position || !!ledger.pending}
          onChange={(event) => { setPair(event.target.value); setQuote(null); setError(""); }}>
          <option>BTC/USD</option><option>ETH/USD</option>
        </select>
      </div>
      <p>{offline ? "行情断开，暂停模拟撮合" : quote
        ? `买一 ${quote.bid} · 卖一 ${quote.ask} · ${new Date(quote.at).toLocaleTimeString()}`
        : "正在读取 Kraken 报价…"}</p>
      <p>累计手续费 {ledger.fees.toFixed(4)} USD · 余额 {ledger.balance.toFixed(2)} USD · {position
        ? `${position.direction === "long" ? "多" : "空"}仓 ${position.quantity} · 均价 ${position.average.toFixed(4)} · 止损 ${position.stop ?? "—"} · 止盈 ${position.target ?? "—"}`
        : "空仓"}</p>
      {!position && !ledger.pending && !ledger.rebound &&
        <button type="button" disabled={busy || !quote} onClick={() => void sync("start")}>启动三分钟反弹模拟 · 单合约 20 USD</button>}
      {ledger.rebound ? (
        <p>三分钟反弹模拟 · 已采集 {ledger.rebound.samples.length} 个标记价格样本
          <button type="button" disabled={busy} onClick={() => void sync("stop")}>停止模拟策略并保留仓位</button>
        </p>
      ) : ledger.pending ? (
        <p>限价挂单 · {labels[ledger.pending.action]} · {ledger.pending.direction} · {ledger.pending.quantity} @ {ledger.pending.limit}
          <button type="button" disabled={busy} onClick={() => void sync("cancel")}>撤销模拟挂单</button>
        </p>
      ) : (
        <form onSubmit={async (event) => {
          event.preventDefault();
          if (!quote || Date.now() - quote.at > 20000) return setError("请等待最新行情");
          const form = event.currentTarget;
          const data = new FormData(form);
          const optional = (name: string) => data.get(name) ? Number(data.get(name)) : undefined;
          try {
            const intent = position ? action : "open";
            const accepted = await sync("submit", {
              symbol: pair, id: crypto.randomUUID(), direction: position?.direction ?? (data.get("side") === "short" ? "short" : "long"),
              action: intent, quantity: intent === "close" && position ? position.quantity : Number(data.get("quantity")),
              limit: optional("limit"), stop: optional("stop"), target: optional("target"),
            });
            if (!accepted) return;
            setAction("add");
            setError("");
            form.reset();
          } catch (failure) {
            setError((failure as Error).message);
          }
        }}>
          <div className="add-account-grid">
            {position ? <label>操作<select value={action} onChange={(e) => setAction(e.target.value as PaperIntent)}>
              <option value="add">补仓</option><option value="reduce">部分减仓</option><option value="close">全部平仓</option>
            </select></label> : <label>开仓方向<select name="side"><option value="long">做多</option><option value="short">做空</option></select></label>}
            {(!position || action !== "close") && <label>数量<input name="quantity" type="number" step="any" min="0" required /></label>}
            <label>限价（留空为市价）<input name="limit" type="number" step="any" /></label>
            {(!position || action === "add") && <>
              <label>止损价<input name="stop" type="number" step="any" /></label>
              <label>止盈价<input name="target" type="number" step="any" /></label>
            </>}
          </div>
          <button type="submit" className="primary-btn" disabled={busy || !quote}>模拟{position ? labels[action] : "开仓"}</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {ledger.fills.slice(0, 5).map((fill) => (
        <p key={fill.id}>{fill.symbol} · {labels[fill.action]} · {fill.side === "buy" ? "买" : "卖"} {fill.quantity} @ {fill.price} · 手续费 {fill.fee.toFixed(4)} · 毛盈亏 {fill.realized.toFixed(2)} USD</p>
      ))}
    </section>
  );
}
