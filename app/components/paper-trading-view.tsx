"use client";
import {ORDER_PAGE_VERSION} from "../client/order-audit";

import { useCallback, useEffect, useRef, useState } from "react";
import { createClientRequestId } from "../client/runtime";

type PaperAccount = { id: number; accountId: string; name: string; balanceUsdt: number; availableBalanceUsdt: number; status: string };
type PaperOrder = { id: number; paperAccountId: number; symbol: string; direction: "LONG" | "SHORT"; orderType: "MARKET" | "LIMIT"; quantity: number; averagePrice: number | null; status: string; createdAt: string; exitReason?:string; feeUsdt:number; realizedPnlUsdt:number };
type PaperPosition = { gridProtection?: boolean; id: number; paperAccountId: number; symbol: string; direction: "LONG" | "SHORT"; quantity: number; entryPrice: number; realizedPnlUsdt: number; status: string; revision:number;takeProfitPlanJson:string;stopLossPlanJson:string;exitReason?:string };

export function PaperTradingView({ setToast, positionsOnly = false }: { setToast: (message: string) => void; positionsOnly?: boolean }) {
  const [loaded, setLoaded] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [accounts, setAccounts] = useState<PaperAccount[]>([]);
  const [orders, setOrders] = useState<PaperOrder[]>([]);
  const [positions, setPositions] = useState<PaperPosition[]>([]);
  const [accountId, setAccountId] = useState("");
  const [newAccountId, setNewAccountId] = useState("PAPER-04");
  const [newAccountName, setNewAccountName] = useState("04 模型验证虚拟盘");
  const [initialBalance, setInitialBalance] = useState("10000");
  const [symbol, setSymbol] = useState("BTCUSDT");
  const [direction, setDirection] = useState<"LONG" | "SHORT">("LONG");
  const [orderType, setOrderType] = useState<"MARKET" | "LIMIT">("MARKET");
  const [quantity, setQuantity] = useState("0.001");
  const [limitPrice, setLimitPrice] = useState("");
  const [busy, setBusy] = useState(false);
  const [takeProfitPercent,setTakeProfitPercent]=useState("1");
  const [stopLossPercent,setStopLossPercent]=useState("1");
  const [protectionOnline,setProtectionOnline]=useState(false);
  const [editing,setEditing]=useState<PaperPosition|null>(null);
  const [takePrice,setTakePrice]=useState("");
  const [stopPrice,setStopPrice]=useState("");
  const [verifyCancelReplay, setVerifyCancelReplay] = useState(false);
  const requestRef=useRef<{fingerprint:string;id:string}|null>(null);
  function requestBody(body:Record<string,unknown>){
    const fingerprint=JSON.stringify(body);
    if(requestRef.current?.fingerprint!==fingerprint)requestRef.current={fingerprint,id:createClientRequestId()};
    return JSON.stringify({...body,environment:"PAPER",requestId:requestRef.current!.id});
  }

  const load = useCallback(async () => {
    const response = await fetch("/api/control/paper-trading", { cache: "no-store" });
    const payload = await response.json() as { accounts?: PaperAccount[]; orders?: PaperOrder[]; positions?: PaperPosition[]; error?: string;protection?:{online:boolean} };
    if (!response.ok) throw new Error(payload.error || "虚拟盘数据加载失败");
    setLoaded(true);
    setRefreshFailed(false);
    setAccounts(payload.accounts ?? []);
    setOrders(payload.orders ?? []);
    setPositions(payload.positions ?? []);
    setProtectionOnline(payload.protection?.online===true);
    if (payload.accounts?.[0]) setAccountId((current) => current || payload.accounts![0].accountId);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load().catch((error) => { setRefreshFailed(true); setToast(error instanceof Error ? error.message : "虚拟盘数据加载失败"); });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load, setToast]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void load().catch(()=>{ setProtectionOnline(false); setRefreshFailed(true); });
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [load, setToast]);

  async function submit(body: Record<string, unknown>, success: string) {
    setBusy(true);
    try {
      const response = await fetch("/api/control/paper-trading", { method: "POST", headers: { "content-type": "application/json" }, body: requestBody(body) });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || "虚拟盘操作失败");
      requestRef.current=null;
      setToast(success);
      await load();
    } catch (error) { setToast(error instanceof Error ? error.message : "虚拟盘操作失败"); }
    finally { setBusy(false); }
  }

  async function updatePaper(body: Record<string, unknown>, success: string) {
    setBusy(true);
    try {
      const encoded = requestBody(body);
      const patch = async () => {
        const response = await fetch("/api/control/paper-trading", {method:"PATCH", headers:{"content-type":"application/json"}, body:encoded});
        const payload = await response.json() as {error?:string; replayed?:boolean};
        if (!response.ok) throw new Error(payload.error || "虚拟盘操作失败");
        return payload;
      };
      const verify = verifyCancelReplay && body.action === "CANCEL_ORDER";
      const results = await Promise.all(verify ? [patch(), patch()] : [patch()]);
      requestRef.current=null;
      setEditing(null);
      if (verify) setVerifyCancelReplay(false);
      setToast(results.map(result => result.replayed ? "该请求已处理" : success).join(" · "));
      await load();
    } catch (error) { setToast(error instanceof Error ? error.message : "虚拟盘操作失败"); }
    finally { setBusy(false); }
  }

  const visiblePositions = positionsOnly ? positions.filter(position => position.status === "OPEN") : positions;
  const positionsTable = (
    <section className="panel"><div className="panel-head"><div><h3>虚拟持仓</h3><p>{positionsOnly ? "当前查看 PAPER 虚拟持仓。查看实盘策略持仓，请在顶部选择 LIVE。" : "平仓按当前公共标记价格结算。"}</p>{refreshFailed && loaded && <small role="status">刷新失败，当前显示上次读取的记录。</small>}</div></div><div className="table-shell"><table><thead><tr><th>账户</th><th>合约</th><th>方向</th><th>数量</th><th>开仓价</th><th>止盈 / 止损</th><th>已实现盈亏</th><th>状态</th>{!positionsOnly && <th>操作</th>}</tr></thead><tbody>{visiblePositions.length ? visiblePositions.map((position) => <tr key={position.id}><td>{accounts.find((account) => account.id === position.paperAccountId)?.accountId ?? "-"}</td><td>{position.symbol}</td><td>{position.direction === "LONG" ? "做多" : "做空"}</td><td>{position.quantity}</td><td>{position.entryPrice}</td><td>{[position.takeProfitPlanJson, position.stopLossPlanJson].map(raw => JSON.parse(raw).join("、") || "—").join(" / ")}</td><td>{position.realizedPnlUsdt.toFixed(4)}</td><td>{position.status}</td>{!positionsOnly && <td>{position.status === "OPEN" ? <button type="button" className="table-action-btn paper-close-action" disabled={busy} onClick={() => void updatePaper({ action: "CLOSE_POSITION", id: position.id }, "虚拟持仓已按实时标记价平仓")}>立即平仓</button> : "已结束"}</td>}</tr>) : <tr><td colSpan={positionsOnly ? 8 : 9}>{refreshFailed ? "虚拟持仓刷新失败" : loaded ? "暂无虚拟持仓" : "正在读取虚拟持仓…"}</td></tr>}</tbody></table></div></section>
  );
  if (positionsOnly) return <div className="work-page">{positionsTable}</div>;

  return <div className="work-page">
    <section className="panel" role="status">后台虚拟保护：{protectionOnline?"运行中，关闭页面后仍持续执行":"未就绪，请核对后台服务"}。保证金按持仓名义价值预留；虚拟盈亏不包含资金费或真实盘口滑点。保护按首个触发价全平，不模拟实盘分档退出。</section>
    <section className="panel">
      <div className="panel-head"><div><h2>虚拟盘测试</h2><p>使用真实公共行情驱动独立虚拟账本，不读取交易密钥，不发送 Binance 订单。</p></div><span className="status-pill positive">PAPER · 隔离环境</span></div>
      <div className="paper-grid">
        <label className="field"><span>虚拟账户编号</span><input value={newAccountId} onChange={(event) => setNewAccountId(event.target.value.toUpperCase())} /></label>
        <label className="field"><span>账户名称</span><input value={newAccountName} onChange={(event) => setNewAccountName(event.target.value)} /></label>
        <label className="field"><span>初始余额 USDT</span><input type="number" min="1" value={initialBalance} onChange={(event) => setInitialBalance(event.target.value)} /></label>
        <button type="button" className="primary-btn" disabled={busy} onClick={() => void submit({ action: "CREATE_ACCOUNT", accountId: newAccountId, name: newAccountName, initialBalanceUsdt: Number(initialBalance) }, "虚拟账户已创建")}>创建虚拟账户</button>
      </div>
    </section>
    <section className="panel">
      <div className="panel-head"><div><h3>虚拟订单测试</h3><p>市价单会按当前公共标记价格立即虚拟成交；限价单先进入虚拟挂单。</p></div></div>
      <div className="paper-grid">
        <label className="field"><span>虚拟账户</span><select value={accountId} onChange={(event) => setAccountId(event.target.value)}><option value="">请选择</option>{accounts.map((account) => <option key={account.accountId} value={account.accountId}>{account.accountId} · {account.name}</option>)}</select></label>
        <label className="field"><span>合约</span><input value={symbol} onChange={(event) => setSymbol(event.target.value.toUpperCase())} /></label>
        <div className="field"><span>方向 <b className="paper-direction-selected">当前：{direction === "LONG" ? "做多" : "做空"}</b></span><div className="segmented"><button type="button" aria-pressed={direction === "LONG"} className={direction === "LONG" ? "long-side" : ""} onClick={() => setDirection("LONG")}>做多{direction === "LONG" ? " ✓" : ""}</button><button type="button" aria-pressed={direction === "SHORT"} className={direction === "SHORT" ? "short-side" : ""} onClick={() => setDirection("SHORT")}>做空{direction === "SHORT" ? " ✓" : ""}</button></div></div>
        <label className="field"><span>类型</span><select value={orderType} onChange={(event) => setOrderType(event.target.value as "MARKET" | "LIMIT")}><option value="MARKET">市价</option><option value="LIMIT">限价</option></select></label>
        <label className="field"><span>数量</span><input type="number" min="0" step="any" value={quantity} onChange={(event) => setQuantity(event.target.value)} /></label>
        <label className="field"><span>虚拟止盈 %（0 为关闭）</span><input type="number" min="0" max="99" step="any" value={takeProfitPercent} onChange={e=>setTakeProfitPercent(e.target.value)} /></label>
        <label className="field"><span>虚拟止损 %（0 为关闭）</span><input type="number" min="0" max="99" step="any" value={stopLossPercent} onChange={e=>setStopLossPercent(e.target.value)} /></label>
        {orderType === "LIMIT" && <label className="field"><span>限价</span><input type="number" min="0" step="any" value={limitPrice} onChange={(event) => setLimitPrice(event.target.value)} /></label>}
        <button type="button" className="primary-btn" disabled={busy || !accountId || !protectionOnline} onClick={() => void submit({ action: "PLACE_ORDER", pageVersion:ORDER_PAGE_VERSION,accountId, symbol, direction, orderType, quantity: Number(quantity), limitPrice: Number(limitPrice),takeProfitPercent:Number(takeProfitPercent),stopLossPercent:Number(stopLossPercent), sourceBusiness: "PAPER_TRADING" }, "虚拟订单已创建")}>创建虚拟订单</button>
      </div>
    </section>
    {editing&&<section className="panel" aria-label="虚拟持仓保护设置"><h3>{editing.symbol} 虚拟保护设置</h3><label className="field">止盈价（留空关闭）<input type="number" step="any" value={takePrice} onChange={e=>setTakePrice(e.target.value)} /></label><label className="field">止损价（留空关闭）<input type="number" step="any" value={stopPrice} onChange={e=>setStopPrice(e.target.value)} /></label><button disabled={busy} onClick={()=>void updatePaper({action:"UPDATE_PROTECTION",id:editing.id,revision:editing.revision,takeProfitPlan:takePrice?[Number(takePrice)]:[],stopLossPlan:stopPrice?[Number(stopPrice)]:[]},"虚拟保护已更新")}>保存虚拟保护</button><button onClick={()=>setEditing(null)}>取消</button></section>}
    <section className="panel"><h3>保护与结算明细</h3>{positions.filter(p=>accounts.find(a=>a.accountId===accountId)?.id===p.paperAccountId).map(p=><div key={p.id}>#{p.id} {p.symbol} · {p.status} · 止盈 {p.takeProfitPlanJson} · 止损 {p.stopLossPlanJson} · 退出 {p.exitReason??"—"} {p.status==="OPEN"&&!p.gridProtection&&<button onClick={()=>{setEditing(p);setTakePrice(String(JSON.parse(p.takeProfitPlanJson)[0]??""));setStopPrice(String(JSON.parse(p.stopLossPlanJson)[0]??""));}}>编辑虚拟保护 #{p.id}</button>}</div>)}{orders.filter(o=>accounts.find(a=>a.accountId===accountId)?.id===o.paperAccountId).map(o=><div key={o.id}>订单 #{o.id} · {o.symbol} · {o.exitReason??"开仓 / 加减仓"} · {o.status} · 毛盈亏 {o.realizedPnlUsdt.toFixed(6)} · 手续费 {o.feeUsdt.toFixed(6)} USDT</div>)}</section>
    <section className="panel"><div className="stats-grid">{accounts.map((account) => <article key={account.accountId}><span>{account.accountId}</span><strong>{account.balanceUsdt.toFixed(2)}</strong><small>USDT · 可用 {account.availableBalanceUsdt.toFixed(2)}</small></article>)}</div></section>
    {positionsTable}
    <section className="panel"><div className="panel-head"><div><h3>最近虚拟订单</h3><p>可用于验证模型来源、成交和订单生命周期。</p></div><label><input type="checkbox" checked={verifyCancelReplay} disabled={busy} onChange={event=>setVerifyCancelReplay(event.target.checked)} />下次撤单并发发送两次（PAPER 验证）</label></div><div className="table-shell"><table><thead><tr><th>合约</th><th>方向</th><th>类型</th><th>数量</th><th>成交价</th><th>状态</th><th>操作</th></tr></thead><tbody>{orders.map((order) => <tr key={order.id}><td>{order.symbol}</td><td>{order.direction === "LONG" ? "做多" : "做空"}</td><td>{order.orderType}</td><td>{order.quantity}</td><td>{order.averagePrice ?? "等待成交"}</td><td>{order.status}</td><td>{order.status === "NEW" ? <button type="button" className="table-action-btn" disabled={busy} onClick={() => void updatePaper({ action: "CANCEL_ORDER", id: order.id }, "虚拟限价单已撤销")}>撤单</button> : "-"}</td></tr>)}</tbody></table></div></section>
  </div>;
}
