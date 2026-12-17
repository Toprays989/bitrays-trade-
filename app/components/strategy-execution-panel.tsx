"use client";
import {deskPhase,deskDisplayError} from "../../lib/desk-management-read-model";
import {defaultTrendExitSettings,parseTrendExitSettings,type TrendExitSettings} from "../../lib/trend-scale-exit";
import "./strategy-execution-panel.css";
import { useCallback,useEffect,useState } from "react";
import { readJsonResponse } from "../client/runtime";
import {StrategyContractPicker} from "./strategy-contract-picker";
import type {StrategySizingMode} from "../../lib/strategy-order-sizing";
import {QUICK_TREND_MODEL,MAX_QUICK_STRATEGY_POSITIONS} from "../../lib/quick-three-minute";
import {liveStrategyConfirmation} from "../../lib/strategy-live-policy";

type Binding={strategy_id:number;environment:string;account_id:string;enabled:number;config_version:number;revision:number;policy_json:string;last_seen:number|null;last_result_json:string|null};
type Snapshot={strategies:{id:number;name:string;published_version:number;model?:string}[];accounts:{account_id:string;name:string;max_open_positions:number;max_entry_notional_usdt:number;max_gross_notional_usdt:number}[];bindings:Binding[];liveAccounts?:{account_id:string;name:string;liveReady:boolean;blockers:string[];maxLeverage:number;maxOrderNotionalUsdt:number}[];jobs?:{account_id:string;revision:number;active:number;model?:string;strategy_id:number;desk_plan_id:string;symbol:string;state:string;settlement_state:string;settlement_json:string|null;last_error:string|null}[];exits?:{symbol:string;position_side:string;request_id:string;status:string;requested_quantity:number;filled_quantity:number}[]};
export function StrategyExecutionPanel({setToast,onRule}:{setToast:(text:string)=>void;onRule:(id:number)=>void}){
 const [data,setData]=useState<Snapshot>({strategies:[],accounts:[],bindings:[]});
 const [strategyId,setStrategyId]=useState(0),[account,setAccount]=useState("");
 const [symbols,setSymbols]=useState<string[]>([]),[slots,setSlots]=useState("5"),[amount,setAmount]=useState("20"),[cap,setCap]=useState("100");
 const [dialogAction,setDialogAction]=useState<"SAVE"|"START"|null>(null),[dirty,setDirty]=useState(false),[name,setName]=useState("");
 const [exit,setExit]=useState<TrendExitSettings>(defaultTrendExitSettings);
 const [busy,setBusy]=useState(false);
 const [symbolsOnly,setSymbolsOnly]=useState(false);
 const [configTab,setConfigTab]=useState<"ACCOUNT"|"BUDGET"|"EXIT">("ACCOUNT"),[draftRevision,setDraftRevision]=useState<number|undefined>(),[saveError,setSaveError]=useState("");
 const [minimumMultiplier,setMinimumMultiplier]=useState("1");
 const [sizingMode,setSizingMode]=useState<StrategySizingMode>("FIXED_NOTIONAL");
 const [environment,setEnvironment]=useState<"PAPER"|"LIVE">("PAPER"),[leverage,setLeverage]=useState("1"),[stop,setStop]=useState("1"),[confirmation,setConfirmation]=useState("");
 const load=useCallback(async()=>{const r=await fetch("/api/control/strategy-execution",{cache:"no-store"});const next=await readJsonResponse<Snapshot&{error?:string}>(r);if(!r.ok)throw Error(next.error??"策略执行状态加载失败");setData(next);},[]);
 useEffect(()=>{const tick=()=>void load().catch(e=>setToast(String(e.message)));tick();const timer=setInterval(tick,5000);return()=>clearInterval(timer);},[load,setToast]);
 const binding=data.bindings.find(b=>b.strategy_id===strategyId);
 function select(id:number,action:"SAVE"|"START"){
  setConfigTab("ACCOUNT");setSaveError("");setSymbolsOnly(false);setStrategyId(id);setDialogAction(action);setDirty(false);setConfirmation("");setName(data.strategies.find(s=>s.id===id)?.name??"");
  const b=data.bindings.find(x=>x.strategy_id===id);setDraftRevision(b?.revision);
  if(!b){setMinimumMultiplier("1");setAccount("");setEnvironment("PAPER");setSymbols([]);setSizingMode("EXCHANGE_MINIMUM");setSlots("2");setAmount("20");setCap("100");setLeverage("5");setStop("1");setExit(defaultTrendExitSettings());return;}
  const p=JSON.parse(b.policy_json);setMinimumMultiplier(String(p.minimumOrderMultiplier??1));setEnvironment(b.environment as "PAPER"|"LIVE");setAccount(b.account_id);setSymbols(p.allowedSymbols);setSizingMode(p.sizingMode??"FIXED_NOTIONAL");setSlots(String(p.maxPositions));setAmount(String(b.environment==="LIVE"?p.orderNotionalUsdt/(p.leverage??1):p.orderNotionalUsdt));setCap(String(p.maxGrossNotionalUsdt));setLeverage(String(p.leverage??1));setStop(String(p.stopLossPercent??1));setExit(p.exitSettings??defaultTrendExitSettings());
 }
 async function closePosition(job:NonNullable<Snapshot["jobs"]>[number]){
  const state=JSON.parse(job.state);
  const leg=state.leg;
  if(!leg?.left||!window.confirm(`实盘市价平仓：${job.account_id} · ${job.symbol} · ${leg.side==="SHORT"?"空":"多"} · ${leg.left}。确认退出该方向全部余仓？策略将继续评估新信号。`))return;
  setBusy(true);
  try{
   const r=await fetch("/api/control/desk",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
    action:"CLOSE",id:job.desk_plan_id,revision:job.revision,environment:"LIVE",
    legId:state.lastAt,expectedSize:leg.left,confirmation:`LIVE ${job.account_id} ${job.symbol} CLOSE`
   })});
   const result=await readJsonResponse<{error?:string}>(r);
   if(!r.ok)throw Error(result.error??"平仓请求未获确认，请核对持仓");
   setToast("DESK 已接收平仓请求，等待成交核对");
  }catch(e){setToast(e instanceof Error?e.message:"请刷新核对平仓状态");}
  finally{try{await load();}catch{setToast("持仓状态刷新失败，请刷新后核对成交");}finally{setBusy(false);}}
 }
 async function pause(id:number){const b=data.bindings.find(x=>x.strategy_id===id);if(!b)return;setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action:"PAUSE",strategyId:id,revision:b.revision})});const v=await readJsonResponse<{error?:string}>(r);if(!r.ok)throw Error(v.error);setToast("已暂停新增订单，已有持仓继续由后台保护");await load();}catch(e){setToast(e instanceof Error?e.message:"暂停失败");}finally{setBusy(false);}}
 async function saveSymbols(){if(!binding)return;setSaveError("");setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action:"SYMBOLS",strategyId,revision:draftRevision,allowedSymbols:symbols,confirmation})});const v=await readJsonResponse<{error?:string;message?:string}>(r);if(!r.ok)throw Error(v.error);setToast(v.message??"合约已更新");setDialogAction(null);await load();}catch(e){const text=e instanceof Error?e.message:"更新失败";setSaveError(text);setToast(text);}finally{setBusy(false);}}
 const slotsValid=Number.isInteger(Number(slots))&&Number(slots)>=1&&Number(slots)<=MAX_QUICK_STRATEGY_POSITIONS;
 async function change(action:"SAVE"|"START"|"PAUSE"){
  if(action!=="PAUSE"&&!slotsValid){setToast("同时持仓合约数上限必须为 1–20 的整数");return;}
  setSaveError("");setBusy(true);try{const r=await fetch("/api/control/strategy-execution",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action,strategyId,revision:draftRevision,environment,accountId:account,confirmation,strategyName:name,policy:action==="START"&&dialogAction==="START"&&!dirty&&binding?JSON.parse(binding.policy_json):{exitSettings:exit,maxPositions:Number(slots),...(environment==="LIVE"?{orderMarginUsdt:Number(amount)}:{orderNotionalUsdt:Number(amount)}),maxGrossNotionalUsdt:Number(cap),allowedSymbols:symbols,sizingMode,...(sizingMode==="EXCHANGE_MINIMUM"&&Number(minimumMultiplier)>1?{minimumOrderMultiplier:Number(minimumMultiplier)}:{}),holdMs:900000,model:QUICK_TREND_MODEL,stopLossPercent:Number(stop),...(environment==="LIVE"?{leverage:Number(leverage)}:{})}})});const result=await readJsonResponse<{error?:string;message?:string}>(r);if(!r.ok)throw Error(result.error);setConfirmation("");setToast(result.message??`${environment} 执行绑定已更新`);setDialogAction(null);await load();}catch(e){const text=e instanceof Error?e.message:"执行配置失败";setSaveError(text);setToast(text);}finally{setBusy(false);}
 }
 const expected=liveStrategyConfirmation(account,strategyId,(symbolsOnly?binding?.config_version:undefined)??data.strategies.find(s=>s.id===strategyId)?.published_version??0);
 const published=data.strategies.find(s=>s.id===strategyId);
 const modelReady=published?.model===QUICK_TREND_MODEL&&published.published_version>0;
 const orderNotional=Number(amount)*(environment==="LIVE"?Number(leverage):1);
 const liveAccount=data.liveAccounts?.find(a=>a.account_id===account);
 let exitError="";try{parseTrendExitSettings(exit);}catch(e){exitError=e instanceof Error?e.message:"退出参数无效";}
 const preserveRun=!!binding?.enabled&&binding.account_id===account&&binding.environment===environment;
 const stale=!!dialogAction&&binding?.revision!==draftRevision;
 const entryError=sizingMode==="EXCHANGE_MINIMUM"&&(!Number.isInteger(Number(minimumMultiplier))||Number(minimumMultiplier)<1||Number(minimumMultiplier)>10)?"最小订单倍数须为1–10整数":![Number(amount),Number(cap)].every(n=>Number.isFinite(n)&&n>0)?"单笔金额与总敞口必须大于0":environment==="LIVE"&&(!Number.isInteger(Number(leverage))||Number(leverage)<1||Number(leverage)>125)?"杠杆须为1–125的整数":!(Number(stop)>0&&Number(stop)<100)?"硬止损价格幅度须大于0且小于100%":sizingMode!=="EXCHANGE_MINIMUM"&&orderNotional>Number(cap)?"单笔名义金额不能超过策略总敞口":"";
 const invalid=busy||stale||!!exitError||!!entryError||!name.trim()||!slotsValid||!strategyId||!account||!symbols.length||!modelReady;
 const exitNumber=(label:string,key:Exclude<keyof TrendExitSettings,'mode'>,unit=1,hint?:string)=><label className="field">{label}<input type="number" min="0" step="any" value={exit[key]/unit} onChange={e=>setExit({...exit,[key]:Number(e.target.value)*unit})} />{hint&&<small>{hint}</small>}</label>;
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
   {p&&<p>{p.sizingMode==="EXCHANGE_MINIMUM"?`${p.minimumOrderMultiplier??1}倍最小合规订单`:"固定金额"} · 总名义敞口 {p.maxGrossNotionalUsdt} USDT · 最多 {p.maxPositions} 个合约</p>}
   <p>新仓退出：{p?.exitSettings?.mode==="FULL_NET"?"费用后净盈利全平":"趋势跟踪 · 分批退出"} · 当前策略持仓 {new Set(held.map(j=>j.symbol)).size} 个合约 / {held.length} 个方向仓位</p>
   <small>按趋势选择多空；双向模式可保留反向仓，各方向独立退出。最近评估 {b?.last_seen?new Date(b.last_seen).toLocaleTimeString():"等待配置并启动"}</small>
   <div className="panel-actions"><button disabled={busy||!strategy.published_version} onClick={()=>b?.enabled?void pause(strategy.id):select(strategy.id,"START")}>{b?.enabled?"暂停":"启动"}</button><button disabled={busy} onClick={()=>select(strategy.id,"SAVE")}>配置</button>{!strategy.published_version&&<button disabled={busy} onClick={()=>onRule(strategy.id)}>发布规则</button>}{b&&<button disabled={busy} onClick={()=>{select(strategy.id,"SAVE");setSymbolsOnly(true);}}>增减合约</button>}</div>
   <details><summary>执行日志与持仓</summary>
    {result?.paused&&<p>已暂停新增风险，现有持仓继续保护。</p>}
    {result?.decisions?.map((d:{symbol:string;outcome:string;reason:string},i:number)=><p key={i}>{d.symbol} · {d.outcome} · {deskDisplayError(d.reason)}</p>)}
    {result?.error&&<p role="alert">{deskDisplayError(result.error)}</p>}
    {held.map(j=>{
     const state=JSON.parse(j.state);
     return <p key={j.desk_plan_id}>{j.account_id} · {j.symbol} · {state.leg.side==="SHORT"?"空":"多"} {state.leg.left} · {deskPhase(j.active,state,j.settlement_state)} · <a href="?view=position">查看仓位管理</a>{" "}
      <button disabled={busy||!!state.ticket||!!state.forceClose||!(state.leg.left>0)} onClick={()=>void closePosition(j)}>{state.forceClose?"平仓处理中":"手动平仓"}</button></p>;
    })}
    <details><summary>最近退出与结算</summary>{data.jobs?.filter(j=>j.strategy_id===strategy.id&&!JSON.parse(j.state).leg).slice(0,5).map(j=>{const v=j.settlement_json?JSON.parse(j.settlement_json):null;return <p key={j.desk_plan_id}>{j.symbol} · {deskPhase(j.active,JSON.parse(j.state),j.settlement_state)} · {j.settlement_state}{v?.netUsdt!==null&&v?.netUsdt!==undefined?` · 净盈亏 ${Number(v.netUsdt).toFixed(6)} USDT`:""}</p>;})}</details>
   </details>
  </article>;
 })}</div>
 {!data.strategies.length&&<p>请先新建并发布三分钟策略，再配置执行账户与合约。</p>}
 {dialogAction&&<div className="modal-backdrop quick-config-backdrop" role="dialog" aria-modal="true" aria-labelledby="quick-execution-config-title"><section className="modal strategy-config-modal quick-execution-config">
  <header className="quick-config-header"><div><small>策略 #{strategyId} · {binding?.enabled?"正在运行":"已暂停"}</small><h2 id="quick-execution-config-title">{symbolsOnly?"增减交易合约":dialogAction==="START"?"启动策略":"配置策略"}</h2></div><button aria-label="关闭执行配置" disabled={busy} onClick={()=>setDialogAction(null)}>×</button></header>
  <div className="quick-config-scroll">
  {symbolsOnly?<section className="quick-config-section"><h3>调整允许交易的合约</h3><p>保留运行状态、资金上限和已有持仓保护；移除后不再新增该合约的订单。</p><StrategyContractPicker selected={symbols} onChange={v=>{setSymbols(v);setConfirmation("");}} maxNotional={sizingMode==="EXCHANGE_MINIMUM"?Math.min(orderNotional,Number(cap)):orderNotional} marginLeverage={environment==="LIVE"?Number(leverage):1} minimumMultiplier={sizingMode==="EXCHANGE_MINIMUM"?Number(minimumMultiplier):1} /></section>:<div className="quick-config-layout" onChange={e=>{if((e.target as HTMLElement).getAttribute("name")!=="liveConfirmation"){setDirty(true);setConfirmation("");setSaveError("");}}}>
   <div className="quick-config-editor"><div className="quick-config-tabs" role="tablist" aria-label="配置分组">{([["ACCOUNT","1 账户与合约"],["BUDGET","2 下单与资金上限"],["EXIT","3 退出规则"]] as const).map(([id,label])=><button key={id} role="tab" id={`quick-tab-${id}`} aria-selected={configTab===id} aria-controls={`quick-fields-${id}`} onClick={()=>setConfigTab(id)}>{label}</button>)}</div>
   <section className="quick-config-section" role="tabpanel" id={`quick-fields-${configTab}`} aria-labelledby={`quick-tab-${configTab}`}>
   {configTab==="ACCOUNT"&&<><h3>在哪里交易、交易哪些合约</h3><div className="quick-config-fields">
    <label className="field quick-config-wide">策略名称<input value={name} maxLength={120} onChange={e=>setName(e.target.value)} /></label>
    <label className="field">执行环境<select value={environment} onChange={e=>{setAmount(String(Number(amount)*(e.target.value==="LIVE"?1/Number(leverage):Number(leverage))));setEnvironment(e.target.value as "PAPER"|"LIVE");setAccount("");}}><option value="PAPER">PAPER 虚拟盘</option><option value="LIVE">LIVE 实盘</option></select></label>
    <label className="field">执行账户<select value={account} onChange={e=>setAccount(e.target.value)}><option value="">选择 {environment} 账户</option>{(environment==="LIVE"?data.liveAccounts??[]:data.accounts).map(a=><option key={a.account_id} value={a.account_id}>{a.account_id} · {a.name}</option>)}</select></label>
   </div><StrategyContractPicker selected={symbols} onChange={v=>{setSymbols(v);setDirty(true);setConfirmation("");}} maxNotional={sizingMode==="EXCHANGE_MINIMUM"?Math.min(orderNotional,Number(cap)):orderNotional} marginLeverage={environment==="LIVE"?Number(leverage):1} minimumMultiplier={sizingMode==="EXCHANGE_MINIMUM"?Number(minimumMultiplier):1} /><p className="quick-config-note">持续评估所选合约的前三根已收盘15分钟K线，按趋势做多或做空。同一信号只开一次，平仓后等待下一有效信号。</p></>}
   {configTab==="BUDGET"&&<><h3>每笔下多少</h3><div className="quick-config-fields">
    <label className="field quick-config-wide">下单方式<select value={sizingMode} onChange={e=>setSizingMode(e.target.value as StrategySizingMode)}><option value="EXCHANGE_MINIMUM">最小合规订单 · 金额只作为上限</option><option value="FIXED_NOTIONAL">{environment==="LIVE"?"固定保证金 · 按金额计算数量":"固定名义金额 · 按金额计算数量"}</option></select><small>{sizingMode==="EXCHANGE_MINIMUM"?"按交易所最小数量与名义金额计算，超预算则不下单。":"按设置金额计算，数量按步长向下取整；不足交易所最小要求则不下单。"}</small></label>
    {sizingMode==="EXCHANGE_MINIMUM"&&<label className="field">最小订单倍数<select value={minimumMultiplier} onChange={e=>setMinimumMultiplier(e.target.value)}>{Array.from({length:10},(_,i)=><option key={i+1} value={i+1}>{i+1} 倍</option>)}</select><small>数量 = 最小合规数量 × 倍数，与杠杆不同；超任一预算整单拒绝，不自动缩量。</small></label>}
    <label className="field">{environment==="LIVE"?(sizingMode==="EXCHANGE_MINIMUM"?"单笔保证金上限（USDT）":"每笔保证金（USDT）"):(sizingMode==="EXCHANGE_MINIMUM"?"单笔名义金额上限（USDT）":"每笔名义金额（USDT）")}<input type="number" min="0" step="any" value={amount} onChange={e=>setAmount(e.target.value)} /></label>
    {environment==="LIVE"&&<label className="field">杠杆倍数<input type="number" min="1" max="125" step="1" value={leverage} onChange={e=>setLeverage(e.target.value)} /><small>杠杆不改变下方策略总敞口上限。</small></label>}
   </div><div className="quick-config-formula">{environment==="LIVE"?`${amount} USDT 保证金 × ${leverage} 倍 = `:"单笔"}{sizingMode==="EXCHANGE_MINIMUM"?"名义金额上限 ":"名义金额 "}<strong>{Number.isFinite(orderNotional)?orderNotional:"—"} USDT</strong></div>
   <h3>整个策略最多持有多少</h3><div className="quick-config-fields quick-config-limit-fields">
    <label className="field">总名义敞口上限（USDT）<input type="number" min="0" step="any" value={cap} onChange={e=>setCap(e.target.value)} /><small>多仓、空仓及待开仓金额合计，双向仓位不抵消敞口。</small></label>
    <label className="field">同时持仓合约数<input type="number" min="1" max={MAX_QUICK_STRATEGY_POSITIONS} step="1" aria-invalid={!slotsValid} value={slots} onChange={e=>setSlots(e.target.value)} /><small>1–20个整数；同一合约多空合计占一个品种名额。</small></label>
   </div><p className="quick-config-note">席位按当前策略独立计算，可设1–20个；人工及其他策略持仓不占用本策略席位。</p>{environment==="LIVE"&&liveAccount&&<p className="quick-config-note">密钥单笔名义限额 {liveAccount.maxOrderNotionalUsdt} USDT；策略金额上限不会覆盖该限额。</p>}<p className="quick-config-note">按单笔金额、总名义敞口、席位和实际资金控制风险，不再跨币种累加总手数；历史已完成成交不占当前预算。</p></>}
   {configTab==="EXIT"&&<><h3>何时保护、何时兑现利润</h3><div className="quick-config-fields">
    <label className="field">硬止损价格幅度（%）<input type="number" min="0" max="99" step="any" value={stop} onChange={e=>setStop(e.target.value)} /><small>价格逆向变化幅度，不是杠杆收益率。</small></label>
    {exitNumber("盈利观察时间（秒）","profitAfterMs",1000,"观察期内仍执行结构退出和硬止损。")}
    <label className="field quick-config-wide">盈利退出方式<select value={exit.mode} onChange={e=>setExit({...exit,mode:e.target.value as TrendExitSettings['mode']})}><option value="TREND_SCALE_OUT">趋势分批退出 · 先兑现，余仓跟随</option><option value="FULL_NET">原规则 · 费用后净盈利全平</option></select></label>
    {exit.mode==="TREND_SCALE_OUT"&&<>{exitNumber("首档止盈目标（R）","firstTargetR")}{exitNumber("首档退出比例（%）","firstClosePercent")}{exitNumber("最终止盈目标（R）","finalTargetR")}{exitNumber("回撤保护激活（R）","trailActivateR")}{exitNumber("允许盈利回吐（%）","givebackPercent")}</>}
   </div><p className="quick-config-note">R 是入场到结构线与硬止损中较近的初始价格风险。净盈利扣除费用和退出成本缓冲；结构失效随时退出，满15分钟不强制平仓。</p>
   {exit.mode==="TREND_SCALE_OUT"&&<div className="quick-config-flow"><span>达到 {exit.firstTargetR}R · 退出 {exit.firstClosePercent}%</span><span>余仓趋势跟踪 · 回吐 {exit.givebackPercent}% 保护</span><span>达到 {exit.finalTargetR}R · 退出余仓</span></div>}
   <details className="quick-config-advanced"><summary>高级参数：趋势确认与费用缓冲</summary><div className="quick-config-fields">{exit.mode==="TREND_SCALE_OUT"&&<>{exitNumber("趋势采样窗口（秒）","trendWindowMs",1000)}{exitNumber("趋势转弱确认（秒）","weakConfirmMs",1000)}{exitNumber("最小顺势变化（基点）","minTrendBps")}{exitNumber("最低估算净盈利（USDT）","minNetUsdt")}</>}{exitNumber("预计退出手续费（基点）","exitFeeBps",1,"1基点 = 0.01%")}{exitNumber("退出滑点缓冲（基点）","slippageBps")}</div></details></>}
   </section></div>
   <aside className="quick-config-preview" aria-label="配置摘要"><h3>当前配置摘要</h3><dl><dt>策略</dt><dd>{name||"待命名"}</dd><dt>环境 / 账户</dt><dd>{environment} · {account||"未选择"}</dd><dt>允许交易</dt><dd>{symbols.length} 个合约</dd><dt>下单方式</dt><dd>{sizingMode==="EXCHANGE_MINIMUM"?`最小合规订单 × ${minimumMultiplier}倍`:"固定金额"}</dd><dt>单笔名义金额{sizingMode==="EXCHANGE_MINIMUM"?"上限":""}</dt><dd>{Number.isFinite(orderNotional)?orderNotional:"—"} USDT</dd><dt>策略总上限</dt><dd>{cap} USDT / {slots} 个合约</dd><dt>盈利退出</dt><dd>{exit.mode==="TREND_SCALE_OUT"?`${exit.firstTargetR}R 兑现 ${exit.firstClosePercent}%，余仓跟随趋势`:"费用后净盈利全平"}</dd><dt>硬止损价格幅度</dt><dd>{stop}%</dd></dl><details className="quick-config-preview-notes"><summary>配置生效与小仓规则</summary><p>小仓不满足拆单要求时整仓跟踪，不提高预算、不留零碎仓。</p><p>同一账户和环境下，策略参数与新规则版本可随时更新；已有仓位与已发送委托保持原规则，未发送旧信号失效。切换账户或环境仍需先退出。</p></details></aside>
  </div>}
  </div>
  <footer className="quick-config-footer">
   {stale&&<p role="alert">执行配置已在其他窗口变更，请关闭后重新打开，避免覆盖。</p>}
   {saveError&&<p role="alert">{saveError}</p>}
   {!symbolsOnly&&<>{!modelReady&&<p role="alert">请先发布三分钟趋势快单规则。</p>}{(exitError||entryError||!slotsValid)&&<p role="alert">{exitError||entryError||"同时持仓合约数必须为1–20整数"}</p>}</>}
   {environment==="LIVE"&&<details className="quick-config-live" open={symbolsOnly||dialogAction==="START"||preserveRun}><summary>{symbolsOnly?"确认实盘合约变更":preserveRun?"实盘参数更新确认":"实盘启动确认"}</summary><p>{symbolsOnly?"更新后按新合约列表继续评估真实订单。":"确认后后续真实订单使用当前参数；已有持仓与已发送委托仍保留原规则。"}</p><label className="field">请输入 {expected}<input name="liveConfirmation" aria-label={symbolsOnly?"实盘合约变更确认口令":"实盘启动确认口令"} value={confirmation} onChange={e=>setConfirmation(e.target.value)} autoComplete="off" /></label>{!symbolsOnly&&liveAccount?.blockers.map(x=><p key={x} role="alert">{x}</p>)}</details>}
   <div className="quick-config-actions"><small>{symbolsOnly?"只更新合约，已有持仓继续保护。":"新参数只影响后续开仓，已有仓位继续按原规则保护。"}</small><button disabled={busy} onClick={()=>setDialogAction(null)}>取消</button>{symbolsOnly?<button className="primary" disabled={busy||stale||!symbols.length||(environment==="LIVE"&&confirmation!==expected)} onClick={()=>void saveSymbols()}>保存合约，保持{binding?.enabled?"运行":"暂停"}</button>:<><button className={preserveRun?"primary":""} disabled={invalid||(preserveRun&&environment==="LIVE"&&(!liveAccount?.liveReady||confirmation!==expected))} onClick={()=>void change("SAVE")}>{preserveRun?"应用新参数并继续运行":"保存配置"}</button>{!preserveRun&&<button className="primary" disabled={invalid||(environment==="LIVE"&&(!liveAccount?.liveReady||confirmation!==expected))} onClick={()=>void change("START")}>{dialogAction==="START"&&!dirty?"确认启动":"保存并启动"} {environment}</button>}</>}</div>
  </footer>
 </section></div>}
 </section>;
}
