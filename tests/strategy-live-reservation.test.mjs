import test from 'node:test';
import assert from 'node:assert/strict';
import {tradingFixture} from './helpers/trading-db.mjs';
import {buildStrategyDeskPlan,parseLiveStrategyPolicy} from '../lib/strategy-live-policy.ts';
import {parseStrategyRiskPolicy} from '../lib/strategy-paper-pipeline.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import {assertStrategyWalletBudget} from '../lib/strategy-live-wallet-budget.ts';
import {executePaper} from '../lib/paper-ledger.ts';

function fixture(extra={}){
 const f=tradingFixture(),now=Date.now();
 const policy=parseLiveStrategyPolicy({...f.policy,leverage:5,stopLossPercent:1,takeProfitPercent:2,...extra});
 f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});
 f.sql.prepare("INSERT INTO strategy_live_account_snapshots VALUES('owner','live-account','day',30,30,30,20,0,?,'[]')").run(now);
 f.sql.exec("CREATE TABLE trading_accounts(owner_email TEXT,account_id TEXT,reserve_percent REAL,max_open_positions INTEGER,equity_limit REAL,max_symbol_margin_percent REAL,daily_loss_limit_percent REAL); INSERT INTO trading_accounts VALUES('owner','live-account',10,2,1000,100,5)");
 function intent(symbol='AAAUSDT',signalId='sig-'+symbol){return {owner:'owner',accountId:'live-account',credentialIv:'iv',strategyId:1,configVersion:1,bindingRevision:1,signalId,policy,...buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId,accountId:'live-account',credentialId:1,policy,rule:{symbol,price:100,high:110,low:90,step:.1,tick:.01,minimum:.1,notional:5,time:Date.now()},signalAt:Date.now()}),maxAccountPositions:2,reservePercent:10,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5};}
 function event(id,status='FILLED',time=now-86400000,symbol='OLDUSDT',notional=100){f.sql.prepare('INSERT INTO live_order_events(id,owner_email,account_id,symbol,status,test_only,estimated_notional,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)').run(id,'owner','live-account',symbol,status,notional,time,time);}
 return {...f,now,policy,intent,event};
}
const plan=f=>JSON.parse(f.sql.prepare('SELECT config FROM desk_plans ORDER BY id LIMIT 1').get().config);

