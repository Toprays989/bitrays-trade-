import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultTrendExitSettings,parseTrendExitSettings,trendExitDecision} from '../lib/trend-scale-exit.ts';
import {quickExitPolicy,QUICK_TREND_MODEL} from '../lib/quick-three-minute.ts';
import {buildStrategyDeskPlan,parseLiveStrategyPolicy} from '../lib/strategy-live-policy.ts';
import {nextTicket,settle} from '../lib/desk-plan.ts';
import {runQuickPaperPipeline,parseStrategyRiskPolicy} from '../lib/strategy-paper-pipeline.ts';
import {runPaperCycle} from '../lib/paper-engine.ts';
import {executePaper} from '../lib/paper-ledger.ts';
import {updateStrategySymbols} from '../lib/strategy-execution-binding.ts';
import {tradingFixture} from './helpers/trading-db.mjs';
const clock=Math.floor(Date.now()/3600000)*3600000+600000;
function input(patch={}){return {direction:'LONG',entryPrice:100,price:101.5,quantity:10,originalQuantity:10,structurePrice:98,hardStopPrice:99,openedAt:clock-200000,now:clock,settings:{...defaultTrendExitSettings(),exitFeeBps:0,slippageBps:0},costs:{known:true,entryFeesUsdt:0,fundingUsdt:0,quantity:10,observedAt:clock},step:1,minimum:1,minNotional:5,...patch};}
function warmed(patch={},state={}){let action;for(let t=0;t<=30000;t+=5000)action=trendExitDecision(input({...patch,now:clock+t}),state);return {action,state};}

test('trend settings reject invalid targets and preserve explicit legacy policies',()=>{
 assert.throws(()=>parseTrendExitSettings({...defaultTrendExitSettings(),firstClosePercent:100}));
 assert.throws(()=>parseTrendExitSettings({...defaultTrendExitSettings(),finalTargetR:1}));
 assert.equal(quickExitPolicy(98).trend,undefined);
 assert.equal(quickExitPolicy(98,defaultTrendExitSettings()).trend.mode,'TREND_SCALE_OUT');
});
test('first tranche waits for R and trend samples rather than any positive net',()=>{
 assert.equal(warmed({price:100.1}).action,null);
 const {action,state}=warmed();assert.equal(action.kind,'TREND_TP');assert.equal(action.quantity,5);assert.equal(state.firstFilledQuantity,undefined);
 // Submission does not advance the tranche; only reconciled fills do.
 state.firstFilledQuantity=2;
 assert.equal(trendExitDecision(input({now:clock+35000,quantity:8,costs:{...input().costs,quantity:8}}),state).quantity,3);
});
test('short exits are direction aware and the remainder follows the trend',()=>{
 const {action,state}=warmed({direction:'SHORT',price:98.5,structurePrice:102,hardStopPrice:101});assert.equal(action.quantity,5);
 state.firstFilledQuantity=5;
 assert.equal(trendExitDecision(input({direction:'SHORT',price:98,structurePrice:102,hardStopPrice:101,quantity:5,costs:{...input().costs,quantity:5},now:clock+35000}),state),null);
 assert.equal(trendExitDecision(input({direction:'SHORT',price:97,structurePrice:102,hardStopPrice:101,quantity:5,costs:{...input().costs,quantity:5},now:clock+40000}),state).kind,'TREND_EXIT');
});
test('dust split switches to whole-position following without increasing quantity',()=>{
 const {action,state}=warmed({quantity:1,originalQuantity:1,costs:{...input().costs,quantity:1}});
 assert.equal(state.splitSkipped,true);assert.equal(action,null);assert.equal(trendExitDecision(input({quantity:1,originalQuantity:1,costs:{...input().costs,quantity:1},now:clock+40000}),state).quantity,1); // confirmed flat trend, full profitable exit
});
test('fees block discretionary exits while structure and armed floors survive stale costs',()=>{
 const {state}=warmed();const floor=state.protectPrice;assert.ok(floor>100);
 assert.equal(trendExitDecision(input({now:clock+35000,price:102,costs:undefined}),state),null);
 assert.equal(trendExitDecision(input({now:clock+40000,price:floor-.01,costs:undefined}),state).kind,'TREND_EXIT');
 assert.equal(trendExitDecision(input({price:97,costs:undefined}),{}).kind,'STRUCTURE_INVALID');
 assert.equal(trendExitDecision(input({price:98.5,costs:undefined}),{}).kind,'STOP');
});
test('profit floor ratchets and sample outages cannot invent a weak trend',()=>{
 const {state}=warmed();const old=state.protectPrice;
 trendExitDecision(input({price:102,now:clock+35000}),state);assert.ok(state.protectPrice>old);const peak=state.protectPrice;
 trendExitDecision(input({price:101.9,now:clock+40000}),state);assert.equal(state.protectPrice,peak);
 state.firstFilledQuantity=5;
 assert.equal(trendExitDecision(input({price:101.9,now:clock+65000}),state),null);assert.equal(state.samples.length,1);assert.equal(state.weakSince,undefined);
});
test('pending partial entry suppresses profit actions but retains immediate structural exit',()=>{
 const {action}=warmed({allowProfit:false});assert.equal(action,null);
 assert.equal(warmed({allowProfit:false,price:97}).action.kind,'STRUCTURE_INVALID');
});

