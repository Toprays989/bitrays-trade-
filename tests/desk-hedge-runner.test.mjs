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
import {checkDeskDirectionalBook} from '../lib/desk-direction-book.ts';
import {parseLiveStrategyPolicy,buildStrategyDeskPlan} from '../lib/strategy-live-policy.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';

test('actual runner opens LONG beside an owned SHORT, reconciles once and exits only LONG on structure failure',async()=>{
 const f=tradingFixture(),now=Date.now();try{
  const policy=parseLiveStrategyPolicy({...f.policy,model:'QUICK_TREND_15M',maxPositions:1,maxGrossNotionalUsdt:40,leverage:5,stopLossPercent:1});
  f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});
  f.sql.prepare("INSERT INTO strategy_live_account_snapshots VALUES('owner','live-account','day',100,100,100,100,1,?,'[\"AAAUSDT:SHORT\"]')").run(now);
  f.sql.exec("CREATE TABLE trading_accounts(owner_email TEXT,account_id TEXT,daily_loss_limit_percent REAL); INSERT INTO trading_accounts VALUES('owner','live-account',5)");
  let mark=10;const rule=()=>({symbol:'AAAUSDT',price:mark,high:11,low:9,step:1,tick:.01,minimum:1,notional:5,time:Date.now()});
  const input=side=>({owner:'owner',accountId:'live-account',credentialIv:'iv',strategyId:1,configVersion:1,bindingRevision:1,signalId:'runner-'+side,policy,...buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'runner-'+side,accountId:'live-account',credentialId:1,policy,rule:rule(),signalAt:now,signal:{symbol:'AAAUSDT',direction:side,structurePrice:side==='LONG'?8:12,candleAt:now,signalAt:now}}),reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5});
  const old=await reserveStrategyLivePlan(f.db,input('SHORT'));const oldRow=f.sql.prepare('SELECT * FROM desk_plans WHERE id=?').get(old.id),op=JSON.parse(oldRow.config),os=JSON.parse(oldRow.state);
  os.ticket=plans.nextTicket(op,os,rule());os.ticket.exchangeId='old-entry';plans.settle(op,os,rule(),2,10,'FILLED');
  f.sql.prepare('UPDATE desk_plans SET state=?,due=? WHERE id=?').run(JSON.stringify(os),now+86400000,old.id);
  const job=await reserveStrategyLivePlan(f.db,input('LONG')),c={id:1,accountId:'live-account',exchange:'BINANCE_USDM',environment:'LIVE',apiKeyIv:'iv',liveTradingEnabled:true,connectionStatus:'VERIFIED',lastVerifiedAt:now,positionMode:'HEDGE',maxLeverage:5,maxOrderNotionalUsdt:20};
  const row={c,serverEnabled:true,a:{accountType:'STRATEGY',executionMode:'LIVE',isActive:true,maxLeverage:5,riskLocked:false},u:{isActive:true,mustChangePassword:false}},chain={select(columns){this.peerColumn=columns.peerJson;return this;},from(){return this;},innerJoin(){return this;},leftJoin(){return this;},where(){return this;},async limit(){const peer=this.peerColumn;return[{...row,peerJson:peer?f.sql.prepare('SELECT '+peer.query+' AS peer').get(...peer.params).peer:null}];}};
  const positions=new Map([['SHORT',2]]),sent=[];
  const broker={async prepareExecution(cred,p,s,t,r,peer,ids){
   assert.equal(peer.side,'SHORT');assert.equal(peer.left,2);
   checkDeskDirectionalBook({plan:p,state:s,ticket:t,hedgeMode:true,positions:[...positions].map(([positionSide,quantity])=>({positionSide,quantity})),orders:[],peer,peerClientIds:ids});
   return async()=>{assert.equal(JSON.parse(f.sql.prepare('SELECT state FROM desk_plans WHERE id=?').get(job.id).state).ticket.id,t.id);sent.push({id:t.id,side:t.side,close:t.close});if(t.close)positions.delete(t.side);else positions.set(t.side,t.size);return'new-order-'+sent.length;};
  },async lookup(cred,p,t){return{id:t.exchangeId,filled:t.size,price:mark,status:'FILLED'};},async cancelTicket(){throw Error('unexpected cancel');},async manageNative(){throw Error('unexpected native');}};
  const modules={'cloudflare:workers':{env:{DB:f.db}},'drizzle-orm':{and(){},eq(){},sql(strings,...params){return {query:strings.join("?"),params};}},'../db':{getDb:()=>chain},'../db/schema':{exchangeCredentials:{},tradingAccounts:{},userAccess:{},runtimeControls:{}},'./control-access-policy':{resolveStoredAccess:()=>({permissions:['trade:live_order:create','trade:position:close','trade:manual:create','trade:automation:run']})},'./live-trading-control':{liveTradingAllowedByServer:async()=>true},'./desk-plan':plans,'./desk-market':{deskRule:async()=>rule()},'./desk-partial-protection':partial,'./strategy-live-dispatch-guard':dispatch,'./desk-missing-order':missing,'./desk-broker':broker};
  modules['./desk-execution-timing']=executionTiming;
  const exports={},js=ts.transpileModule(readFileSync('lib/desk-runner.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  runInNewContext(js,{exports,require:id=>{assert.ok(id in modules,id);return modules[id];},Date,JSON,Error,crypto:globalThis.crypto,console});
  const tick=async()=>{f.sql.prepare('UPDATE desk_plans SET due=0 WHERE id=?').run(job.id);await exports.runDesk();};
  await tick();assert.equal(sent.length,1,'runner must reach the order gateway instead of rejecting the opposite plan');assert.equal(sent[0].side,'LONG');assert.equal(sent[0].close,false);
  await tick();assert.equal(sent.length,1);assert.equal(JSON.parse(f.sql.prepare('SELECT state FROM desk_plans WHERE id=?').get(job.id).state).leg.side,'LONG');
  mark=7;await tick();assert.equal(sent.length,2);assert.equal(sent[1].close,true);assert.equal(sent[1].side,'LONG');await tick();
  assert.equal(f.sql.prepare('SELECT active FROM desk_plans WHERE id=?').get(job.id).active,0);
  assert.equal(JSON.parse(f.sql.prepare('SELECT state FROM desk_plans WHERE id=?').get(old.id).state).leg.left,2);assert.equal(positions.get('SHORT'),2);assert.equal(positions.has('LONG'),false);
 }finally{f.sql.close();}
});
