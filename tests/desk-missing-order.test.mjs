import test from 'node:test';
import assert from 'node:assert/strict';
import {confirmMissingDeskEntry,runPreparedDeskEntry,DeskEntryNotSubmittedError} from '../lib/desk-missing-order.ts';
import {settle,nextTicket} from '../lib/desk-plan.ts';
import {buildStrategyLiveSettlement} from '../lib/strategy-live-settlement.ts';
import {buildStrategyDeskPlan,parseLiveStrategyPolicy} from '../lib/strategy-live-policy.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import {tradingFixture} from './helpers/trading-db.mjs';
const empty=async()=>({orders:[],trades:[],quantities:[]});
const ticket=(now)=>({id:'original-client',sent:now-600000,size:18,side:'LONG',key:'MANUAL',close:false});

test('missing entry requires two complete spaced observations, survives restart, never resends',async()=>{
 const now=Date.now();let t=ticket(now),reads=0;
 const input=()=>({ticket:t,hasPosition:false,hasProtection:false,now,inspect:async()=>{reads++;return empty();}});
 assert.equal(await confirmMissingDeskEntry(input()),false);
 t=JSON.parse(JSON.stringify(t));
 assert.equal(await confirmMissingDeskEntry({...input(),now:now+29999}),false);
 assert.equal(await confirmMissingDeskEntry({...input(),now:now+30000}),true);
 assert.equal(t.absenceEvidence.observations,2);assert.equal(t.id,'original-client');assert.equal(reads,3);
});

test('one not-found, any fill, position, protection, old order or incomplete query cannot free a seat',async()=>{
 const now=Date.now();
 for(const patch of [{ticket:{...ticket(now),close:true}},{ticket:{...ticket(now),exchangeId:'exchange'}},{ticket:{...ticket(now),booked:1}},{ticket:{...ticket(now),filled:1}},{hasPosition:true},{hasProtection:true},{ticket:{...ticket(now),sent:now-1000}},{ticket:{...ticket(now),sent:now-86400001}}]){
  let reads=0;assert.equal(await confirmMissingDeskEntry({ticket:ticket(now),hasPosition:false,hasProtection:false,now,inspect:async()=>{reads++;return empty();},...patch}),false);assert.equal(reads,0);
 }
 for(const evidence of [{orders:[{}],trades:[],quantities:[]},{orders:[],trades:[{}],quantities:[]},{orders:[],trades:[],quantities:[1]},{orders:[],trades:[],quantities:[NaN]}]){
  const t=ticket(now),input={ticket:t,hasPosition:false,hasProtection:false,now,inspect:empty};await confirmMissingDeskEntry(input);
  assert.equal(await confirmMissingDeskEntry({...input,now:now+30000,inspect:async()=>evidence}),false);assert.equal(t.absenceEvidence,undefined);
 }
 const t=ticket(now);await assert.rejects(confirmMissingDeskEntry({ticket:t,hasPosition:false,hasProtection:false,now,inspect:async()=>{throw Error('rate limited');}}),/rate limited/);assert.equal(t.absenceEvidence,undefined);
});

test('preparation failure is known unsent; a lost acknowledgement retains original uncertainty',async()=>{
 let orderCalls=0;
 await assert.rejects(runPreparedDeskEntry(async()=>{throw Object.assign(Error('leverage failed'),{code:-2027});}),e=>e instanceof DeskEntryNotSubmittedError&&e.code===-2027);
 const timeout=Error('lost acknowledgement');await assert.rejects(runPreparedDeskEntry(async mark=>{mark();orderCalls++;throw timeout;}),e=>e===timeout);
 assert.equal(orderCalls,1);
});

test('confirmed absent entry atomically releases reservation/owner, settles zero and cannot replay same signal',async()=>{
 const f=tradingFixture(),now=Date.now();try{
  const policy=parseLiveStrategyPolicy({...f.policy,maxPositions:1,leverage:1,stopLossPercent:1,takeProfitPercent:2,allowedSymbols:['AAAUSDT','BBBUSDT']});
  f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});
  f.sql.prepare("INSERT INTO strategy_live_account_snapshots(owner_email,account_id,day_key,opening_equity,peak_equity,equity,available,position_count,seen) VALUES('owner','live-account','day',100,100,100,100,0,?)").run(now);
  const rule={symbol:'AAAUSDT',price:10,high:11,low:9,step:1,tick:.01,minimum:1,notional:5,time:now};
  const make=(symbol,signalId)=>({owner:'owner',accountId:'live-account',credentialIv:'iv',strategyId:1,configVersion:1,bindingRevision:1,signalId,policy,...buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId,accountId:'live-account',credentialId:1,policy,rule:{...rule,symbol},signalAt:now}),reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5});
  const first=make('AAAUSDT','original-signal'),admitted=await reserveStrategyLivePlan(f.db,first);
  await assert.rejects(reserveStrategyLivePlan(f.db,make('BBBUSDT','next-signal')),/预留未通过/);
  const s=first.state,p=first.plan;s.ticket={...nextTicket(p,s,rule),sent:now-600000};
  await confirmMissingDeskEntry({ticket:s.ticket,hasPosition:false,hasProtection:false,now,inspect:empty});
  assert.equal(await confirmMissingDeskEntry({ticket:s.ticket,hasPosition:false,hasProtection:false,now:now+30000,inspect:empty}),true);
  settle(p,s,rule,0,0,'REJECTED');assert.equal(s.done,true);assert.equal(s.ticket,undefined);assert.equal(s.history[0].absenceEvidence.observations,2);
  f.sql.prepare('UPDATE desk_plans SET state=?,active=0 WHERE id=?').run(JSON.stringify(s),admitted.id);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM position_management_owners WHERE symbol='AAAUSDT'").get().n,0);
  const summary=buildStrategyLiveSettlement('AAAUSDT',s.history,new Map(),[]);assert.equal(summary.netUsdt,0);assert.equal(summary.tradeCount,0);
  assert.equal((await reserveStrategyLivePlan(f.db,first)).replayed,true);
  await reserveStrategyLivePlan(f.db,make('BBBUSDT','next-signal'));
  assert.equal(f.sql.prepare('SELECT count(*) n FROM desk_plans WHERE active=1').get().n,1);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_events').get().n,0);
 }finally{f.sql.close();}
});
