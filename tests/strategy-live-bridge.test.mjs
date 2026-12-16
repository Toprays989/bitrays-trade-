import test from 'node:test';
import assert from 'node:assert/strict';
import {tradingFixture} from './helpers/trading-db.mjs';
import {buildStrategyDeskPlan,parseLiveStrategyPolicy,liveStrategyConfirmation} from '../lib/strategy-live-policy.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import {strategyEntryAllowed,assertStrategyDeskAction} from '../lib/strategy-live-dispatch-guard.ts';
import {saveStrategyBinding} from '../lib/strategy-execution-binding.ts';
import {nextTicket,settle} from '../lib/desk-plan.ts';
import {buildStrategyLiveSettlement} from '../lib/strategy-live-settlement.ts';
import {assertStrategyWalletBudget} from '../lib/strategy-live-wallet-budget.ts';

function setup(){
 const f=tradingFixture(),now=Date.now();
 const policy=parseLiveStrategyPolicy({...f.policy,leverage:1,stopLossPercent:1,takeProfitPercent:2});
 f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});
 f.sql.prepare("INSERT INTO strategy_live_account_snapshots(owner_email,account_id,day_key,opening_equity,peak_equity,equity,available,position_count,seen) VALUES('owner','live-account','day',100,100,100,100,0,?)").run(now);
 const rule=symbol=>({symbol,price:10,high:11,low:9,step:1,tick:.01,minimum:1,notional:5,time:Date.now()});
 const intent=(symbol='AAAUSDT',signalId='LIVE-1-V1-AAAUSDT-minute')=>({owner:'owner',accountId:'live-account',credentialIv:'iv',strategyId:1,configVersion:1,bindingRevision:1,signalId,policy,...buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId,accountId:'live-account',credentialId:1,policy,rule:rule(symbol),signalAt:Date.now()}),maxAccountPositions:5,reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5});
 return {...f,policy,rule,intent};
}