test('LIVE simulated DESK reconciles partial tranche cancellation, reloads and exits the remainder exactly once',()=>{
 const real=Date.now;Date.now=()=>clock;try{
 const policy=parseLiveStrategyPolicy({maxPositions:2,orderNotionalUsdt:1000,maxGrossNotionalUsdt:2000,allowedSymbols:['AAAUSDT'],holdMs:900000,model:QUICK_TREND_MODEL,stopLossPercent:1,leverage:1,exitSettings:input().settings});
 const rule={symbol:'AAAUSDT',price:100,high:102,low:98,step:1,tick:.01,minimum:1,notional:5,time:clock};
 const {plan:p,state:s}=buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'trend-test-live',accountId:'account',credentialId:1,policy,rule,signalAt:clock,now:clock,signal:{symbol:'AAAUSDT',direction:'LONG',structurePrice:98}});
 s.ticket=nextTicket(p,s,rule,clock);settle(p,s,rule,10,100,'FILLED');s.strategyOpenedAt=clock-200000;s.strategyCosts=input().costs;
 for(let t=0;t<=30000;t+=5000){const ticket=nextTicket(p,s,{...rule,price:101.5,time:clock+t},clock+t);if(ticket)s.ticket=ticket;}
 assert.equal(s.ticket.key,'TREND_TP');settle(p,s,rule,2,101.5,'CANCELED');assert.equal(s.leg.left,8);assert.equal(s.trendExitState.firstFilledQuantity,2);
 const saved=JSON.parse(JSON.stringify(s));saved.strategyCosts={...input().costs,quantity:8};saved.ticket=nextTicket(p,saved,{...rule,price:101.5,time:clock+35000},clock+35000);assert.equal(saved.ticket.size,3);settle(p,saved,rule,3,101.5,'FILLED');assert.equal(saved.leg.left,5);
 saved.strategyCosts={...input().costs,quantity:5};saved.ticket=nextTicket(p,saved,{...rule,price:103.1,time:clock+40000},clock+40000);assert.equal(saved.ticket.key,'TREND_EXIT');settle(p,saved,rule,5,103.1,'FILLED');assert.equal(saved.done,true);assert.equal(saved.leg,undefined);assert.equal(nextTicket(p,saved,{...rule,time:clock+45000},clock+45000),undefined);
 }finally{Date.now=real;}
});

test('PAPER complete two-stage cycle remains protected while paused, settles all fees and never calls a live transport',async()=>{
 const f=tradingFixture(),real=Date.now,base=clock;let time=base;Date.now=()=>time;
 try{
  f.sql.exec('UPDATE paper_accounts SET balance_usdt=10000,available_balance_usdt=10000,ledger_opening_balance_usdt=10000,max_entry_notional_usdt=2000,max_gross_notional_usdt=5000');
  const policy=parseStrategyRiskPolicy({...f.policy,model:QUICK_TREND_MODEL,orderNotionalUsdt:1000,maxGrossNotionalUsdt:2000,stopLossPercent:1,exitSettings:input().settings});
  const binding=f.bind(1,{policy_json:JSON.stringify(policy)}),I=900000,b=Math.floor(base/I)*I;
  const row={symbol:'AAAUSDT',price:100,time:base,rule:{quantityStep:1,minOrderQty:1,minNotionalUsdt:5},candles:[0,1,2].map(i=>({openTime:b-(3-i)*I,closeTime:b-(2-i)*I-1,open:99,close:100,high:102,low:98}))};
  await runQuickPaperPipeline(f.db,binding,[row],base);assert.equal(f.sql.prepare('SELECT quantity FROM paper_positions').get().quantity,10);
  f.sql.exec(`UPDATE paper_positions SET opened_at=${base-200000}; UPDATE strategy_execution_bindings SET enabled=0`);
  for(let t=0;t<=30000;t+=5000){time=base+t;await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',101.6]]));}
  let p=f.sql.prepare('SELECT * FROM paper_positions').get();assert.equal(p.status,'OPEN');assert.equal(p.quantity,5);assert.equal(JSON.parse(p.management_state_json).firstFilledQuantity,5);
  time+=5000;await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',103.5]]));p=f.sql.prepare('SELECT * FROM paper_positions').get();assert.equal(p.status,'CLOSED');assert.equal(p.quantity,0);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_fills').get().n,3);
  const total=f.sql.prepare('SELECT SUM(realized_pnl_usdt-fee_usdt) net FROM paper_orders').get().net;
  assert.ok(Math.abs(f.sql.prepare('SELECT balance_usdt FROM paper_accounts').get().balance_usdt-10000-total)<1e-8);
  await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',104]]));assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_fills').get().n,3);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_events').get().n,0);
  time=base+900000;const boundary=Math.floor(time/900000)*900000;
  f.sql.exec('UPDATE strategy_execution_bindings SET enabled=1,revision=2');
  const next={...row,time,candles:row.candles.map((c,i)=>({...c,openTime:boundary-(3-i)*900000,closeTime:boundary-(2-i)*900000-1}))};
  const reopened=await runQuickPaperPipeline(f.db,{...binding,revision:2},[next],time);
  assert.equal(reopened.decisions[0].outcome,'FILLED');assert.equal(f.sql.prepare(`SELECT count(*) n FROM paper_positions WHERE status='OPEN'`).get().n,1);

 }finally{Date.now=real;f.sql.close();}
});

