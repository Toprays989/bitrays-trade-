import {defaultTrendExitSettings} from '../lib/trend-scale-exit.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {quickTrendSignal,quickExitPolicy,quickExitReason,QUICK_TREND_MODEL,FIFTEEN_MINUTES as I} from '../lib/quick-three-minute.ts';
import {StrategyKlineCache} from '../deploy/strategy-kline-cache.mjs';
import {tradingFixture} from './helpers/trading-db.mjs';
import {runQuickPaperPipeline,parseStrategyRiskPolicy} from '../lib/strategy-paper-pipeline.ts';
import {runPaperCycle} from '../lib/paper-engine.ts';
import {buildStrategyDeskPlan,parseLiveStrategyPolicy} from '../lib/strategy-live-policy.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import {nextTicket,settle} from '../lib/desk-plan.ts';
import {quickPositionCosts} from '../lib/quick-strategy-costs.ts';
import {decideManagedExit} from '../lib/unified-trading-policy.ts';
import {spawnSync} from 'node:child_process';

const boundary=Math.floor(Date.now()/I)*I,now=boundary+30000;
function market(direction='LONG',symbol='AAAUSDT',time=now){
 const b=Math.floor(time/I)*I;
 return {symbol,price:10,time,rule:{quantityStep:1,minOrderQty:1,minNotionalUsdt:5},candles:[0,1,2].map(i=>({openTime:b-(3-i)*I,closeTime:b-(2-i)*I-1,open:direction==='LONG'?9:11,close:10,high:12,low:8}))};
}
function fixture(){const f=tradingFixture();const policy=parseStrategyRiskPolicy({...f.policy,model:QUICK_TREND_MODEL,holdMs:900000});return {...f,policy,binding:f.bind(1,{policy_json:JSON.stringify(policy)})};}

test('quick entry uses exactly the latest three closed 15m candles and supports both directions',()=>{
 assert.equal(quickTrendSignal(market(),now).direction,'LONG');
 assert.equal(quickTrendSignal(market('SHORT'),now).direction,'SHORT');
 const row=market();row.candles.push({openTime:boundary,closeTime:boundary+I-1,open:100,close:1,high:100,low:1});
 assert.equal(quickTrendSignal(row,now).direction,'LONG');
 for(const broken of [{...row,time:now-6000},{...row,candles:row.candles.slice(1)},{...row,candles:row.candles.map((c,i)=>i===1?{...c,openTime:c.openTime-1}:c)}])assert.equal(quickTrendSignal(broken,now),null);
});

test('flat trend, incomplete candles and already invalid structure do not create a quick signal',()=>{
 const row=market();row.candles[0].open=10;assert.equal(quickTrendSignal(row,now),null);
 assert.equal(quickTrendSignal({...market(),price:7},now),null);
 assert.equal(quickTrendSignal({...market('SHORT'),price:13},now),null);
 const incomplete=market();incomplete.candles[2].closed=false;assert.equal(quickTrendSignal(incomplete,now),null);
});

test('shared candle cache waits for WebSocket freshness, preserves live rows and bounds subscriptions',()=>{
 const c=new StrategyKlineCache();c.watch(['AAAUSDT'],now);
 const rows=market().candles.map(x=>[x.openTime,x.open,x.high,x.low,x.close,0,x.closeTime]);
 c.ingest('AAAUSDT',rows,{now});assert.equal(c.read('AAAUSDT',now).ready,false);
 c.ingest('AAAUSDT',[rows[2]],{websocket:true,closed:true,now});
 c.ingest('AAAUSDT',[[...rows[2].slice(0,4),11,0,rows[2][6]]],{now});
 assert.equal(c.read('AAAUSDT',now).candles.at(-1).close,10);assert.equal(c.read('AAAUSDT',now+10001).ready,false);
 c.watch(Array.from({length:99},(_,i)=>`S${i}USDT`),now);
 assert.throws(()=>c.watch(['EXTRAUSDT'],now),/订阅已满/);assert.equal(c.entries.size,100);
 c.prune(now+900001);assert.equal(c.entries.size,0);
});