test('strategy holdings reject manual risk increases and keep model exits through partial fills and reload',()=>{
 const f=setup(),{plan:p,state:s}=f.intent(),r=f.rule('AAAUSDT');
 assert.throws(()=>assertStrategyDeskAction('SUBMIT',p),/统一策略入口/);
 for(const action of ['ADD','PROTECT','START','SAVE'])assert.throws(()=>assertStrategyDeskAction(action,undefined,p),/冻结/);
 for(const action of ['CLOSE','CANCEL','PAUSE','DELETE'])assert.doesNotThrow(()=>assertStrategyDeskAction(action,undefined,p));
 const entry=nextTicket(p,s,r);entry.exchangeId='entry';s.ticket=entry;settle(p,s,r,entry.size,10,'FILLED');
 s.strategyOpenedAt=Date.now()-p.strategy.holdMs-1;
 const exit=nextTicket(p,s,r);assert.equal(exit.key,'STRATEGY_EXIT');assert.equal(exit.close,true);
 exit.exchangeId='exit';s.ticket=exit;settle(p,s,r,exit.size/2,10,'CANCELED');
 assert.equal(s.history[0].purpose,'策略退出');assert.equal(s.leg.stopStarted,true);
 const restored=JSON.parse(JSON.stringify(s));const rest=nextTicket(p,restored,r);assert.equal(rest.close,true);assert.equal(rest.size,exit.size/2);
 restored.ticket=rest;settle(p,restored,r,rest.size,10,'FILLED');assert.equal(restored.done,true);assert.equal(restored.leg,undefined);f.sql.close();
});
test('LIVE signal reserves a real DESK plan atomically; retry cannot create a second order',async()=>{
 const f=setup(),input=f.intent();const out=await Promise.all([reserveStrategyLivePlan(f.db,input),reserveStrategyLivePlan(f.db,input)]);
 assert.equal(out[0].id,out[1].id);assert.equal(f.sql.prepare('SELECT count(*) n FROM desk_plans').get().n,1);
 const p=JSON.parse(f.sql.prepare('SELECT config FROM desk_plans').get().config);
 assert.equal(p.venue,'BINANCE_USDM');assert.equal(p.strategy.deskPlanId,out[0].id);assert.equal(await strategyEntryAllowed(f.db,'owner',p),true);
 assert.equal(await strategyEntryAllowed(f.db,'owner',{...p,strategy:{...p.strategy,deskPlanId:'forged'}}),false);f.sql.close();
});
test('concurrent LIVE signals respect strategy and actual wallet reservation limits',async()=>{
 const f=setup();f.sql.exec('UPDATE strategy_live_account_snapshots SET available=30');
 const out=await Promise.allSettled([reserveStrategyLivePlan(f.db,f.intent()),reserveStrategyLivePlan(f.db,f.intent('BBBUSDT','LIVE-other-signal'))]);
 assert.equal(out.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM strategy_live_jobs').get().n,1);f.sql.close();
});
test('LIVE stops on stale account data or daily equity drawdown, without an order side effect',async()=>{
 const f=setup();f.sql.exec('UPDATE strategy_live_account_snapshots SET equity=95');
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/预留未通过/);
 f.sql.exec('UPDATE strategy_live_account_snapshots SET equity=100,seen=0');
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/预留未通过/);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM desk_plans').get().n,0);f.sql.close();
});
test('existing lifecycle ownership rolls back both strategy reservation and DESK insertion',async()=>{
 const f=setup();f.sql.exec("INSERT INTO live_positions(id,owner_email,account_id,symbol,status,source_event_id) VALUES(1,'owner','live-account','AAAUSDT','OPEN',1)");
 await assert.rejects(reserveStrategyLivePlan(f.db,f.intent()),/OWNER_CONFLICT/);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM strategy_live_jobs').get().n,0);f.sql.close();
});
test('pause and frozen binding prevent stale queued entries while existing leg still exits',async()=>{
 const f=setup();await reserveStrategyLivePlan(f.db,f.intent());
 const row=f.sql.prepare('SELECT * FROM desk_plans').get(),p=JSON.parse(row.config),s=JSON.parse(row.state);
 f.sql.exec('UPDATE strategy_execution_bindings SET enabled=0,revision=2');assert.equal(await strategyEntryAllowed(f.db,'owner',p),false);
 await assert.rejects(saveStrategyBinding(f.db,{strategyId:1,owner:'owner',accountId:'PAPER-TEST',environment:'PAPER',configVersion:1,policy:f.policy,enabled:true,expectedRevision:2}),/冻结配置/);
 const entry=nextTicket(p,s,f.rule('AAAUSDT'));s.ticket=entry;settle(p,s,f.rule('AAAUSDT'),1,10,'PARTIALLY_FILLED',false);
 assert.equal(s.leg.left,1);assert.equal(s.ticket.id,entry.id);
 settle(p,s,f.rule('AAAUSDT'),1,10,'CANCELED',true);
 const close=nextTicket(p,s,{...f.rule('AAAUSDT'),price:9.8});assert.equal(close.close,true);assert.equal(close.size,1);
 s.ticket=close;settle(p,s,f.rule('AAAUSDT'),1,9.8,'FILLED',true);assert.equal(s.leg,undefined);assert.equal(s.done,true);f.sql.close();
});
test('LIVE configuration requires explicit bounded protection and expired signals cannot be queued',()=>{
 const f=setup();assert.throws(()=>parseLiveStrategyPolicy({...f.policy,leverage:0,stopLossPercent:1,takeProfitPercent:2}),/杠杆/);
 assert.throws(()=>buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'old-signal',accountId:'live-account',credentialId:1,policy:f.policy,rule:f.rule('AAAUSDT'),signalAt:Date.now()-6000}),/过期/);
 assert.equal(liveStrategyConfirmation('live-account',1,2),'LIVE live-account STRATEGY 1 V2');f.sql.close();
});

