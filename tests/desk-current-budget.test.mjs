import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {tradingFixture} from './helpers/trading-db.mjs';
import * as plans from '../lib/desk-plan.ts';
import * as dispatch from '../lib/strategy-live-dispatch-guard.ts';
import * as partial from '../lib/desk-partial-protection.ts';
import * as missing from '../lib/desk-missing-order.ts';
import * as executionTiming from '../lib/desk-execution-timing.ts';
import {buildStrategyDeskPlan,parseLiveStrategyPolicy} from '../lib/strategy-live-policy.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import {assertStrategyWalletBudget} from '../lib/strategy-live-wallet-budget.ts';

// Execute the actual runner (only framework imports / exchange I/O are injected).
const runnerJs=ts.transpileModule(readFileSync('lib/desk-runner.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
async function fixture({available=20,unknown=false,permission=true,preparationFailure=false}={}){
 const f=tradingFixture(),now=Date.now();
 const policy=parseLiveStrategyPolicy({...f.policy,maxTotalQuantity:.5,leverage:5,stopLossPercent:1,takeProfitPercent:2});
 f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});
 f.sql.prepare("INSERT INTO strategy_live_account_snapshots VALUES('owner','live-account','day',30,30,30,20,0,?,'[]')").run(now);
 f.sql.exec("CREATE TABLE trading_accounts(owner_email TEXT,account_id TEXT,reserve_percent REAL,max_open_positions INTEGER,equity_limit REAL,max_symbol_margin_percent REAL,daily_loss_limit_percent REAL); INSERT INTO trading_accounts VALUES('owner','live-account',10,5,1000,100,5)");
 for(let i=0;i<6;i++)f.sql.prepare("INSERT INTO desk_reservations VALUES(?,'owner','live-account',?,?)").run('old-'+i,now-1000,100000);
 const history=f.sql.prepare('SELECT * FROM desk_reservations').all();
 const rule={symbol:'AAAUSDT',price:100,high:110,low:90,step:.1,tick:.01,minimum:.1,notional:5,time:now};
 const built=buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'runner-signal',accountId:'live-account',credentialId:1,policy,rule,signalAt:now});
 const job=await reserveStrategyLivePlan(f.db,{...built,owner:'owner',accountId:'live-account',credentialIv:'iv',strategyId:1,configVersion:1,bindingRevision:1,signalId:'runner-signal',policy,maxAccountPositions:5,reservePercent:10,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5});
 const c={id:1,accountId:'live-account',exchange:'BINANCE_USDM',environment:'LIVE',apiKeyIv:'iv',liveTradingEnabled:true,connectionStatus:'VERIFIED',lastVerifiedAt:now,positionMode:'HEDGE',maxLeverage:5,maxOrderNotionalUsdt:20,maxDailyNotionalUsdt:0};
 const rights=['trade:live_order:create','trade:position:close','trade:manual:create','trade:automation:run'];
 const row={c,serverEnabled:true,a:{accountType:'STRATEGY',executionMode:'LIVE',isActive:true,maxLeverage:5,riskLocked:false},u:{isActive:permission,mustChangePassword:false}};
 const chain={select(){return this;},from(){return this;},innerJoin(){return this;},leftJoin(){return this;},where(){return this;},async limit(){return [row];}};
 const sent=[];let queries=0;
 const broker={async prepareExecution(credential,p,s,t){if(!t.close)await assertStrategyWalletBudget(f.db,'owner',p,available,[],30);return async()=>{
   const stored=JSON.parse(f.sql.prepare('SELECT state FROM desk_plans WHERE id=?').get(job.id).state);
   assert.equal(stored.ticket.id,t.id,'client ID must be durably saved before any exchange write');
   if(preparationFailure)throw new missing.DeskEntryNotSubmittedError(-2027);
   sent.push({id:t.id,close:t.close,size:t.size});return unknown?undefined:'exchange-'+sent.length;
 };},async lookup(credential,p,t){queries++;return {id:t.exchangeId,filled:unknown?0:t.size,price:100,status:unknown?'UNKNOWN':'FILLED'};},async cancelTicket(){throw Error('Unexpected cancellation');},async manageNative(){throw Error('Unexpected native protection');}};
 const modules={
  'cloudflare:workers':{env:{DB:f.db}},'drizzle-orm':{and(){},eq(){},sql(){return {};}},'../db':{getDb:()=>chain},'../db/schema':{exchangeCredentials:{},tradingAccounts:{},userAccess:{},runtimeControls:{}},
  './control-access-policy':{resolveStoredAccess:()=>({permissions:rights})},'./live-trading-control':{liveTradingAllowedByServer:async()=>true},
  './desk-plan':plans,'./desk-market':{deskRule:async()=>({...rule,time:Date.now()})},'./desk-partial-protection':partial,'./strategy-live-dispatch-guard':dispatch,'./desk-broker':broker,
  './desk-missing-order':missing,
  './desk-execution-timing':executionTiming,
 };
 const exports={};runInNewContext(runnerJs,{exports,require(id){assert.ok(id in modules,'unexpected dependency '+id);return modules[id];},Date,JSON,Error,crypto:globalThis.crypto,console});
 const state=()=>JSON.parse(f.sql.prepare('SELECT state FROM desk_plans WHERE id=?').get(job.id).state);
 const tick=async()=>{f.sql.prepare('UPDATE desk_plans SET due=0 WHERE id=?').run(job.id);return exports.runDesk();};
 return {...f,job,history,sent,state,tick,queries:()=>queries,policy};
}

