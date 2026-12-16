"use client";
import {deskPhase,deskDisplayError} from "../../lib/desk-management-read-model";
import { useCallback,useEffect,useState } from "react";
import { readJsonResponse } from "../client/runtime";
import {StrategyContractPicker} from "./strategy-contract-picker";
import type {StrategySizingMode} from "../../lib/strategy-order-sizing";
import {QUICK_TREND_MODEL} from "../../lib/quick-three-minute";
import {liveStrategyConfirmation} from "../../lib/strategy-live-policy";

type Binding={strategy_id:number;environment:string;account_id:string;enabled:number;config_version:number;revision:number;policy_json:string;last_seen:number|null;last_result_json:string|null};
type Snapshot={strategies:{id:number;name:string;published_version:number;model?:string}[];accounts:{account_id:string;name:string;max_open_positions:number;max_entry_notional_usdt:number;max_gross_notional_usdt:number}[];bindings:Binding[];liveAccounts?:{account_id:string;name:string;liveReady:boolean;blockers:string[];maxLeverage:number;maxOrderNotionalUsdt:number}[];jobs?:{active:number;model?:string;strategy_id:number;desk_plan_id:string;symbol:string;state:string;settlement_state:string;settlement_json:string|null;last_error:string|null}[];exits?:{symbol:string;position_side:string;request_id:string;status:string;requested_quantity:number;filled_quantity:number}[]};
export function StrategyExecutionPanel({setToast}:{setToast:(text:string)=>void}){
 const [data,setData]=useState<Snapshot>({strategies:[],accounts:[],bindings:[]});
 const [strategyId,setStrategyId]=useState(0),[account,setAccount]=useState("");
 const [symbols,setSymbols]=useState<string[]>([]),[slots,setSlots]=useState("5"),[amount,setAmount]=useState("20"),[cap,setCap]=useState("100");
 const [totalQuantity,setTotalQuantity]=useState("");
 const [busy,setBusy]=useState(false);
 const [sizingMode,setSizingMode]=useState<StrategySizingMode>("FIXED_NOTIONAL");
 const [environment,setEnvironment]=useState<"PAPER"|"LIVE">("PAPER"),[leverage,setLeverage]=useState("1"),[stop,setStop]=useState("1"),[confirmation,setConfirmation]=useState("");
 const load=useCallback(async()=>{const r=await fetch("/api/control/strategy-execution",{cache:"no-store"});const next=await readJsonResponse<Snapshot&{error?:string}>(r);if(!r.ok)throw Error(next.error??"策略执行状态加载失败");setData(next);},[]);
 useEffect(()=>{const tick=()=>void load().catch(e=>setToast(String(e.message)));tick();const timer=setInterval(tick,5000);return()=>clearInterval(timer);},[load,setToast]);
 const binding=data.bindings.find(b=>b.strategy_id===strategyId);
 function select(id:number){setStrategyId(id);setConfirmation("");const b=data.bindings.find(x=>x.strategy_id===id);if(!b){setAccount("");setEnvironment("PAPER");setSymbols([]);setSizingMode("FIXED_NOTIONAL");setTotalQuantity("");return;}setEnvironment(b.environment as "PAPER"|"LIVE");setAccount(b.account_id);const p=JSON.parse(b.policy_json);setSymbols(p.allowedSymbols);setSizingMode(p.sizingMode??"FIXED_NOTIONAL");setSlots(String(p.maxPositions));setTotalQuantity(p.maxTotalQuantity===undefined?"":String(p.maxTotalQuantity));setAmount(String(b.environment==="LIVE"?p.orderNotionalUsdt/(p.leverage??1):p.orderNotionalUsdt));setCap(String(p.maxGrossNotionalUsdt));setLeverage(String(p.leverage??1));setStop(String(p.stopLossPercent??1));}
 const slotsValid=Number.isInteger(Number(slots))&&Number(slots)>=1&&Number(slots)<=5;
 const quantityValid=totalQuantity.trim()===""||Number.isFinite(Number(totalQuantity))&&Number(totalQuantity)>0;
 async function change(action:"SAVE"|"START"|"PAUSE"){
  if(action!=="PAUSE"&&!slotsValid){setToast("同时持仓合约数上限必须为 1–5 的整数");return;}
  if(action!=="PAUSE"&&!quantityValid){setToast("策略持仓总手数上限必须为正数，支持小数");return;}
  setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action,strategyId,revision:binding?.revision,environment,accountId:account,confirmation,policy:{maxPositions:Number(slots),...(totalQuantity.trim()!==""?{maxTotalQuantity:Number(totalQuantity)}:{}),...(environment==="LIVE"?{orderMarginUsdt:Number(amount)}:{orderNotionalUsdt:Number(amount)}),maxGrossNotionalUsdt:Number(cap),allowedSymbols:symbols,sizingMode,holdMs:900000,model:QUICK_TREND_MODEL,stopLossPercent:Number(stop),...(environment==="LIVE"?{leverage:Number(leverage)}:{})}})});const result=await readJsonResponse<{error?:string;message?:string}>(r);if(!r.ok)throw Error(result.error);setConfirmation("");setToast(result.message??`${environment} 执行绑定已更新`);await load();}catch(e){setToast(e instanceof Error?e.message:"执行配置失败");}finally{setBusy(false);}
 }
 let decisions:{symbol:string;outcome:string;reason:string}[]=[];let runtimeError="";
 if(binding?.last_result_json){try{const result=JSON.parse(binding.last_result_json);decisions=result.decisions??[];runtimeError=result.error??"";}catch{runtimeError="运行记录暂不可读";}}
 const expected=liveStrategyConfirmation(account,strategyId,data.strategies.find(s=>s.id===strategyId)?.published_version??0);
 const published=data.strategies.find(s=>s.id===strategyId);
 const modelReady=published?.model===QUICK_TREND_MODEL&&published.published_version>0;
 const orderNotional=Number(amount)*(environment==="LIVE"?Number(leverage):1);
 const liveAccount=data.liveAccounts?.find(a=>a.account_id===account);
 return <section id="unified-strategy-execution" className="panel" aria-label="统一策略执行"><div className="panel-head"><div><h2>统一策略执行 · {environment}</h2><p>缓存行情 → 策略信号 → 账户与策略预算 → PAPER / LIVE 执行 → 成交对账 → 后台仓位保护与退出结算</p></div></div>
 <p>3分钟趋势快单：人工选择合约，前三根已收盘15分钟K线决定多空。满3分钟后评估净盈利退出，结构失效立即止损；满15分钟不强平，继续由统一仓位管理判断。</p>
 <div className="paper-grid">
 <label className="field">策略<select value={strategyId} onChange={e=>select(Number(e.target.value))}><option value="0">选择已建立的 Simple Rebound 策略</option>{data.strategies.map(s=><option key={s.id} value={s.id}>{s.name} · 已发布 v{s.published_version}</option>)}</select></label>
 <label className="field">策略执行环境<select value={environment} onChange={e=>{setAmount(String(Number(amount)*(e.target.value==="LIVE"?1/Number(leverage):Number(leverage))));setEnvironment(e.target.value as "PAPER"|"LIVE");setAccount("");setConfirmation("");}}><option value="PAPER">PAPER 虚拟盘</option><option value="LIVE">LIVE 实盘</option></select></label>
 <label className="field">执行账户<select value={account} onChange={e=>{setAccount(e.target.value);setConfirmation("");}}><option value="">选择 {environment} 账户</option>{(environment==="LIVE"?data.liveAccounts??[]:data.accounts).map(a=><option key={a.account_id} value={a.account_id}>{a.account_id} · {a.name}</option>)}</select></label>
 <StrategyContractPicker selected={symbols} onChange={setSymbols} maxNotional={sizingMode==="EXCHANGE_MINIMUM"?Math.min(orderNotional,Number(cap)):orderNotional} marginLeverage={environment==="LIVE"?Number(leverage):1} />
 <label className="field">同时持仓合约数上限<input type="number" min="1" max="5" step="1" aria-invalid={!slotsValid} aria-describedby="strategy-slots-help" value={slots} onChange={e=>{setSlots(e.target.value);setConfirmation("");}} /></label>
 <p id="strategy-slots-help" role={slotsValid?undefined:"alert"}>{slotsValid?"同时持仓合约数：1–5 个，仅支持整数。":"同时持仓合约数上限必须为 1–5 的整数，不能小于 1。"}</p>
 <label className="field">策略持仓总手数上限<input type="number" min="0" step="any" placeholder="例如 0.5；留空不额外限制" aria-invalid={!quantityValid} aria-describedby="strategy-total-quantity-help" value={totalQuantity} onChange={e=>{setTotalQuantity(e.target.value);setConfirmation("");}} /></label>
 <p id="strategy-total-quantity-help" role={quantityValid?undefined:"alert"}>{quantityValid?"所有合约的多空持仓按绝对数量相加，包含待开仓数量；例如上限 0.5，新增订单使总量超过 0.5 时整笔拒绝，不自动缩量。":"总手数上限必须为大于 0 的数，允许小数。"}</p>
 <label className="field">下单数量模式<select value={sizingMode} onChange={e=>{setSizingMode(e.target.value as StrategySizingMode);setConfirmation("");}}><option value="FIXED_NOTIONAL">{environment==="LIVE"?"固定保证金":"固定名义金额"}</option><option value="EXCHANGE_MINIMUM">最小合规订单</option></select></label>
 <label className="field">{environment==="LIVE"?(sizingMode==="EXCHANGE_MINIMUM"?"单笔保证金上限 USDT":"每笔保证金 USDT"):(sizingMode==="EXCHANGE_MINIMUM"?"单笔名义金额上限 USDT":"每笔名义金额 USDT")}<input type="number" value={amount} onChange={e=>{setAmount(e.target.value);setConfirmation("");}} /></label>
 <label className="field">策略总名义敞口上限 USDT<input type="number" value={cap} onChange={e=>setCap(e.target.value)} /></label>

 {environment==="LIVE"&&<label className="field">实盘杠杆<input type="number" min="1" value={leverage} onChange={e=>{setLeverage(e.target.value);setConfirmation("");}} /></label>}<label className="field">硬止损价格幅度 %<input type="number" min="0" step="any" value={stop} onChange={e=>setStop(e.target.value)} /></label>
 </div>
 <p>{sizingMode==="EXCHANGE_MINIMUM"?"最小模式按每个合约的最小数量、最小名义金额和步长计算。超过单笔或总名义敞口上限仍不下单；上限不会自动提高。":"固定模式按名义金额预算向下取整；不足交易所最小要求时不下单。"}杠杆只影响保证金；LIVE 按保证金乘杠杆计算名义金额。</p>
 {environment==="LIVE"&&<p>保证金{ sizingMode==="EXCHANGE_MINIMUM"?"上限":""} {amount} USDT × {leverage} 倍 = 名义金额{ sizingMode==="EXCHANGE_MINIMUM"?"上限":""} {Number.isFinite(orderNotional)?orderNotional:"—"} USDT。{sizingMode!=="EXCHANGE_MINIMUM"&&orderNotional>Number(cap)?"单笔名义金额超过策略总名义敞口，请调整后保存。":""}</p>}
 {environment==="LIVE"&&<div><p>启动后会按信号向所选账户发送真实订单。金额输入为保证金，后台按杠杆换算名义金额，止损按价格变化计算。结构失效可随时退出，15分钟不强制平仓。预计净收益需覆盖已知费用和退出成本缓冲；后台保护依赖服务器持续运行。</p>{liveAccount?.blockers.map(x=><p key={x} role="alert">{x}</p>)}{account&&strategyId>0&&<label className="field">实盘确认：请输入 {expected}<input aria-label="实盘启动确认口令" value={confirmation} onChange={e=>setConfirmation(e.target.value)} autoComplete="off" /></label>}</div>}
 {strategyId>0&&!modelReady&&<p role="alert">请先在策略配置中发布“3分钟趋势快单”规则，再保存执行参数。原有绑定和持仓继续沿用原版本。</p>}
 <div className="panel-actions"><button disabled={busy||!slotsValid||!quantityValid||!strategyId||!account||!symbols.length||!modelReady} onClick={()=>void change("SAVE")}>保存绑定并暂停新增</button><button disabled={busy||!slotsValid||!quantityValid||!strategyId||!account||!symbols.length||!modelReady||(environment==="LIVE"&&(!liveAccount?.liveReady||confirmation!==expected))} onClick={()=>void change("START")}>启动 {environment} 自动下单</button><button disabled={busy||!binding?.enabled} onClick={()=>void change("PAUSE")}>暂停新增风险</button></div>
 {binding&&<p>绑定环境 {binding.environment} · {binding.enabled?"运行中":"已暂停"} · 冻结规则 {JSON.parse(binding.policy_json).model===QUICK_TREND_MODEL?'15分钟趋势快单':'旧反弹规则'} · 冻结版本 v{binding.config_version} · {binding.last_seen?`最近评估 ${new Date(binding.last_seen).toLocaleTimeString()}`:"等待后台评估"}</p>}
 {runtimeError&&<p role="alert">{runtimeError}</p>}
 {decisions.map((d,i)=><p key={i}>{d.symbol} · {d.outcome} · {deskDisplayError(d.reason)}</p>)}
 {data.jobs?.filter(j=>j.strategy_id===strategyId).map(j=>{const s=JSON.parse(j.state);const settlement=j.settlement_json?JSON.parse(j.settlement_json):null;return <p key={j.desk_plan_id}>{j.symbol} · DESK {j.desk_plan_id} · {deskPhase(j.active,s,j.settlement_state)}{s.leg?` · 持仓 ${s.leg.left}`:""} · 结算 {j.settlement_state}{settlement?.netUsdt!==null&&settlement?.netUsdt!==undefined?` · ${j.settlement_state==='PENDING'?'当前已观察净盈亏':'净盈亏'} ${settlement.netUsdt} USDT`:j.settlement_state==='UNPRICED'?' · 非 USDT 费用待折算':""}{j.model===QUICK_TREND_MODEL&&s.leg&&!s.strategyCosts?.known?" · 费用待核对，结构和硬保护继续执行":""}{s.error?` · ${deskDisplayError(s.error)}`:""}{j.last_error?` · ${j.last_error}`:""}</p>;})}
 {data.exits?.map(e=><p key={e.request_id}>{e.symbol} {e.position_side} · 实盘退出 {e.status} · 已成交 {e.filled_quantity} / 请求 {e.requested_quantity} · 正在核对原订单，禁止重复发送</p>)}
 </section>;
}
