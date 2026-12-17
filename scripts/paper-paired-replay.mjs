import {PaperLimitStudy} from "./paper-limit-study.mjs";
import {LongBreakStudy} from "./paper-long-break-study.mjs";
const limitStudy=new PaperLimitStudy();
const longBreakStudy=new LongBreakStudy();
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {quickTrendSignal,quickExitPolicy,quickExitReason} from '../lib/quick-three-minute.ts';
import {trendExitDecision} from '../lib/trend-scale-exit.ts';
import {strategyEntryQuantity} from '../lib/strategy-order-sizing.ts';
import {paperTransition} from '../lib/paper-execution-model.ts';
import {createInterface} from 'node:readline';
import path from 'node:path';

const [directory, output] = process.argv.slice(2);
const files = fs.readdirSync(directory).filter(name => /^ticks-\d+-[\w-]+\.jsonl$/.test(name)).sort();
async function* readRecords() {
  for (const file of files) {
    const stream = fs.createReadStream(path.join(directory, file));
    const lines = createInterface({input: stream, crlfDelay: Infinity});
    let previous;
    for await (const line of lines) {
      if (previous !== undefined) yield JSON.parse(previous);
      previous = line;
    }
    // A killed writer can leave an incomplete final record.
    if (previous) {
      let last;
      try { last = JSON.parse(previous); } catch { continue; }
      yield last;
    }
  }
}
const records = readRecords();
const {value: header} = await records.next();
assert(header?.header);
const {policy:p,b,rules}=header, rate=5, slip=.0005, opposite=s=>s==='LONG'?'SHORT':'LONG';
const marks=new Map(),candles=new Map(),signals=new Set(), ruleMap=new Map(rules.map(x=>[x.symbol,{quantityStep:x.quantity_step,minOrderQty:x.min_order_qty,minNotionalUsdt:x.min_notional_usdt}]));
function book(mode){return {mode,cash:b.equity,peak:b.equity,maxMargin:0,fees:0,gross:0,positions:new Map(),seen:new Set(),denied:new Set(),feesByTrade:new Map(),fills:[],openOrders:new Map(),curve:[]};}
const books=['FULL_NET','TREND_SCALE_OUT'].map(book);
// Separate wallets for single-variable experiments. Keep both original wallets intact.
const experiments=[
  {...book('TREND_SCALE_OUT'),variant:'BOX_MARKET_25',entryFraction:.25},
  {...book('TREND_SCALE_OUT'),variant:'BOX_MARKET_50',entryFraction:.5},
  {...book('TREND_SCALE_OUT'),variant:'BOX_MARKET_50_BTC_SHORT',entryFraction:.5,btcShortWait:new Map()},
  {...book('TREND_SCALE_OUT'),variant:'BTC_SHORT_REJECTION_1M',entryFraction:.5,btcShortWait:new Map(),waitMinute:new Map()},
  {...book('TREND_SCALE_OUT'),variant:'BOX_MARKET_50_STOP_075',entryFraction:.5,stopFactor:.75},
  {...book('TREND_SCALE_OUT'),variant:'HARD_STOP_075',stopFactor:.75},
];
// Freeze the forward boundary after inspecting the initial historical comparison.
const forwardStart=Date.parse("2026-12-17T02:14:04.122Z");
const allBooks=[...books,...experiments];
for(const a of allBooks){a.eligible=new Set();a.maxDrawdown=0;}

function account(a){let gross=0,u=0,res=0;const syms=new Set();for(const x of a.positions.values()){gross+=x.left*x.entry;u+=x.sign*x.left*((marks.get(x.sym)?.price??x.entry)-x.entry);syms.add(x.sym);}for(const o of a.openOrders.values())if(o.open){res+=o.reserve;syms.add(o.sym);}
 return {gross,margin:gross/p.leverage,equity:a.cash+u,avail:a.cash+u-gross/p.leverage-res,res,syms};}
