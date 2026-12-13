"use client";

import { useEffect, useState } from "react";
import type { KrakenMarket, KrakenQuote } from "../../lib/kraken-public";

type Snapshot = { quotes: KrakenQuote[]; receivedAt: number };

function QuoteTable({ market }: { market: KrakenMarket }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch(`/api/control/kraken-quotes?market=${market}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
          cache: "no-store",
        });
        if (!response.ok) throw new Error("行情不可用");
        const data: Snapshot = await response.json();
        if (controller.signal.aborted) return;
        setSnapshot(data);
        setFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setSnapshot(null);
        setFailed(true);
      }
      timer = setTimeout(refresh, 15000);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [market]);

  if (!snapshot) return <p role="status">{failed ? "报价暂不可用，15 秒后重试" : "正在读取报价…"}</p>;
  return (
    <div className="data-table">
      <table>
        <thead><tr><th>交易对</th><th>买一价（USD）</th><th>卖一价（USD）</th></tr></thead>
        <tbody>
          {["BTC/USD", "ETH/USD"].map((pair) => {
            const quote = snapshot.quotes.find((item) => item.pair === pair);
            return <tr key={pair}><td>{pair}</td><td>{quote?.bid ?? "暂无报价"}</td><td>{quote?.ask ?? "暂无报价"}</td></tr>;
          })}
        </tbody>
      </table>
      <p>最近接收 {new Date(snapshot.receivedAt).toLocaleTimeString()} · 每 15 秒刷新</p>
    </div>
  );
}

export function KrakenQuotes({ refreshVersion }: { refreshVersion: number }) {
  const [open, setOpen] = useState(false);
  const [market, setMarket] = useState<KrakenMarket>("spot");
  return (
    <details className="panel market-history-controls" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Kraken Pro · 现货与永续报价</summary>
      {open && (
        <>
          <div className="panel-head">
            <select aria-label="Kraken 市场" value={market}
              onChange={(event) => setMarket(event.target.value as KrakenMarket)}>
              <option value="spot">Kraken 现货</option>
              <option value="futures">Kraken 永续合约</option>
            </select>
          </div>
          <QuoteTable key={market + refreshVersion} market={market} />
        </>
      )}
    </details>
  );
}