test('exhausted rolling quota and huge legacy turnover cannot block entry, fill reconciliation or automated exit',async()=>{
 const f=await fixture();await f.tick();assert.equal(f.sent.length,1);assert.equal(f.sent[0].close,false);assert.equal(f.state().error,undefined);
 await f.tick();assert.equal(f.state().leg.left,.2);
 const s=f.state();s.strategyOpenedAt=Date.now()-f.policy.holdMs-1;
 f.sql.prepare('UPDATE desk_plans SET state=? WHERE id=?').run(JSON.stringify(s),f.job.id);
 await f.tick();assert.equal(f.sent.length,2);assert.equal(f.sent[1].close,true);
 await f.tick();assert.equal(f.state().leg,undefined);assert.equal(f.state().done,true);
 assert.deepEqual(f.sql.prepare('SELECT * FROM desk_reservations').all(),f.history);f.sql.close();
});
test('unknown exchange result retains persisted client ID and only queries on retry despite removed daily gate',async()=>{
 const f=await fixture({unknown:true});await f.tick();const id=f.state().ticket.id;await f.tick();
 assert.equal(f.sent.length,1);assert.equal(f.state().ticket.id,id);assert.ok(f.queries()>0);assert.match(f.state().error,/只查询不重发/);f.sql.close();
});
test('current wallet insufficiency still blocks a real runner entry, independently of historical turnover',async()=>{
 const f=await fixture({available:1});await f.tick();assert.equal(f.sent.length,0);assert.match(f.state().error,/保证金不足/);assert.equal(f.state().ticket,undefined);f.sql.close();
});
test('removing turnover checks never bypasses live permissions or binding pause',async()=>{
 const f=await fixture({permission:false});await f.tick();assert.equal(f.sent.length,0);assert.match(f.state().error,/权限不足/);f.sql.close();
 const g=await fixture();g.sql.exec('UPDATE strategy_execution_bindings SET enabled=0,revision=revision+1');await g.tick();assert.equal(g.sent.length,0);assert.match(g.state().error,/策略已暂停/);g.sql.close();
});

test('actual DESK runner ends a known pre-order failure without leaving funds or a strategy seat reserved',async()=>{
 const f=await fixture({preparationFailure:true});try{
  await f.tick();const s=f.state();assert.equal(f.sent.length,0);assert.equal(s.ticket,undefined);assert.equal(s.done,true);assert.equal(s.history[0].status,'REJECTED');assert.equal(s.history[0].submissionFailureCode,-2027);
  assert.equal(f.sql.prepare('SELECT active FROM desk_plans WHERE id=?').get(f.job.id).active,0);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM position_management_owners').get().n,0);
  await f.tick();assert.equal(f.sent.length,0);assert.match(s.error,/尚未发送/);
 }finally{f.sql.close();}
});