test('hot symbol update preserves all limits and frozen held rules, invalidates stale entry revisions',async()=>{
 const f=tradingFixture();try{
  f.sql.exec('UPDATE paper_accounts SET balance_usdt=10000,available_balance_usdt=10000,ledger_opening_balance_usdt=10000,max_entry_notional_usdt=2000,max_gross_notional_usdt=5000');
  const policy=parseStrategyRiskPolicy({...f.policy,model:QUICK_TREND_MODEL});f.bind(1,{policy_json:JSON.stringify(policy)});
  await executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'AAAUSDT',direction:'LONG',quantity:1,price:10,requestId:'HOT-INITIAL-ENTRY',strategyId:1,configVersion:1,bindingRevision:1,managerKey:'STRATEGY:1',exitPolicy:quickExitPolicy(8)});
  const frozen=f.sql.prepare('SELECT exit_policy_json FROM paper_positions').get().exit_policy_json;
  await updateStrategySymbols(f.db,{owner:'owner',strategyId:1,expectedRevision:1,symbols:['SOLUSDT','AAVEUSDT']});
  const b=f.sql.prepare('SELECT * FROM strategy_execution_bindings').get();assert.equal(b.enabled,1);assert.equal(b.revision,2);
  assert.equal(f.sql.prepare('SELECT exit_policy_json FROM paper_positions').get().exit_policy_json,frozen);
  await assert.rejects(executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'BBBUSDT',direction:'LONG',quantity:1,price:10,requestId:'HOT-STALE-ENTRY',strategyId:1,configVersion:1,bindingRevision:1,managerKey:'STRATEGY:1'}),/绑定/);
assert.deepEqual(JSON.parse(b.policy_json),{...policy,allowedSymbols:['AAVEUSDT','SOLUSDT']});
  await assert.rejects(updateStrategySymbols(f.db,{owner:'owner',strategyId:1,expectedRevision:1,symbols:['BTCUSDT']}),/修改/);
  await assert.rejects(updateStrategySymbols(f.db,{owner:'owner',strategyId:1,expectedRevision:2,symbols:[]}),/品种/);
 }finally{f.sql.close();}
});

test('fee recovery measures first accepted evaluation and preserves protection during the wait',()=>{
 const s={},unknown={...input().costs,known:false,waitReason:'资金费账单待发布'};
 trendExitDecision(input({costs:unknown}),s);
 assert.equal(s.costWaitReason,unknown.waitReason);
 assert.equal(trendExitDecision(input({costs:unknown,price:98.5}),s).kind,'STOP');
 const ready={...input().costs,publishedAt:clock+1100};
 trendExitDecision(input({now:clock+1200,costs:{...ready,quantity:9}}),s);
 assert.equal(s.costWaitingSince,clock);
 assert.equal(s.costCheck,undefined);
 trendExitDecision(input({now:clock+1300,costs:ready}),s);
 assert.equal(s.costRecovery.evaluatedAt-ready.publishedAt,200);
 assert.equal(s.costRecovery.waitingSince,clock);
 assert.equal(s.costWaitingSince,undefined);
 trendExitDecision(input({now:clock+2400,costs:ready}),s);
 assert.equal(s.costCheck.evaluatedAt,clock+1300);
});
