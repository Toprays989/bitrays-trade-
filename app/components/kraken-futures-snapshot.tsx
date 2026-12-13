"use client";

import { useState } from "react";
import { KrakenOrderControls } from "./kraken-order-controls";
import type { FlexWallet, FuturesSnapshot } from "../../lib/kraken-futures";

export function KrakenWallet() {
  const [wallet, setWallet] = useState<FlexWallet | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function query() {
    setBusy(true);
    setError("");
    setWallet(null);
    try {
      const response = await fetch("/api/control/kraken-futures?view=wallet", {
        cache: "no-store", signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        setError(response.status === 502 ? "Kraken Flex 查询失败，余额未知" : "请核对账户绑定与管理员权限");
        return;
      }
      setWallet(await response.json());
    } catch {
      setError("连接失败，余额未知");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel control-panel">
      <div className="panel-head">
        <div><h2>Kraken 合约 · Flex</h2><p>绑定账户 · 保证金与估值以 USD 计 · 只读</p></div>
        <button className="primary-btn" type="button" onClick={query} disabled={busy}>
          {busy ? "查询中…" : "查询账户余额"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {wallet && <div className="data-table">
        <p>Cash 钱包 USDT {wallet.cashUsdt ?? "未返回"} · Flex USDT 数量 {wallet.usdt ?? "未返回"} · Flex USD 数量 {wallet.usd ?? "未返回"}</p>
        <p>接收时间 {new Date(wallet.receivedAt).toLocaleString()}</p>
        <table>
          <thead><tr><th>余额估值</th><th>组合权益</th><th>保证金权益</th><th>可用保证金</th><th>初始保证金（含挂单）</th><th>合约浮盈亏</th></tr></thead>
          <tbody><tr>
            <td>{wallet.balance}</td><td>{wallet.portfolio}</td><td>{wallet.marginEquity}</td>
            <td>{wallet.available}</td><td>{wallet.initialMargin}</td><td>{wallet.futuresPnl}</td>
          </tr></tbody>
        </table>
      </div>}
    </section>
  );
}

export function KrakenFuturesSnapshot() {
  const [snapshot, setSnapshot] = useState<FuturesSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function refresh() {
    setBusy(true);
    setSnapshot(null);
    setError("");
    try {
      const response = await fetch("/api/control/kraken-futures", {
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 403 || response.status === 503) {
        setError("请核对 Kraken 账户配置和管理员登录权限");
        return;
      }
      if (!response.ok) throw new Error();
      const data: FuturesSnapshot = await response.json();
      if (!Array.isArray(data.positions) || !Array.isArray(data.orders)) throw new Error();
      setSnapshot(data);
    } catch {
      setError("Kraken 查询失败，持仓及挂单状态未知");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel control-panel">
      <div className="panel-head">
        <div>
          <h2>Kraken 合约 · 只读快照</h2>
          <p>绑定账户 · 数量按各合约原始单位显示</p>
        </div>
        <button type="button" className="primary-btn" disabled={busy} onClick={refresh}>
          {busy ? "查询中…" : "查询持仓与挂单"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {snapshot && ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname) && <KrakenOrderControls />}
      {snapshot && (
        <div className="data-table">
          <p>Cash 钱包 USDT {wallet.cashUsdt ?? "未返回"} · Flex USDT 数量 {wallet.usdt ?? "未返回"} · Flex USD 数量 {wallet.usd ?? "未返回"}</p>
        <p>接收时间 {new Date(snapshot.receivedAt).toLocaleString()} · 持仓 {snapshot.positions.length} · 挂单 {snapshot.orders.length}</p>
          {snapshot.positions.length > 0 && (
            <table>
              <thead><tr><th>持仓合约</th><th>方向</th><th>数量</th><th>开仓均价</th></tr></thead>
              <tbody>{snapshot.positions.map((position) => (
                <tr key={position.symbol + position.side}>
                  <td>{position.symbol}</td><td>{position.side === "long" ? "多" : "空"}</td>
                  <td>{position.size}</td><td>{position.price}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
          {snapshot.orders.length > 0 && (
            <table>
              <thead><tr><th>挂单合约</th><th>方向</th><th>类型</th><th>已成交</th><th>剩余</th><th>只减仓</th></tr></thead>
              <tbody>{snapshot.orders.map((order, index) => (
                <tr key={index}>
                  <td>{order.symbol}</td><td>{order.side === "buy" ? "买" : "卖"}</td>
                  <td>{order.orderType}</td><td>{order.filledSize}</td>
                  <td>{order.unfilledSize}</td><td>{order.reduceOnly ? "是" : "否"}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
