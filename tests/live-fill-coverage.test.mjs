import test from 'node:test';
import assert from 'node:assert/strict';
import {tradingFixture} from './helpers/trading-db.mjs';
import {recordFlatLiveFillCoverage} from '../lib/live-fill-coverage.ts';
import {parseLiveStrategyPolicy,buildStrategyDeskPlan} from '../lib/strategy-live-policy.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';

function setup(){const f=tradingFixture(),now=Date.now();f.sql.exec('ALTER TABLE live_order_events ADD COLUMN position_side TEXT');
 const policy=parseLiveStrategyPolicy({...f.policy,model:'QUICK_TREND_15M',leverage:5,stopLossPercent:1,maxPositions:1,maxGrossNotionalUsdt:40});f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});
 f.sql.prepare("INSERT INTO strategy_live_account_snapshots VALUES('owner','live-account','day',100,100,100,100,0,?,'[]')").run(now);
 const intent=(side,id)=>({owner:'owner',accountId:'live-account',credentialIv:'iv',strategyId:1,configVersion:1,bindingRevision:1,signalId:id,policy,...buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:id,accountId:'live-account',credentialId:1,policy,signalAt:now,rule:{symbol:'AAAUSDT',price:10,high:11,low:9,step:1,tick:.01,minimum:1,notional:5,time:now},signal:{symbol:'AAAUSDT',direction:side,structurePrice:side==='LONG'?8:12,candleAt:now,signalAt:now}}),reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5});
 const event=(id,status='FILLED',side='LONG',updated=now-60000)=>f.sql.prepare("INSERT INTO live_order_events(id,owner_email,account_id,symbol,status,test_only,estimated_notional,created_at,updated_at,position_side) VALUES(?,'owner','live-account','AAAUSDT',?,0,10,?,?,?)").run(id,status,now-60000,updated,side);
 return {...f,now,intent,event};}

test('a directional flat proof releases historical orphan ownership and never resurfaces when a hedge opens',async()=>{
 const f=setup();try{
  f.event(1);await reserveStrategyLivePlan(f.db,f.intent('SHORT','short'));
  f.sql.prepare("UPDATE strategy_live_account_snapshots SET position_keys_json='[\"AAAUSDT:SHORT\"]'").run();
  await assert.rejects(reserveStrategyLivePlan(f.db,f.intent('LONG','long')),/OWNER_CONFLICT/);
  await recordFlatLiveFillCoverage(f.db,'owner','live-account',f.now);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_fill_coverage').get().n,1);
  await reserveStrategyLivePlan(f.db,f.intent('LONG','long'));
  f.sql.exec("UPDATE strategy_live_account_snapshots SET position_keys_json='[\"AAAUSDT:LONG\",\"AAAUSDT:SHORT\"]'");
  await recordFlatLiveFillCoverage(f.db,'owner','live-account',f.now);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_fill_coverage').get().n,1);
  assert.equal(f.sql.prepare('SELECT status FROM live_order_events WHERE id=1').get().status,'FILLED');
  assert.equal(f.sql.prepare('SELECT count(*) n FROM desk_plans WHERE active=1').get().n,2);
 }finally{f.sql.close();}
});

test('pending, partial, unknown, recent fills, stale snapshots and actually-held directions cannot get coverage',async()=>{
 const f=setup();try{
  f.event(1,'PENDING');f.event(2,'PARTIALLY_FILLED');f.event(3,'EXECUTION_UNKNOWN');f.event(4,'FILLED','LONG',f.now);f.event(5,'FILLED','SHORT');f.event(6);
  f.sql.exec("UPDATE strategy_live_account_snapshots SET position_keys_json='[\"AAAUSDT:SHORT\"]',seen=0");await recordFlatLiveFillCoverage(f.db,'owner','live-account',f.now);assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_fill_coverage').get().n,0);
  f.sql.prepare('UPDATE strategy_live_account_snapshots SET seen=?').run(f.now);await recordFlatLiveFillCoverage(f.db,'owner','live-account',f.now);
  assert.deepEqual(f.sql.prepare('SELECT event_id FROM live_order_fill_coverage').all().map(r=>r.event_id),[6]);
  await assert.rejects(reserveStrategyLivePlan(f.db,f.intent('LONG','still-unknown')),/OWNER_CONFLICT/);
 }finally{f.sql.close();}
});

test('later event revision invalidates old coverage instead of inheriting a stale release',async()=>{
 const f=setup();try{
  f.event(1);await recordFlatLiveFillCoverage(f.db,'owner','live-account',f.now);
  f.sql.prepare('UPDATE live_order_events SET updated_at=? WHERE id=1').run(f.now);
  f.sql.exec("UPDATE strategy_live_account_snapshots SET position_keys_json='[\"AAAUSDT:LONG\"]'");
  await recordFlatLiveFillCoverage(f.db,'owner','live-account',f.now);
  assert.equal(f.sql.prepare('SELECT event_updated_at FROM live_order_fill_coverage').get().event_updated_at,f.now-60000);
  await assert.rejects(reserveStrategyLivePlan(f.db,f.intent('SHORT','fresh')),/OWNER_CONFLICT/);
 }finally{f.sql.close();}
});