const quarterHistory=new Map();
const btcStrength={};
function updateStrength(bars,now){
 for(const bar of [...bars].sort((a,b)=>a.openTime-b.openTime)){
   if(bar.closed===false || bar.closeTime>=now || bar.openTime%900000 || bar.closeTime!==bar.openTime+899999 || ![bar.high,bar.low,bar.close].every(v=>Number.isFinite(v)&&v>0))continue;
   const s=btcStrength,prev=s.bar;
   if(prev && prev.openTime>=bar.openTime)continue;
   if(!prev || bar.openTime!==prev.openTime+900000){
     Object.assign(s,{bar,n:0,tr:0,plus:0,minus:0,dx:0,adx:null,value:null});continue;
   }
   const up=bar.high-prev.high,down=prev.low-bar.low,decay=s.n>=14?13/14:1;
   s.tr=s.tr*decay+Math.max(bar.high,prev.close)-Math.min(bar.low,prev.close);
   s.plus=s.plus*decay+(up>down&&up>0?up:0);
   s.minus=s.minus*decay+(down>up&&down>0?down:0);
   s.bar=bar;s.n++;
   if(s.n<14)continue;
   const plus=s.tr?100*s.plus/s.tr:0,minus=s.tr?100*s.minus/s.tr:0;
   const dx=plus+minus?100*Math.abs(plus-minus)/(plus+minus):0;
   if(s.n<=27)s.dx+=dx;
   if(s.n>=27)s.adx=s.n===27?s.dx/14:(13*s.adx+dx)/14;
   s.value={plus,minus,adx:s.adx};
 }
}
function retainClosedQuarters(symbol,bars,now){
  const history=quarterHistory.get(symbol)??new Map();
  quarterHistory.set(symbol,history);
  const hour=Math.floor(now/3600000)*3600000;
  for(const t of history.keys())if(t<hour-4*3600000)history.delete(t);
  for(const bar of bars){
    if(bar.closed!==false && bar.openTime>=hour-4*3600000 && bar.closeTime<now &&
      bar.openTime%900000===0 && bar.closeTime===bar.openTime+899999 &&
      Number.isFinite(bar.open)&&bar.open>0&&Number.isFinite(bar.close)&&bar.close>0)
      history.set(bar.openTime,bar);
  }
}
function hourlyContext(symbol,now,side){
  const end=Math.floor(now/3600000)*3600000;
  const history=quarterHistory.get(symbol);
  const bars=Array.from({length:12},(_,i)=>history?.get(end-10800000+i*900000));
  if(bars.some(bar=>!bar))return 'UNKNOWN';
  const closes=[bars[3].close,bars[7].close,bars[11].close];
  const up=closes[0]<closes[1]&&closes[1]<closes[2]&&closes[2]>bars[0].open;
  const down=closes[0]>closes[1]&&closes[1]>closes[2]&&closes[2]<bars[0].open;
  if(!up&&!down)return 'MIXED';
  return (up===(side==='LONG'))?'ALIGNED':'OPPOSED';
}
function marketRegime(symbol, now) {
  const end = Math.floor(now / 900000) * 900000;
  const history = quarterHistory.get(symbol);
  const bars = Array.from({length:12}, (_,i) => history?.get(end-(12-i)*900000));
  if (bars.some(b => !b || !(b.high>=Math.max(b.open,b.close) && b.low>0 && b.low<=Math.min(b.open,b.close)))) return 'UNKNOWN';
  function movement(window) {
    let previous = window[0].open, path = 0, ranges = 0;
    for (const b of window) {
      path += Math.abs(b.close-previous);
      ranges += Math.max(b.high, previous)-Math.min(b.low, previous);
      previous = b.close;
    }
    const drift = previous-window[0].open;
    return {direction:drift>0?'UP':'DOWN', efficiency:path?Math.abs(drift)/path:0,
      distance:ranges?Math.abs(drift)*window.length/ranges:0};
  }
  const whole = movement(bars), recent = movement(bars.slice(-4));
  const sustained = whole.efficiency>=0.65 && whole.distance>=2;
  const phase = recent.efficiency>=0.75 && recent.distance>=1.25;
  if (phase && (!sustained || recent.direction!==whole.direction)) return 'PHASE_'+recent.direction;
  if (sustained) return 'TREND_'+whole.direction;
  if (whole.efficiency>=0.2 && whole.distance>=1) return 'RANGE_'+whole.direction;
  return 'RANGE';
}
function shortWaitReason(signal,hourly,regime){
  if(!signal || hourly==='UNKNOWN' || regime==='UNKNOWN')return 'MISSING_CONFIRMATION';
  if(signal!=='SHORT')return 'BTC_45M_NOT_DOWN';
  if(hourly!=='ALIGNED')return 'BTC_HOURLY_NOT_DOWN';
  if(!['TREND_DOWN','PHASE_DOWN','RANGE_DOWN'].includes(regime))return 'BTC_REGIME_NOT_DOWN';
  return null;
}
const graceStart=Date.parse('2026-12-17T05:26:09Z');
const graceTrades=new Map(), missingGraceContext=new Set(), btcCloses=new Map();
function fourHourUp(symbol,now){
  const end=Math.floor(now/900000)*900000;
  const bars=Array.from({length:16},(_,i)=>quarterHistory.get(symbol)?.get(end-(16-i)*900000));
  if(bars.some(b=>!b||!(b.high>=Math.max(b.open,b.close)&&b.low>0&&b.low<=Math.min(b.open,b.close))))return null;
  const bounds=part=>[Math.max(...part.map(b=>b.high)),Math.min(...part.map(b=>b.low))];
  const [h1,l1]=bounds(bars.slice(0,8)),[h2,l2]=bounds(bars.slice(8));
  return h2>h1&&l2>l1;
}
function btcWeak(now){
  const end=Math.floor(now/60000)*60000;
  const values=[3,2,1].map(i=>btcCloses.get(end-i*60000));
  if(values.some(x=>!x))return null;
  const [a,b,c]=values;
  return a>b&&b>c&&c/a-1<=-.0005;
}
function observeGrace(now,fresh){
  const btc=fresh.get('BTCUSDT');
  if(btc && btc.t<=now && btc.t%60000>=54000 && Math.floor(btc.t/60000)===Math.floor(now/60000)){
    const minute=Math.floor(now/60000)*60000;
    btcCloses.set(minute,btc.price);
    for(const t of btcCloses.keys())if(t<minute-180000)btcCloses.delete(t);
  }
  for(const g of graceTrades.values()){
    if(g.closed)continue;
    const x=g.position,m=fresh.get(x.sym);
    if(!m||m.t<=g.lastQuote)continue;
    const gap=m.t-g.lastQuote>10000;
    // An unseen excursion could touch the hard stop or change the fill.
    // Keep the observed path for diagnostics, but exclude it from matched P&L.
    if(gap || (g.pending && now-g.pending.at>10000))g.gapObserved=true;
    g.lastQuote=m.t;
    if(g.pending && m.t>g.pending.at){
      const {q,kind}=g.pending,price=m.price*(1-slip);
      const fill=paperTransition({quantity:x.left,entry_price:x.entry,direction:'LONG'},'SHORT',q,price,rate);
      x.realized+=fill.cashDelta;x.left=fill.left;g.pending=null;
      if(kind==='TREND_TP')x.state.firstFilledQuantity=(x.state.firstFilledQuantity??0)+q;
      if(!x.left){g.closed=true;g.net=x.realized;continue;}
    }
    if(g.pending)continue;
    const {hard,settings,rule}=g;
    let kind,quantity=x.left;
    const ac=account(books[1]);
    if((books[1].peak-ac.equity)/books[1].peak*100>=b.daily_loss_limit_percent)kind='DRAWDOWN';
    else if(m.price<=hard)kind='STOP';
    else if(x.state.protectPrice!==undefined && m.price<=x.state.protectPrice)kind='PROTECT';
    else if(g.waiting && gap)kind='DATA_GAP';
    else if(g.waiting && fourHourUp(x.sym,now)!==true)kind='SYMBOL_CONTEXT_EXIT';
    else if(g.waiting && btcWeak(now)!==false)kind='BTC_CONTEXT_EXIT';
    else if(g.waiting && now-g.start>60000)kind='TIMEOUT';
    else if(g.waiting && m.price<=x.structure){
      if(now-g.start<60000)continue;
      kind='TIMEOUT';
    }else{
      if(g.waiting){g.recovered=true;g.waiting=false;}
      const action=trendExitDecision({direction:'LONG',entryPrice:x.entry,price:m.price,quantity:x.left,originalQuantity:x.original,
        structurePrice:x.structure,hardStopPrice:hard,openedAt:x.openedAt,now,settings,
        costs:{known:true,observedAt:now,quantity:x.left,entryFeesUsdt:x.entryFee*x.left/x.original,fundingUsdt:0},
        step:rule.quantityStep,minimum:rule.minOrderQty,minNotional:rule.minNotionalUsdt},x.state);
      if(action){kind=action.kind;quantity=action.quantity;}
    }
    if(kind){g.pending={at:now,q:quantity,kind};g.reason=kind;}
  }
}
let minutes={},minuteStudyStart;
const immediate=experiments.find(a=>a.variant==='BOX_MARKET_50_BTC_SHORT');
const delayed=experiments.find(a=>a.waitMinute);
function rejectedHigh(bar,since,now){
 if(!bar)return false;
 const [start,open,high,low,close]=bar,end=start+60000;
 return start>=since && end<=now && now-end<60000 && high>Math.max(open,close) && low<=Math.min(open,close) && close<=(high+low)/2;
}
let lastAt;
let gapMs=0;
for await(const r of records){
 if(r.header){assert.equal(r.b.revision,header.b.revision);assert.deepEqual(r.policy,header.policy);candles.clear();continue;}
 if(!r.rows?.length || (lastAt && r.at<=lastAt))continue;
 if(lastAt&&r.at-lastAt>10000)gapMs+=r.at-lastAt;lastAt=r.at;if(r.ks){candles.clear();for(const [s,k] of Object.entries(r.ks)){candles.set(s,k);retainClosedQuarters(s,k,r.at);if(s==='BTCUSDT')updateStrength(k,r.at);}}
 if(r.minutes){minutes=r.minutes;if(Object.values(minutes).some(v=>v[0]+60000<=r.at && r.at-v[0]-60000<60000))minuteStudyStart??=r.at;}
 limitStudy.observe(r.at,r.quotes);
 const fresh=new Map();for(const [sym,price,t] of r.rows){if(r.at-t>5000||t>r.at+2000||!(price>0))continue;fresh.set(sym,{price,t});marks.set(sym,{price,t});}
 observeGrace(r.at,fresh);
 longBreakStudy.observe(r.at,fresh);
 for(const a of allBooks){
 for(const [key,o] of a.openOrders){const m=fresh.get(o.sym);if(!m||m.t<=o.dispatchAt)continue;
 const side=o.open?o.side:opposite(o.side),price=m.price*(side==='LONG'?1+slip:1-slip),pos=a.positions.get(key);
 if(!o.open && pos.side==='SHORT' && r.at-pos.openedAt<=180000)pos.mae3=Math.max(pos.mae3??0,(m.price/pos.entry-1)*100);
 const delta=paperTransition(o.open?undefined:{quantity:pos.left,entry_price:pos.entry,direction:pos.side},side,o.q,price,rate);
 a.cash+=delta.cashDelta;a.fees+=delta.fee;a.gross+=delta.gross;
 if(o.open){a.positions.set(key,{...o,entry:price,left:o.q,original:o.q,openedAt:r.at,entryFee:delta.fee,state:{},realized:-delta.fee});}
 else{pos.left=delta.left;pos.realized+=delta.cashDelta;if(o.reason==='TREND_TP')pos.state.firstFilledQuantity=(pos.state.firstFilledQuantity??0)+o.q;if(!pos.left)a.positions.delete(key);}
 a.fills.push({...o,fillAt:r.at,fillQuoteAt:m.t,fill:price,fee:delta.fee,gross:delta.gross,mae3:pos?.mae3??0,roundNet:!o.open&&!pos.left?pos.realized:null});a.openOrders.delete(key);
 }
 if(a===immediate||a===delayed){
   for(const x of a.positions.values()){
     const m=fresh.get(x.sym);
     if(x.side==='SHORT'&&m&&r.at-x.openedAt<=180000)
       x.mae3=Math.max(x.mae3??0,(m.price/x.entry-1)*100);
   }
 }
 const ac=account(a);a.peak=Math.max(ac.equity,a.peak);a.maxDrawdown=Math.max(a.maxDrawdown,1-ac.equity/a.peak);a.maxMargin=Math.max(a.maxMargin,ac.margin+ac.res);
 for(const [key,x] of a.positions){const m=fresh.get(x.sym);if(!m||a.openOrders.has(key))continue;
 const settings={...p.exitSettings,mode:a.mode},policy=quickExitPolicy(x.structure,settings),hard=x.entry*(1-x.sign*p.stopLossPercent*(a.stopFactor??1)/100);
 const costs={known:true,observedAt:r.at,quantity:x.left,entryFeesUsdt:x.entryFee*x.left/x.original,fundingUsdt:0};
 const rule=ruleMap.get(x.sym);let reason,q=x.left;
 if((a.peak-ac.equity)/a.peak*100>=b.daily_loss_limit_percent)reason='DRAWDOWN';
 else if(a.mode==='FULL_NET'){reason=quickExitReason({direction:x.side,entryPrice:x.entry,price:m.price,quantity:q,openedAt:x.openedAt,policy,costs,now:r.at});if(!reason&&x.sign*(m.price-hard)<=0)reason='STOP';}
 else {const action=trendExitDecision({direction:x.side,entryPrice:x.entry,price:m.price,quantity:q,originalQuantity:x.original,structurePrice:x.structure,hardStopPrice:hard,openedAt:x.openedAt,now:r.at,settings,costs,step:rule.quantityStep,minimum:rule.minOrderQty,minNotional:rule.minNotionalUsdt},x.state);if(action){reason=action.kind;q=action.quantity;}}
 if(reason==="STRUCTURE_INVALID" && a===books[1] && x.side==="LONG" && !x.state.firstFilledQuantity && m.price>hard &&
    (x.state.protectPrice===undefined||m.price>x.state.protectPrice)){
   const up=fourHourUp(x.sym,r.at),weak=btcWeak(r.at);
   if(up===null || weak===null)missingGraceContext.add(x.signal);
   if(up===true && weak===false && !graceTrades.has(x.signal))graceTrades.set(x.signal,{
     position:structuredClone(x),start:r.at,lastQuote:m.t,waiting:true,recovered:false,hard,settings,rule
   });
 }
 if(reason==="STRUCTURE_INVALID" && a===books[1] && x.side==="LONG")longBreakStudy.start(x.signal,x.sym,x.structure,hard,m.price,m.t);
 if(reason==="TREND_TP" && a===books[1])limitStudy.start("firstProfit",x.sym,x.side==="SHORT",q,r.at);
 if(reason)a.openOrders.set(key,{open:false,sym:x.sym,side:x.side,q,trigger:m.price,quoteAt:m.t,triggerAt:r.at,dispatchAt:r.at,reason,signal:x.signal});
 }
 }
 const btcMark = fresh.get('BTCUSDT');
 const btcSignal = btcMark && quickTrendSignal({
   symbol:'BTCUSDT', price:btcMark.price, time:btcMark.t,
   candles:candles.get('BTCUSDT')??[], rule:{quantityStep:0,minOrderQty:0,minNotionalUsdt:0}
 },r.at);
 for(const sym of p.allowedSymbols){const m=fresh.get(sym),rule=ruleMap.get(sym);if(!m||!rule)continue;const sig=quickTrendSignal({symbol:sym,price:m.price,time:m.t,rule,candles:candles.get(sym)??[]},r.at);if(!sig)continue;
 const id=sym+':'+sig.candleAt,key=sym+':'+sig.direction;signals.add(id);
 for(const a of allBooks){if(a.seen.has(id)||a.positions.has(key)||a.openOrders.has(key))continue;
 let q;try{q=strategyEntryQuantity(p.orderNotionalUsdt,m.price,rule,p.sizingMode,p.minimumOrderMultiplier);}catch{continue;}
 const ac=account(a),reserve=q*m.price/p.leverage*1.01;
 if(reserve+q*m.price*rate/1e4>ac.avail*(1-b.reserve_percent/100)||ac.gross+ac.res*p.leverage+q*m.price>p.maxGrossNotionalUsdt||(!ac.syms.has(sym)&&ac.syms.size>=p.maxPositions)||reserve>Math.min(ac.equity,b.equity_limit)*b.max_symbol_margin_percent/100||(a.peak-ac.equity)/a.peak*100>=b.daily_loss_limit_percent){a.denied.add(id);continue;}
 a.eligible.add(id);
 const bars=(candles.get(sym)??[]).filter(c=>c.closed!==false && c.openTime<=sig.candleAt && c.openTime>=sig.candleAt-1800000);
 const box=bars.length===3?{low:Math.min(...bars.map(c=>c.low)),high:Math.max(...bars.map(c=>c.high))}:undefined;
 if(a.entryFraction){
   if(!box || !(box.high>box.low))continue;
   const location=sig.direction==="LONG"?(m.price-box.low)/(box.high-box.low):(box.high-m.price)/(box.high-box.low);
   if(location<0 || location>a.entryFraction)continue;
 }
 if(a.btcShortWait && sig.direction==='SHORT'){
   const reason=shortWaitReason(btcSignal?.direction,hourlyContext('BTCUSDT',r.at,'SHORT'),marketRegime('BTCUSDT',r.at));
   if(reason){a.btcShortWait.set(id,reason);continue;}
 }
 if(minuteStudyStart && a.waitMinute && sig.direction==='SHORT'){
   // Admit only a signal actually submitted by A, while it is still eligible.
   if(!immediate.seen.has(id))continue;
   const since=a.waitMinute.get(id)??r.at;
   a.waitMinute.set(id,since);
   if(!rejectedHigh(minutes[sym],since,r.at))continue;
 }
 if(a===books[1]){
   limitStudy.start("entry",sym,sig.direction==="LONG",q,r.at,sig.structurePrice,box,id);
 }
 a.seen.add(id);a.openOrders.set(key,{open:true,sym,side:sig.direction,sign:sig.direction==='LONG'?1:-1,q,reserve,quoteAt:m.t,dispatchAt:r.at,signal:id,btcDmi15m:btcStrength.bar?.openTime===Math.floor(r.at/900000)*900000-900000?btcStrength.value:null,regime:marketRegime(sym,r.at),btcRegime:marketRegime('BTCUSDT',r.at),hourlyContext:hourlyContext(sym,r.at,sig.direction),btcHourlyContext:hourlyContext('BTCUSDT',r.at,sig.direction),btcAlignment:btcSignal?(sig.direction===btcSignal.direction?"ALIGNED":"OPPOSED"):"UNKNOWN",structure:sig.structurePrice});
 }}
}
function directionalResults(fills) {
  return Object.fromEntries(["LONG","SHORT"].map(side=>{
    const rows=fills.filter(f=>f.side===side);
    const entries=rows.filter(f=>f.open).length;
    const closed=rows.filter(f=>f.roundNet!=null);
    const wins=closed.filter(f=>f.roundNet>0).length;
    return [side,{entries,closed:closed.length,remaining:entries-closed.length,wins,
      closedNet:closed.reduce((sum,f)=>sum+f.roundNet,0)}];
  }));
}
function forwardResults(fills){
  const entries=new Set(fills.filter(f=>f.open && f.dispatchAt>forwardStart).map(f=>f.signal));
  const closed=fills.filter(f=>entries.has(f.signal) && f.roundNet!=null);
  return {start:forwardStart,entries:entries.size,closed:closed.length,
    closedNet:closed.reduce((total,f)=>total+f.roundNet,0)};
}
const report=allBooks.map(a=>{const ac=account(a);assert(Math.abs((a.cash-b.equity)-(a.gross-a.fees))<1e-8);const exits=a.fills.filter(x=>!x.open);const closeCost=[...a.positions.values()].reduce((v,x)=>v+x.left*marks.get(x.sym).price*(slip+rate/1e4),0);
const contextGroups = (field,labels=['ALIGNED','OPPOSED','MIXED','UNKNOWN']) => {
  const groups = {};
  for (const label of labels) {
    const ids = new Set(a.fills.filter(f => f.open && f[field] === label).map(f => f.signal));
    groups[label] = directionalResults(a.fills.filter(f => ids.has(f.signal)));
  }
  return groups;
};
const regimes=['TREND_UP','TREND_DOWN','PHASE_UP','PHASE_DOWN','RANGE_UP','RANGE_DOWN','RANGE','UNKNOWN'];
const shortGate=a.btcShortWait?{waited:a.btcShortWait.size,laterSubmitted:0,neverSubmitted:{}}:undefined;
if(shortGate){
  for(const [id,reason] of a.btcShortWait){
    if(a.seen.has(id))shortGate.laterSubmitted++;
    else shortGate.neverSubmitted[reason]=(shortGate.neverSubmitted[reason]??0)+1;
  }
}
return {shortGate,regime:contextGroups('regime',regimes),btcRegime:contextGroups('btcRegime',regimes),hourly:contextGroups('hourlyContext'),btcHourly:contextGroups('btcHourlyContext'),bySide:directionalResults(a.fills),forward:forwardResults(a.fills),mode:a.mode,variant:a.variant??a.mode,eligibleSignals:a.eligible.size,missedEligible:[...a.eligible].filter(id=>!a.seen.has(id)).length,maxDrawdownPercent:a.maxDrawdown*100,netLiqReturnPercent:(ac.equity-b.equity-closeCost)/b.equity*100,signals:signals.size,entries:a.fills.length-exits.length,closed:exits.filter(x=>x.roundNet!==null).length,partials:exits.filter(x=>x.reason==='TREND_TP').length,remaining:a.positions.size,missedBudget:[...a.denied].filter(x=>!a.seen.has(x)).length,fees:a.fees,maxMargin:a.maxMargin,margin:ac.margin,netLiq:ac.equity-b.equity-closeCost,cashChange:a.cash-b.equity,closedNet:exits.reduce((sum,x)=>sum+(x.roundNet??0),0),grossRealized:a.gross,peakMargin:a.maxMargin,openNotional:ac.gross,pending:a.openOrders.size,worst:exits.filter(x=>x.roundNet!==null).sort((a,b)=>a.roundNet-b.roundNet).slice(0,3),fills:a.fills};});
function compareEntries(side, since) {
  const variants = ['TREND_SCALE_OUT','BOX_MARKET_50','HARD_STOP_075','BOX_MARKET_50_STOP_075'];
  const runs = variants.map(name => {
    const wallet = allBooks.find(a => (a.variant ?? a.mode) === name);
    return {
      name,
      entries: new Map(wallet.fills.filter(f => f.open && f.side === side).map(f => [f.signal,f])),
      closed: new Map(wallet.fills.filter(f => f.side === side && f.roundNet != null).map(f => [f.signal,f.roundNet])),
    };
  });
  const cohort = [...runs[0].entries.values()].filter(f => f.dispatchAt >= since).map(f => f.signal);
  const shared = cohort.filter(id => runs.every(r => r.closed.has(id)));
  const totals = runs.map(r => {
    const entering = cohort.filter(id => r.entries.has(id));
    const finished = entering.filter(id => r.closed.has(id));
    return {name:r.name, entered:entering.length, unfilled:cohort.length-entering.length,
      stillOpen:entering.length-finished.length, closed:finished.length,
      pairedClosedNet:shared.reduce((sum,id) => sum+r.closed.get(id),0)};
  });
  function compare(i,j,matchFill) {
    const a=runs[i], b=runs[j];
    const ids=cohort.filter(id => {
      if (!a.closed.has(id) || !b.closed.has(id)) return false;
      const x=a.entries.get(id), y=b.entries.get(id);
      return !matchFill || (x.fillAt===y.fillAt && x.fill===y.fill && x.q===y.q);
    });
    return {a:a.name,b:b.name,count:ids.length,netA:ids.reduce((s,id)=>s+a.closed.get(id),0),
      netB:ids.reduce((s,id)=>s+b.closed.get(id),0)};
  }
  return {originalEntries:cohort.length,allFourClosed:shared.length,totals,
    entry:compare(0,1,false),originalStop:compare(0,2,true),halfBoxStop:compare(1,3,true)};
}
const comparisons=Object.fromEntries(['LONG','SHORT'].map(side=>[side,{
  historical:compareEntries(side,0),forward:compareEntries(side,forwardStart)
}]));
const shortEntries = wallet => new Map(wallet.fills.filter(f=>f.open && f.side==='SHORT' && f.dispatchAt>=minuteStudyStart).map(f=>[f.signal,f]));
const baselineEntries=shortEntries(immediate), delayedEntries=shortEntries(delayed);
const paired=[...baselineEntries.keys()].filter(id=>delayedEntries.has(id));
function outcomes(wallet,ids){
 const cohort=new Set(ids);
 const exits=wallet.fills.filter(f=>!f.open && cohort.has(f.signal));
 const closed=exits.filter(f=>f.roundNet!=null);
 const first=new Map();
 for(const fill of exits)if(!first.has(fill.signal))first.set(fill.signal,fill.reason);
 return {closed:closed.length,net:closed.reduce((s,f)=>s+f.roundNet,0),
   stoppedFirst:closed.filter(f=>['STOP','STRUCTURE_INVALID'].includes(first.get(f.signal))).length,
   meanSampledMae3Percent:closed.length?closed.reduce((s,f)=>s+f.mae3,0)/closed.length:null};
}
const closedIds = wallet => new Set(wallet.fills.filter(f=>f.roundNet!=null).map(f=>f.signal));
const acIds=closedIds(immediate),bcIds=closedIds(delayed);
const pairedClosed=paired.filter(id=>acIds.has(id)&&bcIds.has(id));
const expired=[...baselineEntries.keys()].filter(id=>!delayed.seen.has(id)&&lastAt>=Number(id.split(':').at(-1))+1800000);
const expiredWaiting=expired.filter(id=>delayed.waitMinute.has(id));
const minuteComparison={start:minuteStudyStart??null,baseEntries:baselineEntries.size,delayedEntries:delayedEntries.size,
 pairedClosed:pairedClosed.length,baseline:outcomes(immediate,pairedClosed),delayed:outcomes(delayed,pairedClosed),
 expiredUnfilled:expired.length,expiredAfterWaiting:expiredWaiting.length,missedWinners:immediate.fills.filter(f=>expiredWaiting.includes(f.signal)&&f.roundNet>0).length};
