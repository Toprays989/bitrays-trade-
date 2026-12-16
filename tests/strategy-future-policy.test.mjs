import test from 'node:test';
import assert from 'node:assert/strict';
import {minimumCompliantOrder,strategyEntryQuantity} from '../lib/strategy-order-sizing.ts';
import {parseStrategyRiskPolicy,runQuickPaperPipeline} from '../lib/strategy-paper-pipeline.ts';
import {parseLiveStrategyPolicy,buildStrategyDeskPlan} from '../lib/strategy-live-policy.ts';
import {saveStrategyBinding} from '../lib/strategy-execution-binding.ts';
import {strategyEntryAllowed} from '../lib/strategy-live-dispatch-guard.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import {nextTicket,settle} from '../lib/desk-plan.ts';
import {executePaper} from '../lib/paper-ledger.ts';
import {runPaperCycle} from '../lib/paper-engine.ts';
import {tradingFixture} from './helpers/trading-db.mjs';
import {QUICK_TREND_MODEL,FIFTEEN_MINUTES as I} from '../lib/quick-three-minute.ts';
function market(symbol='AAAUSDT'){const now=Date.now(),b=Math.floor(now/I)*I;return {symbol,price:10,time:now,rule:{quantityStep:1,minOrderQty:1,minNotionalUsdt:5},candles:[3,2,1].map(i=>({openTime:b-i*I,closeTime:b-(i-1)*I-1,open:11,high:12,low:8,close:10}))};}
function fixture(){const f=tradingFixture();const policy=parseStrategyRiskPolicy({...f.policy,model:QUICK_TREND_MODEL,sizingMode:'EXCHANGE_MINIMUM',orderNotionalUsdt:40,maxGrossNotionalUsdt:100,stopLossPercent:1});return {...f,policy,binding:f.bind(1,{policy_json:JSON.stringify(policy)})};}
const save=(f,policy,revision=1,extra={})=>saveStrategyBinding(f.db,{strategyId:1,owner:'owner',accountId:'PAPER-TEST',environment:'PAPER',configVersion:1,policy,enabled:true,expectedRevision:revision,futureEntriesOnly:true,...extra});

test('minimum multiplier is integer 1–10, keeps step precision, and never becomes leverage or an implicit cap increase',()=>{
 const r={quantityStep:.1,minOrderQty:.1,minNotionalUsdt:5};
 for(let n=1;n<=10;n++)assert.equal(minimumCompliantOrder(55,r,n).quantity,n/10);
 assert.equal(strategyEntryQuantity(20,55,r,'EXCHANGE_MINIMUM',3),.3);
 assert.throws(()=>strategyEntryQuantity(20,55,r,'EXCHANGE_MINIMUM',4),/超过单笔名义上限/);
 for(const n of [0,-1,1.5,11,NaN,Infinity,'2',null])assert.throws(()=>minimumCompliantOrder(55,r,n),/倍数/);
 const f=fixture();try{assert.equal(JSON.stringify(parseStrategyRiskPolicy({...f.policy,minimumOrderMultiplier:1})),JSON.stringify(f.policy));assert.throws(()=>parseStrategyRiskPolicy({...f.policy,minimumOrderMultiplier:11}),/倍数/);assert.throws(()=>parseStrategyRiskPolicy({...f.policy,sizingMode:'FIXED_NOTIONAL',minimumOrderMultiplier:2}),/固定/);}finally{f.sql.close();}
});

