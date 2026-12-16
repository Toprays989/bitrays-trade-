"use client";
export function QuickStrategyDialog({name,busy,saving,creating,onName,onClose,onSave}:{name:string;busy:boolean;saving:string|null;creating:boolean;onName:(name:string)=>void;onClose:()=>void;onSave:(publish:boolean)=>void}){
 return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="quick-strategy-title"><section className="modal strategy-config-modal">
  <div className="config-title"><h2 id="quick-strategy-title">{creating?"新建":"修改"}3分钟趋势快单</h2><button aria-label="关闭策略参数弹窗" disabled={busy} onClick={onClose}>×</button></div>
  <label className="field">策略名称<input value={name} onChange={e=>onName(e.target.value)} /></label>
  <p>人工指定币安合约，读取前三根已收盘的15分钟K线，按趋势做多或做空。成交后由统一仓位管理负责退出。</p>
  <p>持仓观察后按费用后的净收益与趋势分批退出；结构失效可随时止损。满15分钟不强平，继续由仓位管理判断。</p>
  <p>发布后，在策略卡片的“配置”中选择合约、PAPER / LIVE 账户、金额、杠杆和保护参数。发布规则不会自动启动实盘；已有持仓保留原规则。</p>
  <div className="config-actions"><button disabled={busy} onClick={onClose}>取消</button><button disabled={busy||!name.trim()} onClick={()=>onSave(false)}>{saving==='draft'?"保存中…":"保存草稿"}</button><button disabled={busy||!name.trim()} onClick={()=>onSave(true)}>{saving==='publish'?"发布中…":"保存并发布规则"}</button></div>
 </section></div>;
}