test('wallet confirmation preserves other pending margins and accounts for positions newer than the snapshot',async()=>{
 const f=setup();await reserveStrategyLivePlan(f.db,f.intent());
 const p=JSON.parse(f.sql.prepare('SELECT config FROM desk_plans').get().config);
 f.sql.exec("CREATE TABLE trading_accounts(owner_email TEXT,account_id TEXT,reserve_percent REAL,max_open_positions INTEGER,equity_limit REAL,max_symbol_margin_percent REAL,daily_loss_limit_percent REAL); INSERT INTO trading_accounts VALUES('owner','live-account',0,5,1000,100,5)");
 await assertStrategyWalletBudget(f.db,'owner',p,30,[],100);
 await assert.rejects(assertStrategyWalletBudget(f.db,'owner',p,30,[],94),/权益回撤/);
 f.sql.exec('UPDATE trading_accounts SET max_symbol_margin_percent=10');
 await assert.rejects(assertStrategyWalletBudget(f.db,'owner',p,30,[],100),/保证金超过/);
 f.sql.exec('UPDATE trading_accounts SET max_symbol_margin_percent=100');
 f.sql.exec("INSERT INTO live_positions(id,owner_email,account_id,symbol,status,source_event_id,quantity,entry_price,leverage,position_side) VALUES(1,'owner','live-account','BBBUSDT','OPEN',1,2,10,1,'LONG')");
 await assert.rejects(assertStrategyWalletBudget(f.db,'owner',p,30,[],100),/预留资金/);
 await assertStrategyWalletBudget(f.db,'owner',p,30,['BBBUSDT:LONG'],100);
 const second=f.intent('BBBUSDT','second-signal');
 await assert.rejects(reserveStrategyLivePlan(f.db,{...second,maxAccountPositions:1}),/OWNER_CONFLICT/);f.sql.close();
});
test('newly filled DESK legs consume strategy seats while the private snapshot is catching up',async()=>{
 const f=setup();f.policy.maxPositions=1;f.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=?').run(JSON.stringify(f.policy));await reserveStrategyLivePlan(f.db,f.intent());
 f.sql.exec(`UPDATE desk_plans SET state='{"leg":{"side":"LONG","price":10,"left":2}}'`);
 await assert.rejects(reserveStrategyLivePlan(f.db,{...f.intent('BBBUSDT','filled-before-book'),maxAccountPositions:1}),/预留未通过/);f.sql.close();
});

const orders=[{exchangeId:'11',size:2,close:false,status:'FILLED'},{exchangeId:'12',size:2,close:true,status:'FILLED'}];
const trade=(orderId,id,extra={})=>({orderId,id,symbol:'AAAUSDT',quantity:2,price:10,realizedPnl:orderId==='12'?2:0,commission:.01,commissionAsset:'USDT',time:id*1000,...extra});
test('complete LIVE exit settlement deduplicates fills and includes actual fees and funding',()=>{
 const entry=trade('11',1),exit=trade('12',2);
 const s=buildStrategyLiveSettlement('AAAUSDT',orders,new Map([['11',[entry,entry]],['12',[exit]]]),[{income:-.02,asset:'USDT',time:1500,transactionId:'fund-1'},{income:-.02,asset:'USDT',time:1500,transactionId:'fund-1'}]);
 assert.equal(s.tradeCount,2);assert.equal(s.grossUsdt,2);assert.equal(s.feesUsdt,.02);assert.equal(s.fundingUsdt,-.02);assert.equal(s.netUsdt,1.96);
});
test('incomplete fills never settle; non-USDT fees are explicitly unpriced',()=>{
 assert.throws(()=>buildStrategyLiveSettlement('AAAUSDT',orders,new Map([['11',[trade('11',1)]]]),[]),/尚未完整/);
 const result=buildStrategyLiveSettlement('AAAUSDT',orders,new Map([['11',[trade('11',1,{commissionAsset:'BNB'})]],['12',[trade('12',2)]]]),[]);
 assert.equal(result.priced,false);assert.equal(result.netUsdt,null);assert.equal(result.otherFees.BNB,.01);
});
test('funding transaction identity cannot be allocated to two strategy lifecycles',()=>{
 const f=setup();
 f.sql.exec("INSERT INTO strategy_live_funding_claims VALUES('owner','live-account','fund-1','desk-a')");
 assert.throws(()=>f.sql.exec("INSERT OR IGNORE INTO strategy_live_funding_claims VALUES('owner','live-account','fund-1','desk-b')"),/FUNDING_ALLOCATION_CONFLICT/);f.sql.close();
});
