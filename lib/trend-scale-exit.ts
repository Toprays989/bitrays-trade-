import type {PositionCosts} from './quick-three-minute.ts';

export type TrendExitSettings={mode:'FULL_NET'|'TREND_SCALE_OUT';profitAfterMs:number;firstTargetR:number;firstClosePercent:number;finalTargetR:number;trailActivateR:number;givebackPercent:number;trendWindowMs:number;weakConfirmMs:number;minTrendBps:number;minNetUsdt:number;exitFeeBps:number;slippageBps:number};
export const defaultTrendExitSettings=():TrendExitSettings=>({mode:'TREND_SCALE_OUT',profitAfterMs:180000,firstTargetR:1,firstClosePercent:50,finalTargetR:3,trailActivateR:1,givebackPercent:35,trendWindowMs:30000,weakConfirmMs:10000,minTrendBps:1,minNetUsdt:0,exitFeeBps:10,slippageBps:5});
export function parseTrendExitSettings(value:unknown):TrendExitSettings{
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('退出配置无效');
 const p={...defaultTrendExitSettings(),...value} as TrendExitSettings;
 if(!['FULL_NET','TREND_SCALE_OUT'].includes(p.mode))throw Error('退出模式无效');
 const ranges:[keyof TrendExitSettings,number,number][]=[['profitAfterMs',0,3600000],['firstTargetR',.1,20],['firstClosePercent',1,99],['finalTargetR',.1,100],['trailActivateR',.1,20],['givebackPercent',1,90],['trendWindowMs',5000,300000],['weakConfirmMs',1000,120000],['minTrendBps',0,100],['minNetUsdt',0,100000],['exitFeeBps',0,100],['slippageBps',0,100]];
 for(const [key,min,max] of ranges)if(typeof p[key]!=='number'||!Number.isFinite(p[key])||Number(p[key])<min||Number(p[key])>max)throw Error(`退出参数 ${key} 超出范围 ${min}–${max}`);
 if(p.finalTargetR<=p.firstTargetR)throw Error('最终止盈R必须大于首档止盈R');
 return Object.fromEntries(['mode',...ranges.map(x=>x[0])].map(k=>[k,p[k as keyof TrendExitSettings]])) as TrendExitSettings;
}
export type TrendExitState={costWaitingSince?:number;costWaitReason?:string;costCheck?:{publishedAt:number;evaluatedAt:number};costRecovery?:{reason:string;waitingSince:number;publishedAt:number;evaluatedAt:number};samples?:{at:number;price:number}[];initialQuantity?:number;riskPerUnit?:number;peakNetPerUnit?:number;protectPrice?:number;weakSince?:number;firstTargetQuantity?:number;firstFilledQuantity?:number;splitSkipped?:boolean;phase?:string;trendBps?:number;netR?:number;netUsdt?:number;lastAt?:number};
export type TrendExitAction={kind:'STRUCTURE_INVALID'|'STOP'|'TREND_TP'|'TREND_EXIT';quantity:number;reason:string};
export function trendExitDecision(input:{direction:'LONG'|'SHORT';entryPrice:number;price:number;quantity:number;originalQuantity:number;structurePrice:number;hardStopPrice:number;openedAt:number;now:number;settings:TrendExitSettings;costs?:PositionCosts;step:number;minimum:number;minNotional:number;allowProfit?:boolean},state:TrendExitState):TrendExitAction|null{
 const i=input,p=i.settings,sign=i.direction==='LONG'?1:-1;
 if(![i.entryPrice,i.price,i.quantity,i.originalQuantity,i.structurePrice,i.hardStopPrice,i.step].every(x=>Number.isFinite(x)&&x>0))throw Error('趋势退出行情、数量或保护参数无效');
 if(sign*(i.price-i.structurePrice)<=0)return {kind:'STRUCTURE_INVALID',quantity:i.quantity,reason:'结构失效，全仓退出'};
 if(sign*(i.price-i.hardStopPrice)<=0)return {kind:'STOP',quantity:i.quantity,reason:'硬止损，全仓退出'};
 // An already armed protective floor survives a cost refresh outage.
 if(state.protectPrice!==undefined&&sign*(i.price-state.protectPrice)<=0){state.phase='回撤保护退出';return {kind:'TREND_EXIT',quantity:i.quantity,reason:'盈利峰值回撤，退出余仓'};}
 state.initialQuantity=Math.max(state.initialQuantity??0,i.originalQuantity);
 state.riskPerUnit??=Math.max(Math.min(Math.abs(i.entryPrice-i.structurePrice),Math.abs(i.entryPrice-i.hardStopPrice)),i.entryPrice*.000001);
 let samples=state.samples??[];
 if(samples.length&&(i.now-samples.at(-1)!.at>10000||i.now<samples.at(-1)!.at))samples=[];
 if(!samples.length||i.now-samples.at(-1)!.at>=1000)samples=[...samples,{at:i.now,price:i.price}];
 state.samples=samples.filter(x=>x.at>=i.now-p.trendWindowMs-1000).slice(-302);state.lastAt=i.now;
 const first=state.samples[0],ready=!!first&&i.now-first.at>=p.trendWindowMs*.8;
 const trendBps=first?sign*(i.price-first.price)/first.price*10000:0;state.trendBps=trendBps;
 const strong=ready&&trendBps>=p.minTrendBps;
 if(strong||!ready)delete state.weakSince;else state.weakSince??=i.now;
 const c=i.costs,known=!!(c?.known&&c.observedAt<=i.now+2000&&i.now-c.observedAt<=90000&&c.observedAt>=Math.floor(i.now/3600000)*3600000&&[c.quantity,c.entryFeesUsdt,c.fundingUsdt].every(Number.isFinite)&&c.entryFeesUsdt>=0&&c.quantity>0&&Math.abs(c.quantity-i.quantity)<=Math.max(1e-12,i.quantity*1e-8));
 if(!known){
  state.costWaitingSince??=i.now;
  state.costWaitReason=c?.waitReason??(!c?'等待首次费用快照':!c.known?'费用币种尚未折算':c.observedAt<Math.floor(i.now/3600000)*3600000?'等待本小时资金费核对':i.now-c.observedAt>90000?'费用快照已过期':Math.abs(c.quantity-i.quantity)>Math.max(1e-12,i.quantity*1e-8)?'成交数量与费用快照不一致':'费用快照无效');
  delete state.netR;delete state.netUsdt;state.phase='费用待核对，风险保护继续';return null;
 }
 if(c?.publishedAt && c.publishedAt<=i.now && state.costCheck?.publishedAt!==c.publishedAt){
  state.costCheck={publishedAt:c.publishedAt,evaluatedAt:i.now};
  if(state.costWaitingSince!==undefined && c.publishedAt>=state.costWaitingSince){
   state.costRecovery={reason:state.costWaitReason??'费用待核对',waitingSince:state.costWaitingSince,...state.costCheck};
  }
 }
 delete state.costWaitingSince;delete state.costWaitReason;
 const rate=(p.exitFeeBps+p.slippageBps)/10000;
 const netPerUnit=sign*(i.price-i.entryPrice)-c!.entryFeesUsdt/i.quantity+c!.fundingUsdt/i.quantity-i.price*rate;
 state.netR=netPerUnit/state.riskPerUnit;state.netUsdt=netPerUnit*i.quantity;
 if(i.allowProfit===false||i.now-i.openedAt<p.profitAfterMs){state.phase='盈利观察';return null;}
 if(state.netUsdt>p.minNetUsdt&&state.netR>=p.trailActivateR){
  state.peakNetPerUnit=Math.max(state.peakNetPerUnit??0,netPerUnit);
  const floor=state.peakNetPerUnit*(1-p.givebackPercent/100);
  const trigger=(i.entryPrice+sign*(c!.entryFeesUsdt/i.quantity-c!.fundingUsdt/i.quantity+floor))/(1-sign*rate);
  state.protectPrice=state.protectPrice===undefined?trigger:sign===1?Math.max(state.protectPrice,trigger):Math.min(state.protectPrice,trigger);
 }
 if(state.netUsdt<=p.minNetUsdt){state.phase='等待费用后盈利';return null;}
 if(state.netR>=p.finalTargetR){state.phase='最终止盈';return {kind:'TREND_EXIT',quantity:i.quantity,reason:'达到最终止盈R，退出余仓'};}
 const firstDone=state.splitSkipped||((state.firstTargetQuantity??0)>0&&(state.firstFilledQuantity??0)>=state.firstTargetQuantity!-1e-10);
 if(!firstDone&&ready&&state.netR>=p.firstTargetR){
  if(state.firstTargetQuantity===undefined){
   const q=Number((Math.floor(state.initialQuantity*p.firstClosePercent/100/i.step+1e-9)*i.step).toFixed(12));
   const left=i.quantity-q;
   if(q<i.minimum-1e-12||left<i.minimum-1e-12||q*i.price<i.minNotional-1e-8||left*i.price<i.minNotional-1e-8){state.splitSkipped=true;state.phase='小仓全仓跟踪';}
   else state.firstTargetQuantity=q;
  }
  if(!state.splitSkipped){
   const remaining=Number((state.firstTargetQuantity!-(state.firstFilledQuantity??0)).toFixed(12));
   if(remaining>=i.minimum-1e-12&&remaining<i.quantity-1e-12&&remaining*i.price>=i.minNotional-1e-8&&(i.quantity-remaining)*i.price>=i.minNotional-1e-8){state.phase='首档分批止盈';return {kind:'TREND_TP',quantity:remaining,reason:'首档盈利目标达成，分批兑现'};}
   state.splitSkipped=true;
  }
 }
 if((firstDone||state.splitSkipped)&&ready&&!strong&&state.weakSince!==undefined&&i.now-state.weakSince>=p.weakConfirmMs&&state.netR>=p.firstTargetR){state.phase='趋势转弱退出';return {kind:'TREND_EXIT',quantity:i.quantity,reason:'趋势持续转弱，退出余仓'};}
 state.phase=state.splitSkipped?'小仓全仓跟踪':firstDone?'余仓趋势跟踪':strong?'趋势延续持有':'盈利观察';
 return null;
}