test('same-account hot edit preserves a held PAPER policy, keeps running, rejects stale entry and applies new size only to next contract',async()=>{
 const f=fixture();try{
  await runQuickPaperPipeline(f.db,f.binding,[market()]);const original=f.sql.prepare('SELECT * FROM paper_positions').get();
  const updated=parseStrategyRiskPolicy({...f.policy,minimumOrderMultiplier:3,stopLossPercent:3});
  const binding=await save(f,updated);assert.equal(binding.enabled,1);assert.equal(binding.revision,2);
  assert.equal(f.sql.prepare('SELECT exit_policy_json FROM paper_positions').get().exit_policy_json,original.exit_policy_json);
  assert.equal(f.sql.prepare('SELECT stop_loss_plan_json FROM paper_positions').get().stop_loss_plan_json,original.stop_loss_plan_json);
  await assert.rejects(executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'BBBUSDT',direction:'SHORT',quantity:1,price:10,requestId:'stale-signal-multi',strategyId:1,configVersion:1,bindingRevision:1,managerKey:'STRATEGY:1'}),/绑定/);
  const out=await runQuickPaperPipeline(f.db,binding,[market('BBBUSDT')]);assert.equal(out.decisions.find(d=>d.symbol==='BBBUSDT').outcome,'FILLED');
  assert.equal(f.sql.prepare("SELECT quantity FROM paper_positions WHERE symbol='BBBUSDT'").get().quantity,3);
  assert.equal(f.sql.prepare("SELECT quantity FROM paper_positions WHERE symbol='AAAUSDT'").get().quantity,1);
  await save(f,{...updated,minimumOrderMultiplier:2},2,{enabled:false});
  await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',10.2],['BBBUSDT',10]]));
  assert.equal(f.sql.prepare("SELECT status FROM paper_positions WHERE symbol='AAAUSDT'").get().status,'CLOSED');
  assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_events').get().n,0);
 }finally{f.sql.close();}
});

test('hot edit invalidates queued PAPER entry, releases its reservation, and does not fill it under new policy',async()=>{
 const f=fixture();try{
  await executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'AAAUSDT',direction:'LONG',quantity:1,price:10,orderType:'LIMIT',limitPrice:5,requestId:'queued-before-hot',strategyId:1,configVersion:1,bindingRevision:1,managerKey:'STRATEGY:1'});
  const before=f.sql.prepare('SELECT available_balance_usdt FROM paper_accounts').get().available_balance_usdt;assert.equal(before,995);
  await save(f,{...f.policy,minimumOrderMultiplier:2});
  const result=await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',4]]));assert.equal(result.filled,0);assert.equal(result.errors,0);
  assert.equal(f.sql.prepare('SELECT status FROM paper_orders').get().status,'CANCELED');assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_positions').get().n,0);
  assert.equal(f.sql.prepare('SELECT available_balance_usdt FROM paper_accounts').get().available_balance_usdt,1000);
 }finally{f.sql.close();}
});

test('new strategy rule version can be published and bound while PAPER position retains old version and still exits',async()=>{
 const f=fixture();try{
  await runQuickPaperPipeline(f.db,f.binding,[market()]);f.sql.exec('UPDATE strategies SET published_version=2 WHERE id=1');
  const binding=await save(f,{...f.policy,minimumOrderMultiplier:2},1,{configVersion:2});assert.equal(binding.config_version,2);
  const p=f.sql.prepare('SELECT * FROM paper_positions').get();assert.equal(p.config_version,1);
  await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',12.1]]));assert.equal(f.sql.prepare('SELECT status FROM paper_positions').get().status,'CLOSED');
  await assert.rejects(save(f,f.policy,1,{configVersion:2}),/其他窗口/);
 }finally{f.sql.close();}
});