test('actual shared proxy serves selected 15m candles and repeated scans do not repeat history REST',()=>{
 const child=spawnSync(process.execPath,['tests/helpers/quick-kline-proxy-probe.mjs'],{encoding:'utf8',timeout:15000});
 assert.equal(child.status,0,child.stderr||child.stdout);
 const line=child.stdout.split(/\r?\n/).find(l=>l.startsWith('QUICK_PROXY_PROBE='));assert.ok(line,child.stdout);
 const result=JSON.parse(line.slice('QUICK_PROXY_PROBE='.length));assert.equal(result.ready,true);assert.equal(result.closed,3);
 assert.equal(result.requests.filter(r=>r.path==='/fapi/v1/klines').length,1);
 assert.ok(result.requests.every(r=>r.method==='GET'&&['/fapi/v1/exchangeInfo','/fapi/v1/klines'].includes(r.path)));
});

test('net profit includes costs and starts after 3 minutes; 15 minutes does not force a loss exit',()=>{
 const p=quickExitPolicy(8),costs={entryFeesUsdt:.02,fundingUsdt:-.01,known:true,quantity:2,observedAt:now};
 const base={direction:'LONG',entryPrice:10,price:10.01,quantity:2,openedAt:now-180000,policy:p,costs,now};
 assert.equal(quickExitReason(base),null); // gross positive, net negative
 assert.equal(quickExitReason({...base,price:10.1}), 'STRATEGY_EXIT');
 assert.equal(quickExitReason({...base,price:10.1,openedAt:now-179999}),null);
 assert.equal(quickExitReason({...base,price:9.9,openedAt:now-1000000}),null);
 assert.equal(quickExitReason({...base,price:7.9,costs:undefined}), 'STRUCTURE_INVALID');
 assert.equal(quickExitReason({...base,direction:'SHORT',policy:quickExitPolicy(12),price:9.9}), 'STRATEGY_EXIT');
 assert.equal(quickExitReason({...base,direction:'SHORT',policy:quickExitPolicy(12),price:12.1}), 'STRUCTURE_INVALID');
 assert.equal(quickExitReason({...base,price:10.1,costs:{...costs,known:false}}),null);
 assert.equal(quickExitReason({...base,price:10.1,costs:{...costs,observedAt:now-90001}}),null);
});

test('manual selection admits a contract without volume rank and atomic replay never buys twice',async()=>{
 const f=fixture(),rows=[market('SHORT')];
 await Promise.all([runQuickPaperPipeline(f.db,f.binding,rows,now),runQuickPaperPipeline(f.db,f.binding,rows,now)]);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,1);
 const p=f.sql.prepare('SELECT * FROM paper_positions').get();assert.equal(p.direction,'SHORT');assert.equal(JSON.parse(p.exit_policy_json).structurePrice,12);
 await runQuickPaperPipeline(f.db,f.binding,[market('LONG','CCCUSDT')],now);assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,1);f.sql.close();
});

test('quick PAPER closes with fees through the independent manager, even when binding is paused',async()=>{
 const f=fixture(),row=market('SHORT','AAAUSDT',Date.now());f.policy.exitSettings={...defaultTrendExitSettings(),mode:'FULL_NET'};f.binding.policy_json=JSON.stringify(f.policy);f.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=?').run(f.binding.policy_json);
 await runQuickPaperPipeline(f.db,f.binding,[row]);
 f.sql.exec(`UPDATE paper_positions SET opened_at=${Date.now()-181000}; UPDATE strategy_execution_bindings SET enabled=0`);
 const result=await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',9.8]]));assert.equal(result.closed,1);
 const p=f.sql.prepare('SELECT * FROM paper_positions').get();assert.equal(p.status,'CLOSED');assert.equal(p.exit_reason,'STRATEGY_EXIT');
 assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_fills').get().n,2);
 assert.ok(f.sql.prepare('SELECT balance_usdt FROM paper_accounts').get().balance_usdt>1000);
 const replay=await runQuickPaperPipeline(f.db,{...f.binding,enabled:1},[{...row,price:9.7}],Date.now());assert.equal(replay.decisions[0].outcome,'DUPLICATE');f.sql.close();
});

