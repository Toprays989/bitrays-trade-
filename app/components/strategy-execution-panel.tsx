"use client";
import { useCallback,useEffect,useState } from "react";
import { readJsonResponse } from "../client/runtime";

type Binding={strategy_id:number;environment:string;account_id:string;enabled:number;config_version:number;revision:number;policy_json:string;last_seen:number|null;last_result_json:string|null};
type Snapshot={strategies:{id:number;name:string;published_version:number}[];accounts:{account_id:string;name:string;max_open_positions:number;max_entry_notional_usdt:number;max_gross_notional_usdt:number}[];bindings:Binding[];exits?:{symbol:string;position_side:string;request_id:string;status:string;requested_quantity:number;filled_quantity:number}[]};
export function StrategyExecutionPanel({setToast}:{setToast:(text:string)=>void}){
 const [data,setData]=useState<Snapshot>({strategies:[],accounts:[],bindings:[]});
 const [strategyId,setStrategyId]=useState(0),[account,setAccount]=useState("");
 const [symbols,setSymbols]=useState("BTCUSDT,ETHUSDT"),[slots,setSlots]=useState("5"),[amount,setAmount]=useState("20"),[cap,setCap]=useState("100"),[hold,setHold]=useState("180");
 const [busy,setBusy]=useState(false);
 const load=useCallback(async()=>{const r=await fetch("/api/control/strategy-execution",{cache:"no-store"});const next=await readJsonResponse<Snapshot&{error?:string}>(r);if(!r.ok)throw Error(next.error??"策略执行状态加载失败");setData(next);},[]);
 useEffect(()=>{const tick=()=>void load().catch(e=>setToast(String(e.message)));tick();const timer=setInterval(tick,5000);return()=>clearInterval(timer);},[load,setToast]);
 const binding=data.bindings.find(b=>b.strategy_id===strategyId);
 function select(id:number){setStrategyId(id);const b=data.bindings.find(x=>x.strategy_id===id);if(!b){setAccount("");return;}setAccount(b.account_id);const p=JSON.parse(b.policy_json);setSymbols(p.allowedSymbols.join(","));setSlots(String(p.maxPositions));setAmount(String(p.orderNotionalUsdt));setCap(String(p.maxGrossNotionalUsdt));setHold(String(p.holdMs/1000));}
 async function change(action:"SAVE"|"START"|"PAUSE"){
  setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action,strategyId,revision:binding?.revision,environment:"PAPER",accountId:account,policy:{maxPositions:Number(slots),orderNotionalUsdt:Number(amount),maxGrossNotionalUsdt:Number(cap),allowedSymbols:symbols.toUpperCase().split(/[,，\s]+/).filter(Boolean),holdMs:Number(hold)*1000}})});const result=await readJsonResponse<{error?:string;message?:string}>(r);if(!r.ok)throw Error(result.error);setToast(result.message??"PAPER 执行绑定已更新");await load();}catch(e){setToast(e instanceof Error?e.message:"执行配置失败");}finally{setBusy(false);}
 }
 let decisions:{symbol:string;outcome:string;reason:string}[]=[];let runtimeError="";
 if(binding?.last_result_json){try{const result=JSON.parse(binding.last_result_json);decisions=result.decisions??[];runtimeError=result.error??"";}catch{runtimeError="运行记录暂不可读";}}
 return <section className="panel" aria-label="统一策略执行"><div className="panel-head"><div><h2>统一策略执行 · PAPER 验证</h2><p>缓存行情 → 策略信号 → 账户与策略预算 → 虚拟执行 → 成交对账 → 后台仓位保护与退出结算</p></div></div>
 <p>支持 Simple Rebound。已有实盘仓位继续由原管理器负责；新链路的 LIVE 自动启动尚未开放。暂停仅停止新增风险，已持仓保护继续执行。</p>
 <div className="paper-grid">
 <label className="field">策略<select value={strategyId} onChange={e=>select(Number(e.target.value))}><option value="0">选择已建立的 Simple Rebound 策略</option>{data.strategies.map(s=><option key={s.id} value={s.id}>{s.name} · 已发布 v{s.published_version}</option>)}</select></label>
 <label className="field">执行账户<select value={account} onChange={e=>setAccount(e.target.value)}><option value="">选择 PAPER 账户</option>{data.accounts.map(a=><option key={a.account_id} value={a.account_id}>{a.account_id} · {a.name}</option>)}</select></label>
 <label className="field">允许交易品种<input value={symbols} onChange={e=>setSymbols(e.target.value)} /></label>
 <label className="field">最大持仓数<input type="number" min="1" max="5" value={slots} onChange={e=>setSlots(e.target.value)} /></label>
 <label className="field">每笔名义金额 USDT<input type="number" value={amount} onChange={e=>setAmount(e.target.value)} /></label>
 <label className="field">策略总敞口上限 USDT<input type="number" value={cap} onChange={e=>setCap(e.target.value)} /></label>
 <label className="field">最长持仓秒数<input type="number" value={hold} onChange={e=>setHold(e.target.value)} /></label>
 </div><div className="panel-actions"><button disabled={busy||!strategyId||!account} onClick={()=>void change("SAVE")}>保存绑定并暂停新增</button><button disabled={busy||!strategyId||!account} onClick={()=>void change("START")}>启动 PAPER 自动下单</button><button disabled={busy||!binding?.enabled} onClick={()=>void change("PAUSE")}>暂停新增风险</button></div>
 {binding&&<p>绑定环境 {binding.environment} · {binding.enabled?"运行中":"已暂停"} · 冻结版本 v{binding.config_version} · {binding.last_seen?`最近评估 ${new Date(binding.last_seen).toLocaleTimeString()}`:"等待后台评估"}</p>}
 {runtimeError&&<p role="alert">{runtimeError}</p>}
 {decisions.map((d,i)=><p key={i}>{d.symbol} · {d.outcome} · {d.reason}</p>)}
 {data.exits?.map(e=><p key={e.request_id}>{e.symbol} {e.position_side} · 实盘退出 {e.status} · 已成交 {e.filled_quantity} / 请求 {e.requested_quantity} · 正在核对原订单，禁止重复发送</p>)}
 </section>;
}
