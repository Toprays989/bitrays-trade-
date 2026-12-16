"use client";
import {deskPhase,deskDisplayError} from "../../lib/desk-management-read-model";
import {defaultTrendExitSettings,parseTrendExitSettings,type TrendExitSettings} from "../../lib/trend-scale-exit";
import "./strategy-execution-panel.css";
import { useCallback,useEffect,useState } from "react";
import { readJsonResponse } from "../client/runtime";
import {StrategyContractPicker} from "./strategy-contract-picker";
import type {StrategySizingMode} from "../../lib/strategy-order-sizing";
import {QUICK_TREND_MODEL} from "../../lib/quick-three-minute";
import {liveStrategyConfirmation} from "../../lib/strategy-live-policy";

type Binding={strategy_id:number;environment:string;account_id:string;enabled:number;config_version:number;revision:number;policy_json:string;last_seen:number|null;last_result_json:string|null};
type Snapshot={strategies:{id:number;name:string;published_version:number;model?:string}[];accounts:{account_id:string;name:string;max_open_positions:number;max_entry_notional_usdt:number;max_gross_notional_usdt:number}[];bindings:Binding[];liveAccounts?:{account_id:string;name:string;liveReady:boolean;blockers:string[];maxLeverage:number;maxOrderNotionalUsdt:number}[];jobs?:{active:number;model?:string;strategy_id:number;desk_plan_id:string;symbol:string;state:string;settlement_state:string;settlement_json:string|null;last_error:string|null}[];exits?:{symbol:string;position_side:string;request_id:string;status:string;requested_quantity:number;filled_quantity:number}[]};
export function StrategyExecutionPanel({setToast,onRule}:{setToast:(text:string)=>void;onRule:(id:number)=>void}){
 const [data,setData]=useState<Snapshot>({strategies:[],accounts:[],bindings:[]});
 const [strategyId,setStrategyId]=useState(0),[account,setAccount]=useState("");
 const [symbols,setSymbols]=useState<string[]>([]),[slots,setSlots]=useState("5"),[amount,setAmount]=useState("20"),[cap,setCap]=useState("100");
 const [totalQuantity,setTotalQuantity]=useState("");
 const [dialogAction,setDialogAction]=useState<"SAVE"|"START"|null>(null),[dirty,setDirty]=useState(false),[name,setName]=useState("");
 const [exit,setExit]=useState<TrendExitSettings>(defaultTrendExitSettings);
 const [busy,setBusy]=useState(false);
 const [symbolsOnly,setSymbolsOnly]=useState(false);
 const [sizingMode,setSizingMode]=useState<StrategySizingMode>("FIXED_NOTIONAL");
 const [environment,setEnvironment]=useState<"PAPER"|"LIVE">("PAPER"),[leverage,setLeverage]=useState("1"),[stop,setStop]=useState("1"),[confirmation,setConfirmation]=useState("");
 const load=useCallback(async()=>{const r=await fetch("/api/control/strategy-execution",{cache:"no-store"});const next=await readJsonResponse<Snapshot&{error?:string}>(r);if(!r.ok)throw Error(next.error??"策略执行状态加载失败");setData(next);},[]);
 useEffect(()=>{const tick=()=>void load().catch(e=>setToast(String(e.message)));tick();const timer=setInterval(tick,5000);return()=>clearInterval(timer);},[load,setToast]);
 const binding=data.bindings.find(b=>b.strategy_id===strategyId);
 function select(id:number,action:"SAVE"|"START"){
  setSymbolsOnly(false);setStrategyId(id);setDialogAction(action);setDirty(false);setConfirmation("");setName(data.strategies.find(s=>s.id===id)?.name??"");
  const b=data.bindings.find(x=>x.strategy_id===id);
  if(!b){setAccount("");setEnvironment("PAPER");setSymbols([]);setSizingMode("EXCHANGE_MINIMUM");setTotalQuantity("");setSlots("2");setAmount("20");setCap("100");setLeverage("5");setStop("1");setExit(defaultTrendExitSettings());return;}
  const p=JSON.parse(b.policy_json);setEnvironment(b.environment as "PAPER"|"LIVE");setAccount(b.account_id);setSymbols(p.allowedSymbols);setSizingMode(p.sizingMode??"FIXED_NOTIONAL");setSlots(String(p.maxPositions));setTotalQuantity(p.maxTotalQuantity===undefined?"":String(p.maxTotalQuantity));setAmount(String(b.environment==="LIVE"?p.orderNotionalUsdt/(p.leverage??1):p.orderNotionalUsdt));setCap(String(p.maxGrossNotionalUsdt));setLeverage(String(p.leverage??1));setStop(String(p.stopLossPercent??1));setExit(p.exitSettings??defaultTrendExitSettings());
 }
 async function pause(id:number){const b=data.bindings.find(x=>x.strategy_id===id);if(!b)return;setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action:"PAUSE",strategyId:id,revision:b.revision})});const v=await readJsonResponse<{error?:string}>(r);if(!r.ok)throw Error(v.error);setToast("已暂停新增订单，已有持仓继续由后台保护");await load();}catch(e){setToast(e instanceof Error?e.message:"暂停失败");}finally{setBusy(false);}}
 async function saveSymbols(){if(!binding)return;setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action:"SYMBOLS",strategyId,revision:binding.revision,allowedSymbols:symbols,confirmation})});const v=await readJsonResponse<{error?:string;message?:string}>(r);if(!r.ok)throw Error(v.error);setToast(v.message??"合约已更新");setDialogAction(null);await load();}catch(e){setToast(e instanceof Error?e.message:"更新失败");}finally{setBusy(false);}}
 const slotsValid=Number.isInteger(Number(slots))&&Number(slots)>=1&&Number(slots)<=5;
 const quantityValid=totalQuantity.trim()===""||Number.isFinite(Number(totalQuantity))&&Number(totalQuantity)>0;
 async function change(action:"SAVE"|"START"|"PAUSE"){
  if(action!=="PAUSE"&&!slotsValid){setToast("同时持仓合约数上限必须为 1–5 的整数");return;}
  if(action!=="PAUSE"&&!quantityValid){setToast("策略持仓总手数上限必须为正数，支持小数");return;}
  setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action,strategyId,revision:binding?.revision,environment,accountId:account,confirmation,strategyName:name,policy:action==="START"&&dialogAction==="START"&&!dirty&&binding?JSON.parse(binding.policy_json):{exitSettings:exit,maxPositions:Number(slots),...(totalQuantity.trim()!==""?{maxTotalQuantity:Number(totalQuantity)}:{}),...(environment==="LIVE"?{orderMarginUsdt:Number(amount)}:{orderNotionalUsdt:Number(amount)}),maxGrossNotionalUsdt:Number(cap),allowedSymbols:symbols,sizingMode,holdMs:900000,model:QUICK_TREND_MODEL,stopLossPercent:Number(stop),...(environment==="LIVE"?{leverage:Number(leverage)}:{})}})});const result=await readJsonResponse<{error?:string;message?:string}>(r);if(!r.ok)throw Error(result.error);setConfirmation("");setToast(result.message??`${environment} 执行绑定已更新`);setDialogAction(null);await load();}catch(e){setToast(e instanceof Error?e.message:"执行配置失败");}finally{setBusy(false);}
 }
 let decisions:{symbol:string;outcome:string;reason:string}[]=[];let runtimeError="";
 if(binding?.last_result_json){try{const result=JSON.parse(binding.last_result_json);decisions=result.decisions??[];runtimeError=result.error??"";}catch{runtimeError="运行记录暂不可读";}}
 const expected=liveStrategyConfirmation(account,strategyId,data.strategies.find(s=>s.id===strategyId)?.published_version??0);
 const published=data.strategies.find(s=>s.id===strategyId);
 const modelReady=published?.model===QUICK_TREND_MODEL&&published.published_version>0;
 const orderNotional=Number(amount)*(environment==="LIVE"?Number(leverage):1);
 const liveAccount=data.liveAccounts?.find(a=>a.account_id===account);
 let exitError="";try{parseTrendExitSettings(exit);}catch(e){exitError=e instanceof Error?e.message:"退出参数无效";}
 return <section id="unified-strategy-execution" className="panel quick-strategy-panel" aria-label="三分钟策略卡片">
 <div className="panel-head"><div><h2>三分钟趋势快单</h2><p>人工选合约，缓存15分钟K线判断入场；由后台统一管理持仓与退出，关闭页面仍持续运行。</p></div></div>
 <div className="quick-execution-cards">{data.strategies.filter(s=>s.model===QUICK_TREND_MODEL||!s.published_version).map(strategy=>{
  const b=data.bindings.find(x=>x.strategy_id===strategy.id),p=b?JSON.parse(b.policy_json):null;
  const result=b?.last_result_json?JSON.parse(b.last_result_json):null;
  const held=data.jobs?.filter(j=>j.strategy_id===strategy.id&&JSON.parse(j.state).leg)??[];
  return <article className="quick-execution-card" key={strategy.id} aria-label={`策略卡片 ${strategy.name}`}>
   <div className="panel-head"><h3>{strategy.name} <small>#{strategy.id}</small></h3><strong className={b?.enabled?"position-gain":""}>{b?.enabled?"运行中":"已暂停"}</strong></div>
   <p>{b?.environment??"待配置环境"} · {b?.account_id??"待选择账户"} · 规则 v{strategy.published_version}</p>
   <div className="quick-card-symbols">{p?.allowedSymbols?.join(" · ")||"尚未选择合约"}</div>
   {p&&<p>{p.sizingMode==="EXCHANGE_MINIMUM"?"最小合规订单":"固定金额"} · 总名义敞口 {p.maxGrossNotionalUsdt} USDT · 总手数 {p.maxTotalQuantity??"未额外限制"} · 最多 {p.maxPositions} 个合约</p>}
   <p>新仓退出：{p?.exitSettings?.mode==="FULL_NET"?"费用后净盈利全平":"趋势跟踪 · 分批退出"} · 当前策略持仓 {held.length}</p>
   <small>最近评估 {b?.last_seen?new Date(b.last_seen).toLocaleTimeString():"等待配置并启动"}</small>
   <div className="panel-actions"><button disabled={busy||!strategy.published_version} onClick={()=>b?.enabled?void pause(strategy.id):select(strategy.id,"START")}>{b?.enabled?"暂停":"启动"}</button><button disabled={busy} onClick={()=>select(strategy.id,"SAVE")}>配置</button>{!strategy.published_version&&<button disabled={busy} onClick={()=>onRule(strategy.id)}>发布规则</button>}{b&&<button disabled={busy} onClick={()=>{select(strategy.id,"SAVE");setSymbolsOnly(true);}}>增减合约</button>}</div>
   <details><summary>执行日志与持仓</summary>
    {result?.paused&&<p>已暂停新增风险，现有持仓继续保护。</p>}
    {result?.decisions?.map((d:{symbol:string;outcome:string;reason:string},i:number)=><p key={i}>{d.symbol} · {d.outcome} · {deskDisplayError(d.reason)}</p>)}
    {held.map(j=><p key={j.desk_plan_id}>{j.symbol} · 持仓 {JSON.parse(j.state).leg.left} · {deskPhase(j.active,JSON.parse(j.state),j.settlement_state)} · <a href="?view=position">查看仓位管理</a></p>)}
   </details>
  </article>;
 })}</div>
 {!data.strategies.length&&<p>请先新建并发布三分钟策略，再配置执行账户与合约。</p>}
 {dialogAction&&<div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="quick-execution-config-title"><section className="modal strategy-config-modal quick-execution-config">
 <div className="config-title"><h2 id="quick-execution-config-title">{dialogAction==="START"?"启动确认":"策略配置"} · {name}</h2><button aria-label="关闭执行配置" disabled={busy} onClick={()=>setDialogAction(null)}>×</button></div>
 <p>前三根已收盘15分钟K线判断多空；已有持仓使用开仓时冻结的退出规则。完整配置保存后暂停新增订单，确认后可启动；运行中只增减合约请使用卡片上的“增减合约”。</p>
 {symbolsOnly?<><p>可随时增减待交易合约（最多100个），不改变启动状态、资金上限或已有持仓保护。移除合约后停止评估新机会，原持仓继续由后台管理；新增合约等待缓存就绪。同一信号不重复开仓，退出后等待下一有效信号。</p><StrategyContractPicker selected={symbols} onChange={v=>{setSymbols(v);setConfirmation("");}} maxNotional={sizingMode==="EXCHANGE_MINIMUM"?Math.min(orderNotional,Number(cap)):orderNotional} marginLeverage={environment==="LIVE"?Number(leverage):1} />{environment==="LIVE"&&<label className="field">实盘合约变更确认：{expected}<input value={confirmation} onChange={e=>setConfirmation(e.target.value)} /></label>}<button disabled={busy||!symbols.length||(environment==="LIVE"&&confirmation!==expected)} onClick={()=>void saveSymbols()}>保存合约，保持{binding?.enabled?"运行":"暂停"}</button></>:<><div onChange={e=>{if((e.target as HTMLElement).getAttribute("name")!=="liveConfirmation"){setDirty(true);setConfirmation("");}}}>
 <label className="field">策略名称<input value={name} onChange={e=>setName(e.target.value)} /></label>
 <div className="paper-grid">
 <label className="field" hidden>策略<select value={strategyId} onChange={e=>select(Number(e.target.value),"SAVE")}><option value="0">选择已建立的 Simple Rebound 策略</option>{data.strategies.map(s=><option key={s.id} value={s.id}>{s.name} · 已发布 v{s.published_version}</option>)}</select></label>
 <label className="field">策略执行环境<select value={environment} onChange={e=>{setAmount(String(Number(amount)*(e.target.value==="LIVE"?1/Number(leverage):Number(leverage))));setEnvironment(e.target.value as "PAPER"|"LIVE");setAccount("");setConfirmation("");}}><option value="PAPER">PAPER 虚拟盘</option><option value="LIVE">LIVE 实盘</option></select></label>
 <label className="field">执行账户<select value={account} onChange={e=>{setAccount(e.target.value);setConfirmation("");}}><option value="">选择 {environment} 账户</option>{(environment==="LIVE"?data.liveAccounts??[]:data.accounts).map(a=><option key={a.account_id} value={a.account_id}>{a.account_id} · {a.name}</option>)}</select></label>
 <StrategyContractPicker selected={symbols} onChange={v=>{setSymbols(v);setDirty(true);setConfirmation("");}} maxNotional={sizingMode==="EXCHANGE_MINIMUM"?Math.min(orderNotional,Number(cap)):orderNotional} marginLeverage={environment==="LIVE"?Number(leverage):1} />
 <label className="field">同时持仓合约数上限<input type="number" min="1" max="5" step="1" aria-invalid={!slotsValid} aria-describedby="strategy-slots-help" value={slots} onChange={e=>{setSlots(e.target.value);setConfirmation("");}} /></label>
 <p id="strategy-slots-help" role={slotsValid?undefined:"alert"}>{slotsValid?"同时持仓合约数：1–5 个，仅支持整数。":"同时持仓合约数上限必须为 1–5 的整数，不能小于 1。"}</p>
 <label className="field">策略持仓总手数上限<input type="number" min="0" step="any" placeholder="例如 0.5；留空不额外限制" aria-invalid={!quantityValid} aria-describedby="strategy-total-quantity-help" value={totalQuantity} onChange={e=>{setTotalQuantity(e.target.value);setConfirmation("");}} /></label>
 <p id="strategy-total-quantity-help" role={quantityValid?undefined:"alert"}>{quantityValid?"所有合约的多空持仓按绝对数量相加，包含待开仓数量；例如上限 0.5，新增订单使总量超过 0.5 时整笔拒绝，不自动缩量。":"总手数上限必须为大于 0 的数，允许小数。"}</p>
 <label className="field">下单数量模式<select value={sizingMode} onChange={e=>{setSizingMode(e.target.value as StrategySizingMode);setConfirmation("");}}><option value="FIXED_NOTIONAL">{environment==="LIVE"?"固定保证金":"固定名义金额"}</option><option value="EXCHANGE_MINIMUM">最小合规订单</option></select></label>
 <label className="field">{environment==="LIVE"?(sizingMode==="EXCHANGE_MINIMUM"?"单笔保证金上限 USDT":"每笔保证金 USDT"):(sizingMode==="EXCHANGE_MINIMUM"?"单笔名义金额上限 USDT":"每笔名义金额 USDT")}<input type="number" value={amount} onChange={e=>{setAmount(e.target.value);setConfirmation("");}} /></label>
 <label className="field">策略总名义敞口上限 USDT<input type="number" value={cap} onChange={e=>setCap(e.target.value)} /></label>

 {environment==="LIVE"&&<label className="field">实盘杠杆<input type="number" min="1" value={leverage} onChange={e=>{setLeverage(e.target.value);setConfirmation("");}} /></label>}<label className="field">硬止损价格幅度 %<input type="number" min="0" step="any" value={stop} onChange={e=>setStop(e.target.value)} /></label>
 </div>
 <fieldset><legend>退出方式</legend>
 <label className="field">退出模式<select value={exit.mode} onChange={e=>setExit({...exit,mode:e.target.value as TrendExitSettings['mode']})}><option value="TREND_SCALE_OUT">趋势跟踪分批退出</option><option value="FULL_NET">原规则：费用后净盈利全平</option></select></label>
 <div className="paper-grid"><label className="field">盈利观察时间（秒）<input type="number" min="0" step="any" value={exit.profitAfterMs/1000} onChange={e=>setExit({...exit,profitAfterMs:Number(e.target.value)*1000})} /></label>
<label className="field">首档止盈目标（R）<input type="number" min="0" step="any" value={exit.firstTargetR/1} onChange={e=>setExit({...exit,firstTargetR:Number(e.target.value)*1})} /></label>
<label className="field">首档退出比例（%）<input type="number" min="0" step="any" value={exit.firstClosePercent/1} onChange={e=>setExit({...exit,firstClosePercent:Number(e.target.value)*1})} /></label>
<label className="field">最终止盈目标（R）<input type="number" min="0" step="any" value={exit.finalTargetR/1} onChange={e=>setExit({...exit,finalTargetR:Number(e.target.value)*1})} /></label>
<label className="field">回撤保护激活（R）<input type="number" min="0" step="any" value={exit.trailActivateR/1} onChange={e=>setExit({...exit,trailActivateR:Number(e.target.value)*1})} /></label>
<label className="field">允许盈利回吐（%）<input type="number" min="0" step="any" value={exit.givebackPercent/1} onChange={e=>setExit({...exit,givebackPercent:Number(e.target.value)*1})} /></label>
</div><details><summary>高级参数：趋势确认与费用缓冲</summary><div className="paper-grid"><label className="field">趋势采样窗口（秒）<input type="number" min="0" step="any" value={exit.trendWindowMs/1000} onChange={e=>setExit({...exit,trendWindowMs:Number(e.target.value)*1000})} /></label>
<label className="field">趋势转弱确认（秒）<input type="number" min="0" step="any" value={exit.weakConfirmMs/1000} onChange={e=>setExit({...exit,weakConfirmMs:Number(e.target.value)*1000})} /></label>
<label className="field">最小顺势变化（基点）<input type="number" min="0" step="any" value={exit.minTrendBps/1} onChange={e=>setExit({...exit,minTrendBps:Number(e.target.value)*1})} /></label>
<label className="field">最低估算净盈利（USDT）<input type="number" min="0" step="any" value={exit.minNetUsdt/1} onChange={e=>setExit({...exit,minNetUsdt:Number(e.target.value)*1})} /></label>
<label className="field">预计退出手续费（基点）<input type="number" min="0" step="any" value={exit.exitFeeBps/1} onChange={e=>setExit({...exit,exitFeeBps:Number(e.target.value)*1})} /></label>
<label className="field">退出滑点缓冲（基点）<input type="number" min="0" step="any" value={exit.slippageBps/1} onChange={e=>setExit({...exit,slippageBps:Number(e.target.value)*1})} /></label>
 </div></details><p>R 为本仓结构与硬止损中更近的初始价格风险。首档按原始成交数量计算；实际成交后推进档位，余仓跟随趋势与盈利峰值回撤。小仓不满足拆单规则时整仓跟踪，不增加本金。结构与硬止损优先全仓退出，满15分钟不强平。</p></fieldset>
 </div>
 <p>{sizingMode==="EXCHANGE_MINIMUM"?"最小模式按每个合约的最小数量、最小名义金额和步长计算。超过单笔或总名义敞口上限仍不下单；上限不会自动提高。":"固定模式按名义金额预算向下取整；不足交易所最小要求时不下单。"}杠杆只影响保证金；LIVE 按保证金乘杠杆计算名义金额。</p>
 {environment==="LIVE"&&<p>保证金{ sizingMode==="EXCHANGE_MINIMUM"?"上限":""} {amount} USDT × {leverage} 倍 = 名义金额{ sizingMode==="EXCHANGE_MINIMUM"?"上限":""} {Number.isFinite(orderNotional)?orderNotional:"—"} USDT。{sizingMode!=="EXCHANGE_MINIMUM"&&orderNotional>Number(cap)?"单笔名义金额超过策略总名义敞口，请调整后保存。":""}</p>}
 {environment==="LIVE"&&<div><p>启动后会按信号向所选账户发送真实订单。金额输入为保证金，后台按杠杆换算名义金额，止损按价格变化计算。结构失效可随时退出，15分钟不强制平仓。预计净收益需覆盖已知费用和退出成本缓冲；后台保护依赖服务器持续运行。</p>{liveAccount?.blockers.map(x=><p key={x} role="alert">{x}</p>)}{account&&strategyId>0&&<label className="field">实盘确认：请输入 {expected}<input name="liveConfirmation" aria-label="实盘启动确认口令" value={confirmation} onChange={e=>setConfirmation(e.target.value)} autoComplete="off" /></label>}</div>}
 {strategyId>0&&!modelReady&&<p role="alert">请先在策略配置中发布“3分钟趋势快单”规则，再保存执行参数。原有绑定和持仓继续沿用原版本。</p>}
 {exitError&&<p role="alert">{exitError}</p>}
 <div className="panel-actions"><button disabled={busy||!!exitError||!name.trim()||!slotsValid||!quantityValid||!strategyId||!account||!symbols.length||!modelReady} onClick={()=>void change("SAVE")}>保存绑定并暂停新增</button><button disabled={busy||!!exitError||!name.trim()||!slotsValid||!quantityValid||!strategyId||!account||!symbols.length||!modelReady||(environment==="LIVE"&&(!liveAccount?.liveReady||confirmation!==expected))} onClick={()=>void change("START")}>启动 {environment} 自动下单</button><button disabled={busy||!binding?.enabled} onClick={()=>void change("PAUSE")}>暂停新增风险</button></div>
 {binding&&<p>绑定环境 {binding.environment} · {binding.enabled?"运行中":"已暂停"} · 冻结规则 {JSON.parse(binding.policy_json).model===QUICK_TREND_MODEL?'15分钟趋势快单':'旧反弹规则'} · 冻结版本 v{binding.config_version} · {binding.last_seen?`最近评估 ${new Date(binding.last_seen).toLocaleTimeString()}`:"等待后台评估"}</p>}
 {runtimeError&&<p role="alert">{runtimeError}</p>}
 {decisions.map((d,i)=><p key={i}>{d.symbol} · {d.outcome} · {deskDisplayError(d.reason)}</p>)}
 {data.jobs?.filter(j=>j.strategy_id===strategyId).map(j=>{const s=JSON.parse(j.state);const settlement=j.settlement_json?JSON.parse(j.settlement_json):null;return <p key={j.desk_plan_id}>{j.symbol} · DESK {j.desk_plan_id} · {deskPhase(j.active,s,j.settlement_state)}{s.leg?` · 持仓 ${s.leg.left}`:""} · 结算 {j.settlement_state}{settlement?.netUsdt!==null&&settlement?.netUsdt!==undefined?` · ${j.settlement_state==='PENDING'?'当前已观察净盈亏':'净盈亏'} ${settlement.netUsdt} USDT`:j.settlement_state==='UNPRICED'?' · 非 USDT 费用待折算':""}{j.model===QUICK_TREND_MODEL&&s.leg&&!s.strategyCosts?.known?" · 费用待核对，结构和硬保护继续执行":""}{s.error?` · ${deskDisplayError(s.error)}`:""}{j.last_error?` · ${j.last_error}`:""}</p>;})}
 {data.exits?.map(e=><p key={e.request_id}>{e.symbol} {e.position_side} · 实盘退出 {e.status} · 已成交 {e.filled_quantity} / 请求 {e.requested_quantity} · 正在核对原订单，禁止重复发送</p>)}
 </>}
 </section></div>}
 </section>;
}