test('PAPER loss after 15 minutes is held until unified structure protection is breached',async()=>{
 const f=fixture();await runQuickPaperPipeline(f.db,f.binding,[market('LONG','AAAUSDT',Date.now())]);
 f.sql.exec(`UPDATE paper_positions SET opened_at=${Date.now()-1000000}`);
 assert.equal((await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',9.9]]))).closed,0);
 assert.equal((await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',7.9]]))).closed,1);
 assert.equal(f.sql.prepare('SELECT exit_reason FROM paper_positions').get().exit_reason,'STRUCTURE_INVALID');f.sql.close();
});

test('LIVE quick short entry delegates to DESK and reloads partial structure exits without a second manager',async()=>{
 const now=Date.now(),f=fixture(),policy=parseLiveStrategyPolicy({...f.policy,leverage:1,stopLossPercent:30,takeProfitPercent:20}),signal=quickTrendSignal(market('SHORT','AAAUSDT',now),now);
 f.sql.exec('DELETE FROM strategy_execution_bindings');f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});
 f.sql.prepare("INSERT INTO strategy_live_account_snapshots(owner_email,account_id,day_key,opening_equity,peak_equity,equity,available,position_count,seen) VALUES('owner','live-account','day',100,100,100,100,0,?)").run(now);
 const rule={symbol:'AAAUSDT',price:10,high:12,low:8,step:1,tick:.01,minimum:1,notional:5,time:now};
 const built=buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'QUICK-LIVE-test',accountId:'live-account',credentialId:1,policy,rule,signalAt:now,now,signal});
 const job=await reserveStrategyLivePlan(f.db,{...built,policy,strategyId:1,bindingRevision:1,configVersion:1,signalId:'QUICK-LIVE-test',owner:'owner',accountId:'live-account',credentialIv:'iv',now,maxAccountPositions:5,reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5});
 const {plan:p,state:s}=built;assert.equal(p.side,'SHORT');
 s.ticket=nextTicket(p,s,rule,now);s.ticket.exchangeId='entry';settle(p,s,rule,2,10,'FILLED');
 s.strategyOpenedAt=now-1000;assert.equal(nextTicket(p,s,{...rule,price:9.8},now),undefined); // no separate fixed TP before 3m
 assert.equal(policy.takeProfitPercent,undefined);
 s.strategyOpenedAt=now-1000000;assert.equal(nextTicket(p,s,{...rule,price:10.1},now),undefined);
 s.ticket=nextTicket(p,s,{...rule,price:12.1},now);assert.equal(s.ticket.key,'STRUCTURE_INVALID');s.ticket.exchangeId='exit';settle(p,s,rule,1,12.1,'CANCELED');
 const restored=JSON.parse(JSON.stringify(s));restored.ticket=nextTicket(p,restored,rule,now);assert.equal(restored.ticket.size,1);assert.equal(restored.ticket.key,'STRUCTURE_INVALID');settle(p,restored,rule,1,10,'FILLED');assert.equal(restored.done,true);
 assert.ok(job.id);assert.equal(f.sql.prepare('SELECT count(*) n FROM live_positions').get().n,0);f.sql.close();
});

test('existing frozen simple rebound exits retain legacy timing and long-only behavior',()=>{
 const p={direction:'LONG',entry_price:10,opened_at:now-181000,exit_policy_json:JSON.stringify({model:'SIMPLE_REBOUND',holdMs:180000}),take_profit_plan_json:'[]',stop_loss_plan_json:'[]'};
 assert.equal(decideManagedExit(p,10,now),'STRATEGY_EXIT');
});

test('position costs require full entry fills and preserve non-USDT uncertainty',()=>{
 const order={exchangeId:'1',size:2,close:false},t={orderId:'1',id:1,symbol:'AAAUSDT',quantity:2,price:10,commission:.02,commissionAsset:'USDT',realizedPnl:0,time:now};
 assert.throws(()=>quickPositionCosts('AAAUSDT',[order],new Map(),[],2,now),/未完整/);
 assert.equal(quickPositionCosts('AAAUSDT',[order],new Map([['1',[t]]]),[],2,now).entryFeesUsdt,.02);
 assert.equal(quickPositionCosts('AAAUSDT',[order],new Map([['1',[{...t,commissionAsset:'BNB'}]]]),[],2,now).known,false);
});
