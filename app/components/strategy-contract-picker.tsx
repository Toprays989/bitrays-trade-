"use client";
import {useEffect,useState} from "react";
import {readJsonResponse} from "../client/runtime";
import {minimumCompliantOrder} from "../../lib/strategy-order-sizing";
export function StrategyContractPicker({selected,onChange,maxNotional,marginLeverage,minimumMultiplier=1}:{selected:string[];onChange:(symbols:string[])=>void;maxNotional:number;marginLeverage:number;minimumMultiplier?:number}){
 const [rows,setRows]=useState<{symbol:string;name:string;price:number;quantityStep:number;minOrderQty:number;minNotionalUsdt:number}[]>([]),[query,setQuery]=useState(""),[error,setError]=useState(""),[revision,setRevision]=useState(0);
 useEffect(()=>{let alive=true;void fetch("/api/control/strategy-contracts",{cache:"no-store"}).then(async response=>{const data=await readJsonResponse<{contracts?:typeof rows;error?:string}>(response);if(!response.ok||!data.contracts)throw Error(data.error??"合约列表加载失败");if(alive){setRows(data.contracts);setError("");}}).catch(e=>{if(alive)setError(e.message);});return()=>{alive=false;};},[revision]);
 const matches=rows.filter(r=>`${r.symbol} ${r.name}`.toUpperCase().includes(query.toUpperCase()));
 return <div className="field"><span>允许交易品种 · 币安 USDT 永续</span><div>{selected.map(symbol=><button key={symbol} type="button" aria-label={`移除合约 ${symbol}`} onClick={()=>onChange(selected.filter(s=>s!==symbol))}>{symbol} ×</button>)}</div>
 <details><summary>搜索并选择合约 · 已选 {selected.length}</summary><input aria-label="搜索币安合约" placeholder="搜索合约，例如 NEARUSDT" value={query} onChange={e=>setQuery(e.target.value)} />
 <div style={{maxHeight:240,overflowY:"auto"}}>{matches.slice(0,100).map(r=><label key={r.symbol} style={{display:"block"}}><input type="checkbox" checked={selected.includes(r.symbol)} disabled={!selected.includes(r.symbol)&&selected.length>=100} onChange={e=>onChange(e.target.checked?[...selected,r.symbol]:selected.filter(s=>s!==r.symbol))} />{r.symbol} · {r.name}</label>)}</div><p>匹配 {matches.length} 个，最多选择100个。仅扫描人工选择的合约，不按成交量排名筛除。</p></details>
 {error&&<p role="alert">{error}</p>}<button type="button" onClick={()=>setRevision(r=>r+1)}>刷新合约列表</button>
 {selected.length>0&&<details aria-label="最小合规订单参考"><summary>查看最小订单与保证金参考</summary><p>按缓存价格估算，提交时重新核验。数量、名义金额与保证金分别显示。</p>{selected.map(symbol=>{
   const row=rows.find(r=>r.symbol===symbol);
   try{if(!row)throw Error();const order=minimumCompliantOrder(row.price,row,minimumMultiplier),margin=order.notional/marginLeverage;
    return <p key={symbol}>{symbol} · {minimumMultiplier}倍数量 {order.quantity} · 名义约 {order.notional.toFixed(6)} USDT · 保证金约 {Number.isFinite(margin)?margin.toFixed(6):"—"} USDT{order.notional>maxNotional+1e-8?" · 超过下单预算上限，无法下单":""}</p>;
   }catch{return <p key={symbol}>{symbol} · 等待有效的缓存价格和合约规则</p>;}
 })}</details>}
 </div>;
}
