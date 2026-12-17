"use client";
import {ORDER_PAGE_VERSION} from "../client/order-audit";
import { TradeRefresh } from "./trade-controls";
import { useState, useEffect, type ReactNode } from "react";
import { deskLedger } from "../../lib/desk-ledger";
import {deskProtectionView,deskPhase,deskDisplayError,type DeskReadJob} from "../../lib/desk-management-read-model";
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
  FILLED: "已全部成交",
  EXPIRED_IN_MATCH: "已过期",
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
  const [jobs, setJobs] = useState<DeskReadJob[]>([]),
    [error, setError] = useState(""),
    [serverNow, setServerNow] = useState(0),
    [updated, setUpdated] = useState(0),
    [heartbeatAt,setHeartbeatAt]=useState<number|null>(null),
    [refreshing, setRefreshing] = useState(true),
    [status, setStatus] = useState("ALL"),
    [refresh, setRefresh] = useState(0),
    [query, setQuery] = useState(""),
    [mode, setMode] = useState("ALL"),
    [limit, setLimit] = useState(20);
  const [closing,setClosing]=useState<string|null>(null);
  const [feedback,setFeedback]=useState("");
  async function closePosition(job:DeskReadJob){
    const {config,state}=job, leg=state.leg;
    if(!leg || closing || state.forceClose || state.ticket)return;
    const side=leg.side==="SHORT"?"空":"多";
    if(!window.confirm(`实盘市价平仓：${config.accountId} · ${config.symbol} · ${side} · ${leg.left}。确认平掉该计划的全部余仓并停止此计划继续开仓？`))return;
    setClosing(job.id);
    try{
      const response=await fetch("/api/control/desk",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
        entryPoint:"POSITION_DESK",pageVersion:ORDER_PAGE_VERSION,action:"CLOSE",id:job.id,revision:job.revision,environment:"LIVE",legId:state.lastAt,expectedSize:leg.left,
        confirmation:`LIVE ${config.accountId} ${config.symbol} CLOSE`
      })});
      const result=await response.json();
      if(!response.ok)throw Error(result.error||"平仓请求未获确认，请核对持仓");
      setFeedback(`${config.symbol} ${side}仓已申请平仓，等待成交核对`);
    }catch(e){setFeedback(e instanceof Error?e.message:"请刷新核对平仓状态");}
    finally{setClosing(null);setRefresh(value=>value+1);}
  }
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
          if(!Array.isArray(data.jobs))throw Error("持仓数据格式异常");
          setJobs(data.jobs);
          setHeartbeatAt(data.heartbeatAt??null);
          setUpdated(Date.now());
          setServerNow(data.serverTime ?? Date.now());
          setError("");
        }
      } catch {
        if (alive) setError("交易记录刷新失败，请重试");
      } finally {
        busy = false;
        if (alive) setRefreshing(false);
      }
    }
    void load();
    document.addEventListener("visibilitychange", load);
    const timer = setInterval(load, kind === "positions" ? 5000 : 15000);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", load);
      clearInterval(timer);
    };
  }, [refresh,kind]);
  useEffect(() => {
    if (kind !== "positions" || !updated) return;
    const timer = setInterval(() => setServerNow((now) => now + 1000), 1000);
    return () => clearInterval(timer);
  }, [kind, updated]);
  const ledgers = jobs.map((j) => deskLedger(j, serverNow));
  const jobsById=new Map(jobs.map(j=>[j.id,j]));
  const runnerOnline=heartbeatAt!==null&&heartbeatAt<=serverNow+2000&&serverNow-heartbeatAt<20000;
  const matches = (x: {
    accountId: string;
    symbol: string;
    mode: string;
    planName?: string;
    id?: string;
    exchangeId?: string;
    plan: string;
  }) =>
    (account === "ALL" || account === x.accountId) &&
    (mode === "ALL" || mode === x.mode) &&
    [x.accountId, x.symbol, x.planName, x.plan, x.id, x.exchangeId]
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
    .filter(
      (x) =>
        kind !== "orders" ||
        status === "ALL" ||
        (status === "OPEN"
          ? !x.settled && x.status !== "待核对"
          : status === "FILLED"
            ? x.status === "FILLED" || x.status === "已成交"
            : status === "CHECK"
              ? ["待核对", "REJECTED"].includes(x.status)
              : [
                  "CANCELED",
                  "CANCELLED",
                  "EXPIRED",
                  "EXPIRED_IN_MATCH",
                ].includes(x.status)),
    )
    .sort((a, b) => b.time - a.time);
  const profit = kind === "profit",
    book = kind === "positions",
    rows = book ? positions : orders;
  const columns = book
    ? ["仓位 / 来源", "数量 / 杠杆", "开仓均价", "标记价", "浮动毛盈亏", "后台管理 / 止盈止损", "操作"]
    : [
        "合约 / 来源",
        "记录时间",
        "用途",
        profit ? "成交量" : "成交量 / 委托量",
        profit ? "成交均价 / 成本" : "成交均价 / 委托信息",
        profit ? "已实现毛盈亏" : "状态",
        "订单号",
      ];
  const label = (x: (typeof positions)[number] | (typeof orders)[number]) => (
    <>
      <strong>
        {x.symbol} · {x.side === "LONG" ? "多" : "空"}
      </strong>
      <small>
        {venues[x.venue]} · {x.accountId}
      </small>
      <small>
        {x.mode === "STRATEGY" ? `策略 #${x.strategyId}` : x.mode === "GRID" ? "网格 · " + x.planName : "手动"} ·{" "}
        {x.plan.slice(0, 8)}
      </small>
    </>
  );
  return (
    <section className="panel control-panel trade-ledger">
      <div className="panel-head">
        <div>
          <h2>
            {book ? "统一仓位管理 · 策略 / 人工 / 网格" : profit ? "策略 / 人工 / 网格 · 已实现毛盈亏" : "策略 / 人工 / 网格 · 订单记录"}
          </h2>
          <p>
            {book
              ? "展示后台 DESK 管理的真实成交仓位；策略持仓沿用开仓时冻结的保护规则。"
              : "最近 200 个计划，每个计划最多 100 条历史记录。"}{" "}
            浮动与订单表显示毛盈亏；策略最终净盈亏见结算详情，不与下方报表重复相加。
            {kind === "orders" &&
              "偏差按成交均价对比下单信号价计算，正值表示成交更贵或卖价更低。"}
          </p>
        </div>
        <TradeRefresh
          busy={refreshing}
          scope="后台持仓与执行记录"
          onClick={() => {
            setRefreshing(true);
            setRefresh((v) => v + 1);
          }}
        />
      </div>
      <div className="trade-filters">
        {filter}
        <select
          aria-label="计划来源"
          value={mode}
          onChange={(e) => setMode(e.target.value)}
        >
          <option value="ALL">全部来源</option>
          <option value="MANUAL">手动</option>
          <option value="GRID">网格</option>
          <option value="STRATEGY">策略</option>
        </select>
        {kind === "orders" && (
          <select
            aria-label="手动与网格订单状态"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="ALL">全部状态</option>
            <option value="OPEN">处理中</option>
            <option value="FILLED">已全部成交</option>
            <option value="CLOSED">已撤销或过期</option>
            <option value="CHECK">待核对或已拒绝</option>
          </select>
        )}
        <input
          type="search"
          aria-label="搜索手动与网格记录"
          placeholder={book ? "搜索合约或计划" : "搜索合约、计划或订单号"}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          type="button"
          className="trade-clear"
          disabled={!query && mode === "ALL" && status === "ALL"}
          onClick={() => {
            setQuery("");
            setMode("ALL");
            setStatus("ALL");
            setLimit(20);
          }}
        >
          清除本栏筛选
        </button>
      </div>
      {book && feedback && <p role="status">{feedback}</p>}
      {error ? (
        <p role="alert">{error}</p>
      ) : !updated ? (
        <p>加载中…</p>
      ) : (
        <>
          {jobs.some(
            (job) =>
              (account === "ALL" || job.config.accountId === account) &&
              (mode === "ALL" || job.config.mode === mode) &&
              !Array.isArray(job.state.history),
          ) && <p role="alert">部分计划缺少历史回报，仅显示可用数据。</p>}
          <div className="trade-summary">
            <strong>{rows.length} {book?"个 DESK 持仓":"条记录"}</strong>
            {book&&<span role="status">后台管理器：{runnerOnline?"在线":"心跳待确认"} · 当前账户 {account==="ALL"?"全部":account}</span>}
            <span>
              更新于{" "}
              {new Date(updated).toLocaleTimeString("zh-CN", { hour12: false })}
            </span>
            {kind !== "orders" && rows.some((x) => x.gross == null) && (
              <span>行情或成本缺失，合计仅含可计算记录　</span>
            )}
            {kind !== "orders" &&
              ["USD", "USDT"].map((u) => {
                const values = rows.filter(
                  (x) => unit(x.venue) === u && x.gross != null,
                );
                return values.length ? (
                  <span className="trade-total" key={u}>
                    {u==='USD'?'Kraken':'Binance'} · {profit ? "已实现毛盈亏（未扣费用）" : "浮动盈亏"}　
                    {pnl(values.reduce((sum, x) => sum + (x.gross ?? 0), 0))}{" "}
                    {u}　
                  </span>
                ) : null;
              })}
          </div>
          {profit&&<p className="quick-config-note">按交易所及币种分别统计，毛盈亏未扣手续费与资金费。最终盈利或亏损以各计划已结算净盈亏为准；结算中的记录不视为零费用。</p>}
          <div
            className="data-table"
            role="region"
            aria-label="手动与网格明细"
            tabIndex={0}
          >
            <table>
              <thead>
                <tr>
                  {columns.map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {book
                  ? positions.slice(0, limit).map((x) => (
                      <tr key={x.plan}>
                        <td data-label={columns[0]}>{label(x)}</td>
                        <td data-label={columns[1]}>{x.left}<small>{jobsById.get(x.plan)?.config.leverage}× 杠杆</small></td>
                        <td data-label={columns[2]}>{fmt(x.price)}</td>
                        <td data-label={columns[3]}>{fmt(x.mark)}</td>
                        <td data-label={columns[4]}>
                          {pnl(x.gross)} {unit(x.venue)}
                        </td>
                        <td data-label={columns[5]}><DeskProtectionDetails job={jobsById.get(x.plan)!} now={serverNow} /></td>
                        <td data-label={columns[6]}><button type="button" className="table-action-btn" disabled={closing!==null||!!jobsById.get(x.plan)?.state.ticket||!!jobsById.get(x.plan)?.state.forceClose} onClick={()=>void closePosition(jobsById.get(x.plan)!)}>{closing===x.plan||jobsById.get(x.plan)?.state.forceClose?"平仓处理中":"平仓"}</button></td>
                      </tr>
                    ))
                  : orders.slice(0, limit).map((x) => (
                      <tr key={x.plan + x.id}>
                        <td data-label={columns[0]}>{label(x)}</td>
                        <td data-label={columns[1]}>
                          {x.time ? new Date(x.time).toLocaleString() : "—"}
                        </td>
                        <td data-label={columns[2]}>{x.purpose}</td>
                        <td data-label={columns[3]}>
                          {x.size}
                          {!profit && <> / {x.requested ?? "—"}</>}
                        </td>
                        <td data-label={columns[4]}>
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
                        <td data-label={columns[5]}>
                          {profit ? (
                            <>
                              {pnl(x.gross)} {unit(x.venue)}
                            </>
                          ) : (
                            <span
                              className="trade-state"
                              data-tone={
                                ["REJECTED", "待核对"].includes(x.status)
                                  ? "error"
                                  : ["FILLED", "已成交"].includes(x.status)
                                    ? "ok"
                                    : x.settled
                                      ? "neutral"
                                      : "pending"
                              }
                            >
                              {statuses[x.status] ?? x.status}
                            </span>
                          )}
                        </td>
                        <td data-label={columns[6]}>
                          {x.exchangeId || "—"}
                          <small>{x.id}</small>
                        </td>
                      </tr>
                    ))}
                {!rows.length && (
                  <tr>
                    <td className="empty-table-cell" colSpan={book ? 6 : 7}>
                      暂无匹配记录{book?"；请核对账户和来源筛选。已退出的策略可在下方查看结算。":""}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {(book||profit)&&<DeskSettlements jobs={jobs.filter(j=>j.config.strategy&&matches({accountId:j.config.accountId,symbol:j.config.symbol,mode:"STRATEGY",planName:j.config.name,plan:j.id}))} />}
          {rows.length > limit && (
            <button
              type="button"
              className="trade-more"
              onClick={() => setLimit(limit + 30)}
            >
              加载更多（已显示 {limit} / {rows.length}）
            </button>
          )}
        </>
      )}
    </section>
  );
}


function DeskProtectionDetails({job,now}:{job:DeskReadJob;now:number}){
 const v=deskProtectionView(job,now),p=job.config,timing=job.state.trendExitState;
 return <div>
  <strong>{v.phase} · DESK</strong>
  <small>{p.strategy?`${job.strategyName||`策略 #${p.strategy.id}`} · 冻结 v${p.strategy.configVersion}`:"沿用人工 / 网格保护规则"}</small>
  <small>最近评估 {v.lastEvaluatedAt?new Date(v.lastEvaluatedAt).toLocaleTimeString():"待同步"}{v.lastEvaluatedAt&&now-v.lastEvaluatedAt>=20000?" · 数据已过期":""}</small>
  {p.strategy&&p.venue==="BINANCE_USDM"&&<small>BTC 标记价 · {job.state.btcTrend && now-job.state.btcTrend.at<20000 ? ([["1分钟",job.state.btcTrend.m1],["5分钟",job.state.btcTrend.m5],["15分钟",job.state.btcTrend.m15]] as const).map(([label,n])=>label+" "+(n===null?"预热中":(n>0?"+":"")+n.toFixed(3)+"% "+(n===0?"持平":(n>0)===(job.state.leg?.side==="LONG")?"顺风":"逆风"))).join(" · ") : "等待最新数据"}</small>}
  {v.structurePrice!==undefined&&<small>结构退出价 {fmt(v.structurePrice)} · 硬止损价 {fmt(v.hardStopPrice)}</small>}
  <details><summary>查看保护、费用与退出详情</summary>
   <p>管理编号 {job.id}</p>
   {timing?.costWaitingSince!==undefined&&<p>费用等待：{timing.costWaitReason} · 已等待 {Math.max(0,Math.floor((now-timing.costWaitingSince)/1000))} 秒</p>}
   {timing?.costRecovery&&<p>上次恢复：{timing.costRecovery.reason} · 等待至复评 {((timing.costRecovery.evaluatedAt-timing.costRecovery.waitingSince)/1000).toFixed(1)} 秒</p>}
   {timing?.costCheck&&<p>最近费用就绪至持仓复评 {timing.costCheck.evaluatedAt-timing.costCheck.publishedAt} ms</p>}
   {v.trendSettings?.mode==='TREND_SCALE_OUT'?<><p>满 {v.profitAfterSeconds} 秒后，首档 {v.trendSettings.firstTargetR}R 兑现 {v.trendSettings.firstClosePercent}%；余仓跟随趋势，峰值回吐 {v.trendSettings.givebackPercent}% 保护，最终 {v.trendSettings.finalTargetR}R 退出。满15分钟不强平。</p><p>{v.trend?.phase??'等待后台评估'} · 当前 {fmt(v.trend?.netR)} R · 顺势变化 {fmt(v.trend?.trendBps)} 基点 · 首档已成交 {fmt(v.trend?.firstFilledQuantity??0)} / {fmt(v.trend?.firstTargetQuantity)} · 回撤保护价 {fmt(v.trend?.protectPrice)}</p></>:p.strategy?.exitPolicy?<p>满 {v.profitAfterSeconds} 秒后判断净盈利退出；满15分钟不强平。结构失效或硬止损触发后自动退出。</p>:<p>止盈 {p.take}% ROE · 止损 {p.stop}% ROE · 杠杆 {p.leverage}×</p>}
   <p>已持仓 {v.holdingSeconds===undefined?"—":Math.floor(v.holdingSeconds)} 秒 · 开仓手续费 {fmt(v.entryFees)} {unit(p.venue)} · 资金费 {fmt(v.funding)} {unit(p.venue)}</p>
   {p.strategy?.exitPolicy&&<p>{v.costsKnown?<>扣除费用与退出成本缓冲后的估算净收益 {fmt(v.net??undefined)} {unit(p.venue)}</>:"费用待同步，暂不判断净盈利退出；结构与硬止损继续有效。"}</p>}
   <p>当前退出原因 {v.reason==="STRUCTURE_INVALID"?"结构失效":v.reason==="STRATEGY_EXIT"?"净盈利退出":v.reason??(job.state.forceCloseReason==="ACCOUNT_DRAWDOWN"?"账户回撤保护":"尚未触发")} · 结算 {job.settlementState??"退出后核对"}</p>
   {(job.state.error||job.settlementError)&&<p role="alert">{deskDisplayError(job.state.error||job.settlementError)}</p>}
  </details>
 </div>;
}
function DeskSettlements({jobs}:{jobs:DeskReadJob[]}){
 const ended=jobs.filter(j=>!j.state.leg&&!j.state.ticket&&!j.state.protectionTicket&&j.state.history?.some(h=>h.close&&h.size>0)).slice(0,5);
 if(!ended.length)return null;
 return <section aria-label="策略退出与结算"><h3>最近策略退出与结算</h3>{ended.map(j=>{
  const settlement=j.settlement,exit=j.state.history.find(h=>h.close&&h.size>0);
  return <details key={j.id}><summary>{j.config.symbol} · 策略 #{j.config.strategy!.id} · {deskPhase(j.active,j.state,j.settlementState)} · {exit?.purpose??"自动退出"}</summary>
   <p>管理编号 {j.id} · 冻结版本 v{j.config.strategy!.configVersion}</p>
   {settlement?<p>已实现毛盈亏 {fmt(settlement.grossUsdt)} · 手续费 {fmt(settlement.feesUsdt)} · 资金费 {fmt(settlement.fundingUsdt)} · {j.settlementState==="SYNCED"?"净盈亏":"暂估净盈亏"} {fmt(settlement.netUsdt??undefined)} {unit(j.config.venue)} · {settlement.tradeCount} 笔成交</p>:<p>正在同步交易所成交和费用，暂不显示最终净盈亏。</p>}
   {j.settlementError&&<p role="alert">{deskDisplayError(j.settlementError)}</p>}
  </details>;
 })}</section>;
}
