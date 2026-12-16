"use client";
import type {StrategyConfigVersion} from "../client/strategy-view";
import {QUICK_TREND_MODEL} from "../../lib/quick-three-minute";
export function QuickStrategyVersions({versions,current,onMetadata,onRollback}:{versions:StrategyConfigVersion[];current:number;onMetadata:(version:StrategyConfigVersion)=>void;onRollback:(version:StrategyConfigVersion)=>void}){
 return <section className="panel strategy-version-history"><h2>3分钟策略规则版本</h2><p>保存和发布只更新规则；执行账户、合约和资金参数在统一执行面板配置。已有持仓保持原版本。</p><div className="data-table"><table><thead><tr><th>版本</th><th>规则</th><th>状态</th><th>保存时间</th><th>操作</th></tr></thead><tbody>{versions.map(v=><tr key={v.id}><td>V{v.version}{v.version===current?" · 当前":""}</td><td>{v.config.model===QUICK_TREND_MODEL?"人工选合约 · 15分钟趋势 · 多空快单":"旧版 · 连跌反弹 · 仅做多"}</td><td>{v.lifecycle==='DRAFT'?"草稿":v.lifecycle==='PUBLISHED'?"已发布":"历史发布"}</td><td>{new Date(v.createdAt).toLocaleString()}</td><td><button onClick={()=>onMetadata(v)}>标签与备注</button>{v.version!==current&&<button onClick={()=>onRollback(v)}>基于此版本回滚</button>}</td></tr>)}</tbody></table></div></section>;
}
