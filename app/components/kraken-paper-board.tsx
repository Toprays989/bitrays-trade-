"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { evaluateBook, newLedger, submitPaper, type Book, type PaperIntent } from "../../lib/kraken-paper";
import type { KrakenQuote } from "../../lib/kraken-public";

const labels = { open: "开仓", add: "补仓", reduce: "减仓", close: "平仓" };

export function KrakenPaperBoard() {
  const [ledger, setLedger] = useState(newLedger);
  const current = useRef(ledger);
  const [pair, setPair] = useState("BTC/USD");
  const [quote, setQuote] = useState<(Book & { at: number }) | null>(null);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [action, setAction] = useState<PaperIntent>("open");
  const position = ledger.position;

  const update = useCallback((next: typeof ledger) => {
    current.current = next;
    setLedger(next);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function tick() {
      try {
        const response = await fetch("/api/control/kraken-quotes?market=futures", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(13000)]),
        });
        if (!response.ok) throw new Error();
        const data: { quotes: KrakenQuote[] } = await response.json();
        if (controller.signal.aborted) return;
        const row = data.quotes.find((item) => item.pair === pair);
        if (!row) throw new Error();
        const book = { bid: Number(row.bid), ask: Number(row.ask), at: Date.now() };
        setQuote(book);
        setOffline(false);
        try {
          update(evaluateBook(current.current, book));
        } catch (failure) {
          setError((failure as Error).message);
        }
      } catch {
        if (controller.signal.aborted) return;
        setQuote(null);
        setOffline(true);
      }
      timer = setTimeout(tick, 15000);
    }
    void tick();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pair, update]);

  return (
    <section className="panel control-panel">
      <div className="panel-head">
        <div>
          <h2>Kraken 永续 · 模拟下单</h2>
          <p>独立练习账户，初始 10,000 USD，按 1 倍名义金额计算。离开面板后清空。</p>
          <p>每 15 秒按买一卖一模拟全额成交及检查止盈止损，未计手续费和资金费。</p>
        </div>
        <select aria-label="模拟合约" value={pair} disabled={!!position || !!ledger.pending}
          onChange={(event) => { setPair(event.target.value); setQuote(null); setError(""); }}>
          <option>BTC/USD</option><option>ETH/USD</option>
        </select>
      </div>
      <p>{offline ? "行情断开，暂停模拟撮合" : quote
        ? `买一 ${quote.bid} · 卖一 ${quote.ask} · ${new Date(quote.at).toLocaleTimeString()}`
        : "正在读取 Kraken 报价…"}</p>
      <p>余额 {ledger.balance.toFixed(2)} USD · {position
        ? `${position.direction === "long" ? "多" : "空"}仓 ${position.quantity} · 均价 ${position.average.toFixed(4)} · 止损 ${position.stop ?? "—"} · 止盈 ${position.target ?? "—"}`
        : "空仓"}</p>
      {ledger.pending ? (
        <p>限价挂单 · {labels[ledger.pending.action]} · {ledger.pending.direction} · {ledger.pending.quantity} @ {ledger.pending.limit}
          <button type="button" onClick={() => { update({ ...ledger, pending: null }); setError(""); }}>撤销模拟挂单</button>
        </p>
      ) : (
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!quote || Date.now() - quote.at > 20000) return setError("请等待最新行情");
          const data = new FormData(event.currentTarget);
          const optional = (name: string) => data.get(name) ? Number(data.get(name)) : undefined;
          try {
            const intent = position ? action : "open";
            const next = submitPaper(current.current, {
              symbol: pair, id: crypto.randomUUID(), direction: position?.direction ?? (data.get("side") === "short" ? "short" : "long"),
              action: intent, quantity: intent === "close" && position ? position.quantity : Number(data.get("quantity")),
              limit: optional("limit"), stop: optional("stop"), target: optional("target"),
            }, quote);
            update(next);
            setAction("add");
            setError("");
            event.currentTarget.reset();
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
          <button type="submit" className="primary-btn" disabled={!quote}>模拟{position ? labels[action] : "开仓"}</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {ledger.fills.slice(0, 5).map((fill) => (
        <p key={fill.id}>{fill.symbol} · {labels[fill.action]} · {fill.side === "buy" ? "买" : "卖"} {fill.quantity} @ {fill.price} · 已实现 {fill.realized.toFixed(2)} USD</p>
      ))}
    </section>
  );
}
