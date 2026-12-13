"use client";

import { useRef, useState } from "react";
import type { Intent } from "../../lib/kraken-execution";

const actions = { open: "开仓", add: "补仓", reduce: "减仓", close: "平仓", stop: "止损", target: "止盈" };
type Order = { symbol: string; client_id: string; status: string; filled: number };
type Operation = "list" | "submit" | "cancel" | "status";

export function KrakenOrderControls() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [action, setAction] = useState<Intent["action"]>("open");
  const lock = useRef(false);
  const trigger = action === "stop" || action === "target";

  async function execute(operation: Operation, id?: string, intent?: Intent) {
    if (lock.current) return;
    if (operation === "cancel" && !window.confirm("确认撤销 Kraken 实盘委托 " + id + "？")) return;
    if (intent && !window.confirm([
      "确认发送 Kraken 实盘委托？", intent.symbol, actions[intent.action],
      intent.direction === "long" ? "多仓" : "空仓", "数量 " + intent.quantity,
      intent.price ? (trigger ? "标记触发价 " : "限价 ") + intent.price : "市价",
    ].join(" · "))) return;
    lock.current = true;
    setBusy(true);
    const call = async (name: Operation) => {
      const response = await fetch("/api/control/kraken-orders", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(name === "list" ? { operation: name } : {
          operation: name, id, intent, confirm: "KRAKEN " + name + " " + id,
        }),
        signal: AbortSignal.timeout(30000),
      });
      const data = await response.json() as { orders: Order[]; status?: string; error?: string };
      if (!response.ok) throw new Error(data.error || "操作失败，请先核对");
      return data;
    };
    try {
      const result = await call(operation);
      const list = operation === "list" ? result : await call("list");
      setEnabled(true);
      setOrders(list.orders);
      setMessage(result.status ? "当前状态 " + result.status + "，请核对成交及持仓" : "");
    } catch (failure) {
      setEnabled(false);
      setMessage((failure as Error).message + "。请刷新核对，避免重复委托。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <details className="panel control-panel">
      <summary>Kraken 永续 · 实盘委托与保护单</summary>
      <button type="button" disabled={busy} onClick={() => void execute("list")}>读取本机实盘委托</button>
      {message && <p role="status">{message}</p>}
      {enabled && (
        <form onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const id = crypto.randomUUID();
          void execute("submit", id, {
            id, action, symbol: data.get("symbol") as Intent["symbol"],
            direction: data.get("direction") as Intent["direction"],
            quantity: Number(data.get("quantity")), price: data.get("price") ? Number(data.get("price")) : undefined,
          });
        }}>
          <div className="add-account-grid">
            <label>合约<select name="symbol"><option>PF_XBTUSD</option><option>PF_ETHUSD</option></select></label>
            <label>持仓方向<select name="direction"><option value="long">多仓</option><option value="short">空仓</option></select></label>
            <label>操作<select value={action} onChange={(event) => setAction(event.target.value as Intent["action"])}>
              {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <label>合约数量<input type="number" name="quantity" step="any" min="0" required /></label>
            <label>{trigger ? "标记触发价" : "限价（留空为市价）"}<input key={action} name="price" type="number" step="any" min="0" required={trigger} /></label>
          </div>
          <p>止盈、止损分别提交，只减仓。平仓后请核对剩余保护单。</p>
          <button type="submit" disabled={busy}>复核实盘{actions[action]}</button>
        </form>
      )}
      {orders.map((order) => (
        <p key={order.client_id}>{order.symbol} · {order.client_id} · {order.status} · 已成交 {order.filled}
          <button disabled={busy} type="button" onClick={() => void execute("status", order.client_id)}>核对</button>
          {["OPEN", "PARTIAL", "UNKNOWN"].includes(order.status) &&
            <button disabled={busy} type="button" onClick={() => void execute("cancel", order.client_id)}>撤单</button>}
        </p>
      ))}
    </details>
  );
}