const baselineNet=new Map(books[1].fills.filter(f=>f.roundNet!=null).map(f=>[f.signal,f.roundNet]));
function graceSummary(since){
 const samples=[...graceTrades].filter(([,g])=>g.start>=since);
 const complete=samples.filter(([id,g])=>g.closed&&baselineNet.has(id));
 const gaps=samples.filter(([,g])=>g.gapObserved);
 const pairs=complete.filter(([,g])=>!g.gapObserved).map(([id,g])=>({
   signal:id,recovered:g.recovered,reason:g.reason,original:baselineNet.get(id),delayed:g.net,delta:g.net-baselineNet.get(id)
 }));
 function outcomes(rows){
   return {count:rows.length,delta:rows.reduce((sum,p)=>sum+p.delta,0),
     worse:rows.filter(p=>p.delta<0).length,worstExtraLoss:rows.reduce((worst,p)=>Math.max(worst,-p.delta),0)};
 }
 return {eligible:samples.length,recovered:samples.filter(([,g])=>g.recovered&&!g.gapObserved).length,
   closed:pairs.length,pending:samples.length-complete.length,gapObserved:gaps.length,
   excludedClosed:complete.length-pairs.length,...outcomes(pairs),afterRecovery:outcomes(pairs.filter(p=>p.recovered)),
   withoutRecovery:outcomes(pairs.filter(p=>!p.recovered)),pairs};
}
const longGrace={forwardStart:graceStart,missingContextSignals:missingGraceContext.size,
 historical:graceSummary(0),forward:graceSummary(graceStart)};
fs.writeFileSync(output+'.tmp',JSON.stringify({longGrace,minuteComparison,comparisons,start:header.start,end:lastAt,gapMs,longBreakStudy:longBreakStudy.results,boxMatchedExitNet:limitStudy.boxSettlement(books[1].fills,rate),limitStudy:Object.fromEntries(limitStudy.groups),books:report.slice(0,2),experiments:report.slice(2),initialEquity:b.equity},null,2));
console.log(JSON.stringify(report.map(({fills,worst,...x})=>x)));

fs.renameSync(output+'.tmp',output);
