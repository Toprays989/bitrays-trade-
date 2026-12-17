import type {PaperDb} from './paper-ledger.ts';
import type {Job,State} from './desk-plan.ts';
import {quickExitReason} from './quick-three-minute.ts';

export type DeskReadJob=Job&{
 updatedAt?:number;dueAt?:number;strategyName?:string|null;
 settlementState?:string|null;settlementError?:string|null;
 settlement?:{grossUsdt:number;feesUsdt:number;fundingUsdt:number;netUsdt:number|null;priced:boolean;tradeCount:number;observedAt?:number}|null;
};
export function deskPhase(active:boolean|number|undefined,s:Pick<State,'leg'|'ticket'|'protectionTicket'|'history'|'paused'|'done'>,settlement?:string|null){
 if(s.protectionTicket?.close||s.ticket?.close)return '退出对账中';
 if(s.leg)return '持仓保护中';
 if(s.ticket)return '开仓对账中';
 if(active&&!s.paused&&!s.done)return '等待入场';
 if(s.history?.some(h=>h.close&&h.size>0))return settlement==='SYNCED'?'已退出 · 已结算':settlement==='UNPRICED'?'已退出 · 费用待折算':'已退出 · 结算中';
 return '已停止 · 未成交';
}
export function deskDisplayError(text?:string|null){
 return text?.includes('POSITION_MANAGEMENT_OWNER_CONFLICT')?'该账户合约已有其他管理器持仓，禁止重复接管':text;
}
export function deskProtectionView(job:DeskReadJob,now:number){
 const p=job.config,s=job.state,l=s.leg,policy=p.strategy?.exitPolicy,c=s.strategyCosts;
 const price=s.observed&&now>=s.observed&&now-s.observed<20000?s.previous:undefined;
 const costsKnown=!!(c?.known&&[c.entryFeesUsdt,c.fundingUsdt,c.quantity].every(Number.isFinite)&&c.entryFeesUsdt>=0&&c.quantity>0&&c.observedAt<=now+2000&&now-c.observedAt<=90000&&c.observedAt>=Math.floor(now/3600000)*3600000&&l&&Math.abs(c.quantity-l.left)<=Math.max(1e-12,l.left*1e-8));
 const gross=l&&price!==undefined?(price-l.price)*l.left*(l.side==='LONG'?1:-1):null;
 const net=gross!==null&&policy&&costsKnown&&l?gross-c!.entryFeesUsdt+c!.fundingUsdt-price!*l.left*(policy.exitFeeBps+policy.slippageBps)/10000:null;
 const openedAt=s.strategyOpenedAt??s.lastAt;
 const trend=policy?.trend?.mode==='TREND_SCALE_OUT'?s.trendExitState:undefined;
 const reason=l&&price!==undefined&&policy&&policy.trend?.mode!=='TREND_SCALE_OUT'?quickExitReason({direction:l.side,entryPrice:l.price,quantity:l.left,price,openedAt:openedAt??now,policy,costs:c,now}):null;
 return {phase:deskPhase(job.active,s,job.settlementState),manager:'DESK',price,gross,net,costsKnown,
  structurePrice:policy?.structurePrice,hardStopPrice:l?l.price*(1+(l.side==='LONG'?1:-1)*p.stop/(100*p.leverage)):undefined,
  profitAfterSeconds:policy?policy.profitAfterMs/1000:undefined,
  holdingSeconds:openedAt?Math.max(0,(now-openedAt)/1000):undefined,
  lastEvaluatedAt:s.observed??null,reason:s.trendExitReason??s.strategyExitReason??reason,trend,trendSettings:policy?.trend,
  entryFees:c?.waitReason?undefined:c?.entryFeesUsdt,funding:c?.waitReason?undefined:c?.fundingUsdt,costObservedAt:c?.observedAt??null};
}
export async function readDeskManagement(db:PaperDb,owner:string,ledger=false,now=Date.now()){
 const [rows,heart]=await Promise.all([
  db.prepare(`SELECT d.id,d.config,d.state,d.active,d.revision,d.updated,d.due,
   s.name strategy_name,j.settlement_state,j.settlement_json,j.last_error
   FROM desk_plans d LEFT JOIN strategy_live_jobs j ON j.desk_plan_id=d.id AND j.owner_email=d.owner AND j.account_id=d.account AND j.symbol=d.symbol
   LEFT JOIN strategies s ON s.id=j.strategy_id AND s.owner_email=d.owner
   WHERE d.owner=? ${ledger?'':'AND d.deleted=0'} ORDER BY d.active DESC,d.updated DESC LIMIT 200`).bind(owner).all<{id:string;config:string;state:string;active:number;revision:number;updated:number;due:number;strategy_name:string|null;settlement_state:string|null;settlement_json:string|null;last_error:string|null}>(),
  db.prepare('SELECT seen FROM desk_heartbeat WHERE id=1').first<{seen:number}>(),
 ]);
 const jobs:DeskReadJob[]=rows.results.map(r=>({id:r.id,config:JSON.parse(r.config),state:JSON.parse(r.state),active:r.active===1,revision:r.revision,
  updatedAt:r.updated,dueAt:r.due,strategyName:r.strategy_name,settlementState:r.settlement_state,
  settlement:r.settlement_json?JSON.parse(r.settlement_json):null,settlementError:r.last_error}));
 return {jobs,online:!!heart&&heart.seen<=now+2000&&now-heart.seen<20000,heartbeatAt:heart?.seen??null,serverTime:now};
}
