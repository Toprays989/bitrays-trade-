"use client";
import { useCallback,useEffect,useState } from "react";
import { readJsonResponse } from "../client/runtime";
import {liveStrategyConfirmation} from "../../lib/strategy-live-policy";

type Binding={strategy_id:number;environment:string;account_id:string;enabled:number;config_version:number;revision:number;policy_json:string;last_seen:number|null;last_result_json:string|null};
type Snapshot={strategies:{id:number;name:string;published_version:number}[];accounts:{account_id:string;name:string;max_open_positions:number;max_entry_notional_usdt:number;max_gross_notional_usdt:number}[];bindings:Binding[];liveAccounts?:{account_id:string;name:string;liveReady:boolean;blockers:string[];maxLeverage:number;maxOrderNotionalUsdt:number}[];jobs?:{strategy_id:number;desk_plan_id:string;symbol:string;state:string;settlement_state:string;settlement_json:string|null;last_error:string|null}[];exits?:{symbol:string;position_side:string;request_id:string;status:string;requested_quantity:number;filled_quantity:number}[]};
export function StrategyExecutionPanel({setToast}:{setToast:(text:string)=>void}){
 const [data,setData]=useState<Snapshot>({strategies:[],accounts:[],bindings:[]});
 const [strategyId,setStrategyId]=useState(0),[account,setAccount]=useState("");
 const [symbols,setSymbols]=useState("BTCUSDT,ETHUSDT"),[slots,setSlots]=useState("5"),[amount,setAmount]=useState("20"),[cap,setCap]=useState("100"),[hold,setHold]=useState("180");
 const [busy,setBusy]=useState(false);
 const [environment,setEnvironment]=useState<"PAPER"|"LIVE">("PAPER"),[leverage,setLeverage]=useState("1"),[stop,setStop]=useState("1"),[take,setTake]=useState("2"),[confirmation,setConfirmation]=useState("");
 const load=useCallback(async()=>{const r=await fetch("/api/control/strategy-execution",{cache:"no-store"});const next=await readJsonResponse<Snapshot&{error?:string}>(r);if(!r.ok)throw Error(next.error??"策略执行状态加载失败");setData(next);},[]);
 useEffect(()=>{const tick=()=>void load().catch(e=>setToast(String(e.message)));tick();const timer=setInterval(tick,5000);return()=>clearInterval(timer);},[load,setToast]);
 const binding=data.bindings.find(b=>b.strategy_id===strategyId);
 function select(id:number){setStrategyId(id);setConfirmation("");const b=data.bindings.find(x=>x.strategy_id===id);if(!b){setAccount("");return;}setEnvironment(b.environment as "PAPER"|"LIVE");setAccount(b.account_id);const p=JSON.parse(b.policy_json);setSymbols(p.allowedSymbols.join(","));setSlots(String(p.maxPositions));setAmount(String(p.orderNotionalUsdt));setCap(String(p.maxGrossNotionalUsdt));setHold(String(p.holdMs/1000));setLeverage(String(p.leverage??1));setStop(String(p.stopLossPercent??1));setTake(String(p.takeProfitPercent??2));}
 async function change(action:"SAVE"|"START"|"PAUSE"){
  setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action,strategyId,revision:binding?.revision,environment,accountId:account,confirmation,policy:{maxPositions:Number(slots),orderNotionalUsdt:Number(amount),maxGrossNotionalUsdt:Number(cap),allowedSymbols:symbols.toUpperCase().split(/[,，\s]+/).filter(Boolean),holdMs:Number(hold)*1000,stopLossPercent:Number(stop),takeProfitPercent:Number(take),...(environment==="LIVE"?{leverage:Number(leverage)}:{})}})});const result=await readJsonResponse<{error?:string;message?:string}>(r);if(!r.ok)throw Error(result.error);setConfirmation("");setToast(result.message??`${environment} 执行绑定已更新`);await load();}catch(e){setToast(e instanceof Error?e.message:"执行配置失败");}finally{setBusy(false);}
 }
 let decisions:{symbol:string;outcome:string;reason:string}[]=[];let runtimeError="";
 if(binding?.last_result_json){try{const result=JSON.parse(binding.last_result_json);decisions=result.decisions??[];runtimeError=result.error??"";}catch{runtimeError="运行记录暂不可读";}}
 const expected=liveStrategyConfirmation(account,strategyId,data.strategies.find(s=>s.id===strategyId)?.published_version??0);
 const liveAccount=data.liveAccounts?.find(a=>a.account_id===account);
 return <section className="panel" aria-label="统一策略执行"><div className="panel-head"><div><h2>统一策略执行 · {environment}</h2><p>缓存行情 → 策略信号 → 账户与策略预算 → PAPER / LIVE 执行 → 成交对账 → 后台仓位保护与退出结算</p></div></div>
 <p>支持 Simple Rebound。LIVE 使用 Binance USDT 合约子账户，由统一仓位管理后台执行和保护。暂停停止新增风险，在途订单继续对账，已有持仓继续保护。</p>
 <div className="paper-grid">
 <label className="field">策略<select value={strategyId} onChange={e=>select(Number(e.target.value))}><option value="0">选择已建立的 Simple Rebound 策略</option>{data.strategies.map(s=><option key={s.id} value={s.id}>{s.name} · 已发布 v{s.published_version}</option>)}</select></label>
 <label className="field">策略执行环境<select value={environment} onChange={e=>{setEnvironment(e.target.value as "PAPER"|"LIVE");setAccount("");setConfirmation("");}}><option value="PAPER">PAPER 虚拟盘</option><option value="LIVE">LIVE 实盘</option></select></label>
 <label className="field">执行账户<select value={account} onChange={e=>{setAccount(e.target.value);setConfirmation("");}}><option value="">选择 {environment} 账户</option>{(environment==="LIVE"?data.liveAccounts??[]:data.accounts).map(a=><option key={a.account_id} value={a.account_id}>{a.account_id} · {a.name}</option>)}</select></label>
 <label className="field">允许交易品种<input value={symbols} onChange={e=>setSymbols(e.target.value)} /></label>
 <label className="field">最大持仓数<input type="number" min="1" max="5" value={slots} onChange={e=>setSlots(e.target.value)} /></label>
 <label className="field">每笔名义金额 USDT<input type="number" value={amount} onChange={e=>setAmount(e.target.value)} /></label>
 <label className="field">策略总敞口上限 USDT<input type="number" value={cap} onChange={e=>setCap(e.target.value)} /></label>
 <label className="field">最长持仓秒数<input type="number" value={hold} onChange={e=>setHold(e.target.value)} /></label>
 {environment==="LIVE"&&<label className="field">实盘杠杆<input type="number" min="1" value={leverage} onChange={e=>setLeverage(e.target.value)} /></label>}<label className="field">价格止损 %<input type="number" min="0" step="any" value={stop} onChange={e=>setStop(e.target.value)} /></label><label className="field">价格止盈 %<input type="number" min="0" step="any" value={take} onChange={e=>setTake(e.target.value)} /></label>
 </div>
 {environment==="LIVE"&&<div><p>启动后会按信号向所选账户发送真实订单。金额为名义金额，止盈止损按价格变化计算。Simple Rebound 会在价格转为不利或到期时提前退出；后台保护依赖服务器持续运行。</p>{liveAccount?.blockers.map(x=><p key={x} role="alert">{x}</p>)}{account&&strategyId>0&&<label className="field">实盘确认：请输入 {expected}<input aria-label="实盘启动确认口令" value={confirmation} onChange={e=>setConfirmation(e.target.value)} autoComplete="off" /></label>}</div>}
 <div className="panel-actions"><button disabled={busy||!strategyId||!account} onClick={()=>void change("SAVE")}>保存绑定并暂停新增</button><button disabled={busy||!strategyId||!account||(environment==="LIVE"&&(!liveAccount?.liveReady||confirmation!==expected))} onClick={()=>void change("START")}>启动 {environment} 自动下单</button><button disabled={busy||!binding?.enabled} onClick={()=>void change("PAUSE")}>暂停新增风险</button></div>
 {binding&&<p>绑定环境 {binding.environment} · {binding.enabled?"运行中":"已暂停"} · 冻结版本 v{binding.config_version} · {binding.last_seen?`最近评估 ${new Date(binding.last_seen).toLocaleTimeString()}`:"等待后台评估"}</p>}
 {runtimeError&&<p role="alert">{runtimeError}</p>}
 {decisions.map((d,i)=><p key={i}>{d.symbol} · {d.outcome} · {d.reason}</p>)}
 {data.jobs?.filter(j=>j.strategy_id===strategyId).map(j=>{const s=JSON.parse(j.state);const settlement=j.settlement_json?JSON.parse(j.settlement_json):null;return <p key={j.desk_plan_id}>{j.symbol} · DESK {j.desk_plan_id} · {s.leg?`持仓 ${s.leg.left}`:s.ticket?"订单对账中":s.done?"已结束":"等待执行"} · 结算 {j.settlement_state}{settlement?.netUsdt!==null&&settlement?.netUsdt!==undefined?` · ${j.settlement_state==='PENDING'?'当前已观察净盈亏':'净盈亏'} ${settlement.netUsdt} USDT`:j.settlement_state==='UNPRICED'?' · 非 USDT 费用待折算':""}{s.error?` · ${s.error}`:""}{j.last_error?` · ${j.last_error}`:""}</p>;})}
 {data.exits?.map(e=><p key={e.request_id}>{e.symbol} {e.position_side} · 实盘退出 {e.status} · 已成交 {e.filled_quantity} / 请求 {e.requested_quantity} · 正在核对原订单，禁止重复发送</p>)}
 </section>;
}
