"use client";
import {useEffect,useState} from "react";
import type {ProfitPeriodRow} from "../../lib/strategy-profit-period";

const money=(value:number|null)=>value===null?"—":value.toLocaleString("zh-CN",{maximumFractionDigits:8});
function localDate(offset:number){
  const date=new Date();date.setDate(date.getDate()+offset);
  return [date.getFullYear(),String(date.getMonth()+1).padStart(2,"0"),String(date.getDate()).padStart(2,"0")].join("-");
}
export function StrategyProfitPeriod({account}:{account:string}){
  const [from,setFrom]=useState(""),[to,setTo]=useState(""),[strategy,setStrategy]=useState("");
  const [report,setReport]=useState<{key:string;rows:ProfitPeriodRow[]}|null>(null),[failure,setFailure]=useState("");
  useEffect(()=>{setFrom(localDate(0));setTo(localDate(0));},[]);
  const start=new Date(from+"T00:00:00"),end=new Date(to+"T00:00:00");end.setDate(end.getDate()+1);
  const valid=start.getTime()>0&&end>start&&end.getTime()-start.getTime()<=366*86400000;
  const key=new URLSearchParams({ledger:"1",profitPeriod:"1",from:String(start.getTime()),to:String(end.getTime()),account,strategy}).toString();
  useEffect(()=>{
    if(!valid)return;
    const controller=new AbortController();let busy=false;
    async function load(){
      if(busy||document.hidden)return;busy=true;
      try{const res=await fetch("/api/control/desk?"+key,{cache:"no-store",signal:controller.signal});
        if(!res.ok)throw Error();const data=await res.json();
        if(!controller.signal.aborted){setReport({key,rows:data.rows});setFailure("");}
      }catch{if(!controller.signal.aborted)setFailure(key);}finally{busy=false;}
    }
    void load();const timer=setInterval(load,30000);document.addEventListener("visibilitychange",load);
    return ()=>{controller.abort();clearInterval(timer);document.removeEventListener("visibilitychange",load);};
  },[key,valid]);
  const rows=report?.key===key?report.rows:undefined,summary=rows?.[0];
  return <section className="panel control-panel trade-ledger">
    <h2>策略已结算净收益</h2>
    <div className="trade-filters">
      <label>开始日期 <input type="date" value={from} onChange={e=>setFrom(e.target.value)}/></label>
      <label>结束日期 <input type="date" value={to} onChange={e=>setTo(e.target.value)}/></label>
      <label>策略编号 <input type="number" min="1" placeholder="全部策略" value={strategy} onChange={e=>setStrategy(e.target.value)}/></label>
    </div>
    <p>币安合约实盘 · {account==="ALL"?"全部账户":account} · 按本地日期统计，分批退出的计划归入最后平仓成交日。</p>
    {!valid?<p>请选择一年以内的有效日期区间。</p>:failure===key?<p role="alert">结算数据刷新失败，后台将自动重试。</p>:!rows?<p>正在读取结算数据…</p>:<>
      <p><strong>{summary&&summary.settledCount===0?"—":money(summary?.totalNet??0)} USDT</strong> · 已结算 {summary?.settledCount??0} 笔 · 待核对 {summary?.pendingCount??0} 笔</p>
      {rows.length>0&&<div className="table-wrap"><table><caption>最近 50 笔平仓计划，合计覆盖所选期间全部已结算计划</caption>
        <thead><tr>{["最后平仓","策略 / 账户","合约","毛盈亏","手续费","资金费","净收益 USDT"].map(label=><th key={label}>{label}</th>)}</tr></thead>
        <tbody>{rows.map(r=><tr key={r.id}><td>{new Date(r.closedAt).toLocaleString()}</td><td>#{r.strategyId} · {r.account}</td><td>{r.symbol}</td><td>{money(r.gross)}</td><td>{money(r.fees)}</td><td>{money(r.funding)}</td><td className={r.net===null?"":r.net>0?"position-gain":r.net<0?"position-loss":""}>{r.net===null?"待核对":money(r.net)}</td></tr>)}</tbody>
      </table></div>}
    </>}
  </section>;
}