test('twenty historical fills do not lock cash, slots or a flat symbol; ledger stays intact through both gates',async()=>{
 const f=fixture();for(let i=1;i<=20;i++)f.event(i,'FILLED',f.now-86400000,i===1?'AAAUSDT':'OLDUSDT');
 const before=f.sql.prepare('SELECT * FROM live_order_events').all();
 const results=await Promise.all([reserveStrategyLivePlan(f.db,f.intent()),reserveStrategyLivePlan(f.db,f.intent())]);
 assert.equal(results[0].id,results[1].id);await assertStrategyWalletBudget(f.db,'owner',plan(f),20,[],30);
 assert.deepEqual(f.sql.prepare('SELECT * FROM live_order_events').all(),before);assert.equal(f.sql.prepare('SELECT count(*) n FROM desk_plans').get().n,1);f.sql.close();
});
for(const status of ['PENDING','SUBMITTED','NEW','PARTIALLY_FILLED','CANCEL_PENDING','EXECUTION_UNKNOWN'])test(`old ${status} keeps its cash and slot reservation at admission and dispatch`,async()=>{
 const f=fixture();f.event(1,status);await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/可用保证金不足/);
 f.sql.exec('DELETE FROM live_order_events');await reserveStrategyLivePlan(f.db,f.intent());f.event(1,status);
 await assert.rejects(assertStrategyWalletBudget(f.db,'owner',plan(f),20,[],30),/预留资金/);f.sql.close();
});
test('recent terminal fills remain reserved until a post-fill snapshot covers the cache and observation guard',async()=>{
 const f=fixture();f.event(1,'FILLED',f.now-4999);
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/可用保证金不足/);
 f.sql.exec('UPDATE strategy_live_account_snapshots SET seen=seen+1');await reserveStrategyLivePlan(f.db,f.intent());
 await assertStrategyWalletBudget(f.db,'owner',plan(f),20,[],30);f.sql.close();
});
test('missing fill timestamps, future updates and stale snapshots never release ambiguous execution',async()=>{
 const f=fixture();f.event(1);f.sql.exec('UPDATE live_order_events SET updated_at=NULL');
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/可用保证金不足/);
 f.sql.prepare('UPDATE live_order_events SET updated_at=?').run(f.now+1000);await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/可用保证金不足/);
 f.sql.exec('UPDATE live_order_events SET updated_at=created_at; UPDATE strategy_live_account_snapshots SET seen=0');await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/快照过期/);f.sql.close();
});
test('historical fills covered by a current position are counted once; active symbol ownership stays protected',async()=>{
 const f=fixture();f.event(1,'FILLED',f.now-86400000,'AAAUSDT');f.sql.exec(`UPDATE strategy_live_account_snapshots SET position_count=1,position_keys_json='["AAAUSDT:LONG"]'`);
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/OWNER_CONFLICT/);
 await reserveStrategyLivePlan(f.db,f.intent('BBBUSDT'));
 await assertStrategyWalletBudget(f.db,'owner',plan(f),20,['AAAUSDT:LONG'],30);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_events').get().n,1);f.sql.close();
});
test('binding restart requires a newly observed wallet without resetting day drawdown or real ownership',async()=>{
 const f=fixture();f.sql.prepare('UPDATE strategy_execution_bindings SET updated_at=?').run(f.now+1);
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/快照过期/);
 f.sql.exec('UPDATE strategy_live_account_snapshots SET seen=seen+1,equity=28');await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/回撤/);
 f.sql.exec('UPDATE strategy_live_account_snapshots SET equity=30');await reserveStrategyLivePlan(f.db,f.intent());f.sql.close();
});
test('fresh flat snapshot releases historical symbol on reactivation but never unknown execution or missing snapshots',()=>{
 const f=fixture();f.event(1,'FILLED',f.now-86400000,'AAAUSDT');
 const q=f.sql.prepare("INSERT INTO desk_plans(id,owner,account,symbol,credential_iv,config,state,active,due,updated) VALUES(?,'owner','live-account','AAAUSDT','iv','{}','{}',0,0,0)");q.run('draft');
 f.sql.exec("UPDATE desk_plans SET active=1 WHERE id='draft'; UPDATE desk_plans SET active=0 WHERE id='draft'; UPDATE live_order_events SET status='EXECUTION_UNKNOWN'");
 assert.throws(()=>f.sql.exec("UPDATE desk_plans SET active=1 WHERE id='draft'"),/OWNER_CONFLICT/);
 f.sql.exec("UPDATE live_order_events SET status='FILLED'; UPDATE strategy_live_account_snapshots SET seen=0");
 assert.throws(()=>f.sql.exec("UPDATE desk_plans SET active=1 WHERE id='draft'"),/OWNER_CONFLICT/);f.sql.close();
});
test('strategy quantity cap accepts decimals, persists independently from integer slots and rejects invalid limits',()=>{
 const f=fixture({maxTotalQuantity:.5});assert.equal(f.policy.maxTotalQuantity,.5);assert.equal(f.policy.maxPositions,2);
 for(const v of [0,-1,NaN,Infinity,'0.5'])assert.throws(()=>parseLiveStrategyPolicy({...f.policy,maxTotalQuantity:v}),/总手数/);
 for(const n of [0,.5,1.5])assert.throws(()=>parseStrategyRiskPolicy({...f.policy,maxPositions:n}),/合约数/);f.sql.close();
});
test('two LIVE contracts share a 0.5 cap, including pending and partial entries; oversize orders are never shrunk',async()=>{
 const f=fixture({maxTotalQuantity:.5,maxPositions:5,maxGrossNotionalUsdt:100,allowedSymbols:['AAAUSDT','BBBUSDT','CCCUSDT']});const first=await reserveStrategyLivePlan(f.db,f.intent());
 const second=f.intent('BBBUSDT');second.plan.quantity=.3;
 await reserveStrategyLivePlan(f.db,second);
 const third=f.intent('CCCUSDT');third.maxAccountPositions=5;third.plan.quantity=.1;
 await assert.rejects(reserveStrategyLivePlan(f.db,third),/总手数.*0.5/);
 // Partial entry = 0.1 filled + 0.1 unbooked; total still 0.5.
 f.sql.prepare('UPDATE desk_plans SET state=? WHERE id=?').run(JSON.stringify({leg:{side:'LONG',left:.1},ticket:{size:.2,booked:.1,close:false}}),first.id);
 const p=JSON.parse(f.sql.prepare('SELECT config FROM desk_plans WHERE id=?').get(first.id).config);
 await assertStrategyWalletBudget(f.db,'owner',p,20,[],30);
 // Partial close releases actual quantity; the third full order can now reserve 0.1.
 f.sql.prepare('UPDATE desk_plans SET state=? WHERE id=?').run(JSON.stringify({leg:{side:'LONG',left:.1},ticket:{size:.1,close:true}}),first.id);
 await reserveStrategyLivePlan(f.db,third);assert.equal(third.plan.quantity,.1);f.sql.close();
});
test('concurrent LIVE signals cannot oversubscribe decimal total quantity',async()=>{
 const f=fixture({maxTotalQuantity:.3});const out=await Promise.allSettled([reserveStrategyLivePlan(f.db,f.intent()),reserveStrategyLivePlan(f.db,f.intent('BBBUSDT'))]);
 assert.equal(out.filter(x=>x.status==='fulfilled').length,1);assert.match(out.find(x=>x.status==='rejected').reason.message,/总手数/);f.sql.close();
});
test('dispatch rechecks frozen total quantity before any exchange write',async()=>{
 const f=fixture({maxTotalQuantity:.5});await reserveStrategyLivePlan(f.db,f.intent());const p=plan(f);
 f.sql.exec("UPDATE desk_plans SET state='{\"leg\":{\"left\":0.6,\"side\":\"LONG\"}}'");
 await assert.rejects(assertStrategyWalletBudget(f.db,'owner',p,20,['AAAUSDT:LONG'],30),/总手数/);f.sql.close();
});
test('PAPER shares the 0.5 total across contracts, reserves pending orders and allows quantity after a partial close',async()=>{
 const f=tradingFixture(),policy=parseStrategyRiskPolicy({...f.policy,maxTotalQuantity:.5,maxPositions:3,allowedSymbols:['AAAUSDT','BBBUSDT','CCCUSDT'],orderNotionalUsdt:100,maxGrossNotionalUsdt:200});f.bind(1,{policy_json:JSON.stringify(policy)});
 const enter=(symbol,quantity,requestId,extra={})=>executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol,direction:'LONG',quantity,price:100,requestId:'test-request-'+requestId,managerKey:'STRATEGY:1',strategyId:1,configVersion:1,bindingRevision:1,...extra});
 await enter('AAAUSDT',.2,'first');await enter('BBBUSDT',.3,'second',{direction:'SHORT',orderType:'LIMIT',limitPrice:100});
 await assert.rejects(enter('CCCUSDT',.1,'too-much'),/总手数/);
 const pos=f.sql.prepare("SELECT * FROM paper_positions WHERE symbol='AAAUSDT'").get();
 await executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'AAAUSDT',direction:'SHORT',quantity:.1,price:100,reason:'MANUAL_CLOSE',positionId:pos.id,positionRevision:pos.revision,requestId:'test-partial-close',managerKey:'STRATEGY:1',strategyId:1,configVersion:1});
 // Increase slots so only the quantity limit controls this third symbol.
 await enter('CCCUSDT',.1,'after-close');
 const totals=f.sql.prepare("SELECT (SELECT sum(quantity) FROM paper_positions WHERE status='OPEN')+(SELECT sum(quantity) FROM paper_orders WHERE status='NEW') total").get();assert.ok(Math.abs(totals.total-.5)<1e-12);f.sql.close();
});