test('LIVE simulated held and sent DESK plans remain byte-identical during hot edit; frozen stop and settlement ownership continue',async()=>{
 const f=fixture();try{
  const now=Date.now(),policy=parseLiveStrategyPolicy({...f.policy,leverage:5,minimumOrderMultiplier:2});f.sql.exec('DELETE FROM strategy_execution_bindings');f.bind(1,{environment:'LIVE',account_id:'live',policy_json:JSON.stringify(policy)});
  f.sql.prepare("INSERT INTO strategy_live_account_snapshots(owner_email,account_id,day_key,opening_equity,peak_equity,equity,available,position_count,seen) VALUES('owner','live','day',100,100,100,100,0,?)").run(now);
  const rule={symbol:'AAAUSDT',price:10,high:12,low:8,step:1,tick:.01,minimum:1,notional:5,time:now};
  const built=buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'hot-live-frozen',accountId:'live',credentialId:1,policy,rule,signalAt:now,now,signal:{symbol:'AAAUSDT',direction:'SHORT',structurePrice:12}});
  const job=await reserveStrategyLivePlan(f.db,{...built,policy,strategyId:1,bindingRevision:1,configVersion:1,signalId:'hot-live-frozen',owner:'owner',accountId:'live',credentialIv:'iv',now,maxAccountPositions:5,reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5});
  const p=JSON.parse(f.sql.prepare('SELECT config FROM desk_plans').get().config),s=built.state;s.ticket=nextTicket(p,s,rule,now);s.ticket.exchangeId='exchange-entry';settle(p,s,rule,2,10,'FILLED');
  // A submitted exit stays attached to this frozen plan throughout the edit.
  s.ticket={id:'existing-exit',exchangeId:'exchange-exit',side:'SHORT',close:true,size:2,key:'STOP',sent:now};f.sql.prepare('UPDATE desk_plans SET state=?').run(JSON.stringify(s));
  const before=f.sql.prepare('SELECT config,state FROM desk_plans').get();
  f.sql.exec('UPDATE strategies SET published_version=2 WHERE id=1');
  const next=parseLiveStrategyPolicy({...policy,minimumOrderMultiplier:3,orderNotionalUsdt:40,stopLossPercent:3});
  await saveStrategyBinding(f.db,{strategyId:1,owner:'owner',accountId:'live',environment:'LIVE',configVersion:2,policy:next,enabled:true,expectedRevision:1,futureEntriesOnly:true});
  assert.deepEqual(f.sql.prepare('SELECT config,state FROM desk_plans').get(),before);assert.equal(await strategyEntryAllowed(f.db,'owner',p,now),false);
  assert.equal(p.strategy.configVersion,1);assert.equal(p.quantity,2);assert.equal(p.stop,-5);
  const other=buildStrategyDeskPlan({strategyId:1,bindingRevision:2,configVersion:2,signalId:'hot-live-next',accountId:'live',credentialId:1,policy:next,rule,signalAt:now,now,signal:{symbol:'AAAUSDT',direction:'SHORT',structurePrice:12}});assert.equal(other.plan.quantity,3);
  settle(p,s,rule,2,10.2,'FILLED');assert.equal(s.done,true);assert.equal(s.leg,undefined);assert.ok(job.id);
  await assert.rejects(saveStrategyBinding(f.db,{strategyId:1,owner:'owner',accountId:'another',environment:'LIVE',configVersion:2,policy:next,enabled:true,expectedRevision:2,futureEntriesOnly:true}),/不能切换账户/);
 }finally{f.sql.close();}
});

test('multiplied PAPER entry still respects gross exposure, total quantity, available cash and per-order margin ceilings',async()=>{
 for(const patch of [{maxGrossNotionalUsdt:15},{maxTotalQuantity:1.5},{orderNotionalUsdt:15}]){
  const f=fixture();try{const policy=parseStrategyRiskPolicy({...f.policy,minimumOrderMultiplier:2,...patch});f.binding.policy_json=JSON.stringify(policy);f.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=?').run(f.binding.policy_json);
   const out=await runQuickPaperPipeline(f.db,f.binding,[market()]);assert.equal(out.decisions[0].outcome,'BLOCKED');assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,0);
  }finally{f.sql.close();}
 }
});

test('entry claim racing a hot save cannot submit an old revision, and concurrent saves never overwrite each other',async()=>{
 const f=fixture();try{
  const original=f.db.batch.bind(f.db);let raced=false;
  f.db.batch=async statements=>{if(!raced){raced=true;await save(f,{...f.policy,minimumOrderMultiplier:2});}return original(statements);};
  const out=await runQuickPaperPipeline(f.db,f.binding,[market()]);assert.equal(out.decisions[0].outcome,'BLOCKED');assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,0);
  const writes=await Promise.allSettled([save(f,{...f.policy,minimumOrderMultiplier:3},2),save(f,{...f.policy,minimumOrderMultiplier:4},2)]);
  assert.equal(writes.filter(r=>r.status==='fulfilled').length,1);assert.equal(writes.filter(r=>r.status==='rejected').length,1);
 }finally{f.sql.close();}
});

test('multiplier never spends unavailable cash even when its notional and quantity budgets pass',async()=>{
 const f=fixture();try{
  const policy={...f.policy,minimumOrderMultiplier:2};f.binding.policy_json=JSON.stringify(policy);f.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=?').run(f.binding.policy_json);
  f.sql.exec('UPDATE paper_accounts SET balance_usdt=19,available_balance_usdt=19,ledger_opening_balance_usdt=19');
  const out=await runQuickPaperPipeline(f.db,f.binding,[market()]);assert.equal(out.decisions[0].outcome,'BLOCKED');assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,0);
 }finally{f.sql.close();}
});