test('minimum sizing simultaneously obeys margin ceiling, total notional and total quantity',async()=>{
 const f=fixture({sizingMode:'EXCHANGE_MINIMUM',orderNotionalUsdt:25,maxGrossNotionalUsdt:15,maxTotalQuantity:.5});
 const a=f.intent();assert.equal(a.plan.quantity,.1);assert.ok(a.plan.cap/5<=5);await reserveStrategyLivePlan(f.db,a);
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent('BBBUSDT')),/总名义敞口/);
 assert.throws(()=>buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'min-under-budget',accountId:'live-account',credentialId:1,policy:{...f.policy,orderNotionalUsdt:5},rule:{symbol:'AAAUSDT',price:100,step:.1,tick:.01,minimum:.1,notional:5,time:Date.now()},signalAt:Date.now()}),/超过单笔名义上限/);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM desk_plans').get().n,1);f.sql.close();
});
test('fixed margin sizing uses margin times leverage and refuses a second order over strategy total exposure',async()=>{
 const f=fixture({orderNotionalUsdt:25,maxGrossNotionalUsdt:25,maxTotalQuantity:.5});const p=parseLiveStrategyPolicy({...f.policy,orderMarginUsdt:5});assert.equal(p.orderNotionalUsdt,25);
 const a=f.intent();assert.equal(a.plan.quantity,.2);assert.equal(a.plan.cap,25);await reserveStrategyLivePlan(f.db,a);
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent('BBBUSDT')),/总名义敞口/);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM strategy_live_jobs').get().n,1);f.sql.close();
});
test('PAPER concurrent entries cannot exceed a fractional strategy total',async()=>{
 const f=tradingFixture(),policy=parseStrategyRiskPolicy({...f.policy,maxTotalQuantity:.3});f.bind(1,{policy_json:JSON.stringify(policy)});
 const input=symbol=>({owner:'owner',accountId:'PAPER-TEST',symbol,direction:'LONG',quantity:.2,price:100,requestId:'concurrent-'+symbol,managerKey:'STRATEGY:1',strategyId:1,configVersion:1,bindingRevision:1});
 const out=await Promise.allSettled([executePaper(f.db,input('AAAUSDT')),executePaper(f.db,input('BBBUSDT'))]);assert.equal(out.filter(x=>x.status==='fulfilled').length,1);assert.match(out.find(x=>x.status==='rejected').reason.message,/总手数/);f.sql.close();
});
