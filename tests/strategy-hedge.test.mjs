import test from 'node:test';
import assert from 'node:assert/strict';
import {tradingFixture} from './helpers/trading-db.mjs';
import {executePaper} from '../lib/paper-ledger.ts';
import {runPaperCycle} from '../lib/paper-engine.ts';
import {parseStrategyRiskPolicy,runQuickPaperPipeline} from '../lib/strategy-paper-pipeline.ts';
import {parseLiveStrategyPolicy,buildStrategyDeskPlan} from '../lib/strategy-live-policy.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import {checkDeskDirectionalBook} from '../lib/desk-direction-book.ts';
import {quickExitPolicy,QUICK_TREND_MODEL,FIFTEEN_MINUTES as I} from '../lib/quick-three-minute.ts';
import {defaultTrendExitSettings} from '../lib/trend-scale-exit.ts';
import {nextTicket,settle} from '../lib/desk-plan.ts';
import {buildStrategyLiveSettlement} from '../lib/strategy-live-settlement.ts';
import {coordinateExit} from '../lib/unified-exit-coordinator.ts';

function paper(){const f=tradingFixture();const policy=parseStrategyRiskPolicy({...f.policy,model:QUICK_TREND_MODEL,maxPositions:1,orderNotionalUsdt:25,maxGrossNotionalUsdt:50,holdMs:900000,allowedSymbols:['AAAUSDT','BBBUSDT']});f.bind(1,{policy_json:JSON.stringify(policy)});f.bind(2,{policy_json:JSON.stringify(policy)});
 const entry=(direction,patch={})=>executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'AAAUSDT',direction,quantity:2,price:10,requestId:'hedge-entry-'+direction,strategyId:1,configVersion:1,bindingRevision:1,managerKey:'STRATEGY:1',exitPolicy:{...quickExitPolicy(direction==='LONG'?8:12,{...defaultTrendExitSettings(),mode:'FULL_NET'}),quantityRule:{quantityStep:1,minOrderQty:1,minNotionalUsdt:5}},stopLossPlan:[direction==='LONG'?7:13],...patch});return {...f,entry};}

test('PAPER opposite entries reserve both gross amounts, keep separate IDs, and background exits settle each direction independently',async()=>{
 const f=paper();try{
  const both=await Promise.all([f.entry('LONG'),f.entry('SHORT')]);assert.ok(both.every(x=>x.order.status==='FILLED'));
  const rows=f.sql.prepare("SELECT * FROM paper_positions WHERE status='OPEN' ORDER BY id").all();assert.equal(rows.length,2);assert.notEqual(rows[0].id,rows[1].id);assert.ok(Math.abs(f.sql.prepare('SELECT available_balance_usdt n FROM paper_accounts').get().n-959.984)<1e-8);
  assert.equal((await f.entry('LONG')).replayed,true);
  await assert.rejects(f.entry('LONG',{requestId:'same-direction-again'}),/同方向/);
  await assert.rejects(f.entry('SHORT',{symbol:'BBBUSDT',requestId:'second-symbol-full'}),/席位/);
  await assert.rejects(f.entry('SHORT',{strategyId:2,managerKey:'STRATEGY:2',requestId:'cross-strategy-short'}),/管理者|策略/);
  const long=rows.find(x=>x.direction==='LONG'),short=rows.find(x=>x.direction==='SHORT');
  f.sql.prepare('UPDATE paper_positions SET opened_at=?').run(Date.now()-180001);
  let cycle=await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',11]]),'owner');assert.equal(cycle.errors,0);assert.equal(cycle.closed,1);
  assert.equal(f.sql.prepare('SELECT status FROM paper_positions WHERE id=?').get(long.id).status,'CLOSED');assert.equal(f.sql.prepare('SELECT quantity FROM paper_positions WHERE id=?').get(short.id).quantity,2);
  cycle=await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',9]]),'owner');assert.equal(cycle.errors,0);assert.equal(cycle.closed,1);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM paper_positions WHERE status='OPEN'").get().n,0);
  const account=f.sql.prepare('SELECT balance_usdt b,available_balance_usdt a FROM paper_accounts').get();assert.ok(Math.abs(account.b-1003.968)<1e-8);assert.equal(account.a,account.b);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_fills').get().n,4);assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_events').get().n,0);
 }finally{f.sql.close();}
});

test('PAPER exit of one direction does not cancel the opposite pending entry, and gross/cash limits do not net hedges',async()=>{
 const f=paper();try{
  await f.entry('LONG');await f.entry('SHORT',{orderType:'LIMIT',limitPrice:11,requestId:'opposite-pending-entry'});
  const p=f.sql.prepare("SELECT * FROM paper_positions WHERE direction='LONG'").get();
  await executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'AAAUSDT',direction:'SHORT',quantity:1,price:11,requestId:'hedge-long-partial',reason:'TAKE_PROFIT',positionId:p.id,positionRevision:p.revision,managerKey:'STRATEGY:1',strategyId:1,configVersion:1});
  assert.equal(f.sql.prepare("SELECT status FROM paper_orders WHERE client_order_id=(SELECT client_order_id FROM paper_execution_events WHERE request_key LIKE '%opposite-pending-entry')").get().status,'NEW');
  assert.equal(f.sql.prepare('SELECT quantity FROM paper_positions WHERE id=?').get(p.id).quantity,1);
 }finally{f.sql.close();}
 const g=paper();try{g.sql.exec('UPDATE paper_accounts SET balance_usdt=30,available_balance_usdt=30');await g.entry('LONG');await assert.rejects(g.entry('SHORT'),/保证金不足/);assert.equal(g.sql.prepare("SELECT count(*) n FROM paper_positions WHERE status='OPEN'").get().n,1);}finally{g.sql.close();}
 const h=paper();try{h.sql.exec("UPDATE strategy_execution_bindings SET policy_json=json_set(policy_json,'$.maxGrossNotionalUsdt',30)");await h.entry('LONG');await assert.rejects(h.entry('SHORT'),/敞口/);}finally{h.sql.close();}
});

test('trend change opens the opposite PAPER direction on a new candle without closing the original leg or repeating the candle',async()=>{
 const f=paper();try{
  let now=Math.floor(Date.now()/I)*I+30000;
  const market=direction=>[{symbol:'AAAUSDT',price:10,time:now,rule:{quantityStep:1,minOrderQty:1,minNotionalUsdt:5},candles:[0,1,2].map(i=>({openTime:Math.floor(now/I)*I-(3-i)*I,closeTime:Math.floor(now/I)*I-(2-i)*I-1,open:direction==='LONG'?9:11,close:10,high:12,low:8}))}];
  const binding=f.sql.prepare('SELECT * FROM strategy_execution_bindings WHERE strategy_id=1').get();
  assert.equal((await runQuickPaperPipeline(f.db,binding,market('LONG'),now)).decisions[0].outcome,'FILLED');now+=I;
  assert.equal((await runQuickPaperPipeline(f.db,binding,market('SHORT'),now)).decisions[0].outcome,'FILLED');
  assert.equal(f.sql.prepare("SELECT count(*) n FROM paper_positions WHERE status='OPEN'").get().n,2);
  await runQuickPaperPipeline(f.db,binding,market('SHORT'),now);assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,2);
 }finally{f.sql.close();}
});

function live(){const f=tradingFixture(),now=Date.now(),policy=parseLiveStrategyPolicy({...f.policy,model:QUICK_TREND_MODEL,maxPositions:1,orderNotionalUsdt:20,maxGrossNotionalUsdt:40,leverage:5,stopLossPercent:1});f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});f.sql.prepare("INSERT INTO strategy_live_account_snapshots VALUES('owner','live-account','day',100,100,100,100,0,?,'[]')").run(now);
 const rule={symbol:'AAAUSDT',price:10,high:11,low:9,step:1,tick:.01,minimum:1,notional:5,time:now};
 const intent=(side,key,patch={})=>({owner:'owner',accountId:'live-account',credentialIv:'iv',strategyId:1,configVersion:1,bindingRevision:1,signalId:key,policy,...buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:key,accountId:'live-account',credentialId:1,policy,rule,signalAt:now,signal:{symbol:'AAAUSDT',direction:side,structurePrice:side==='LONG'?8:12,candleAt:now,signalAt:now}}),reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5,...patch});return {...f,intent,rule};}

test('LIVE atomic hedge reservations share one symbol seat but sum both exposures; same-direction and cross-owner races fail',async()=>{
 const f=live();try{
  const inputs=[f.intent('LONG','long'),f.intent('SHORT','short'),f.intent('LONG','duplicate-long')],result=await Promise.allSettled(inputs.map(x=>reserveStrategyLivePlan(f.db,x)));
  assert.equal(result.filter(r=>r.status==='fulfilled').length,2);assert.equal(f.sql.prepare('SELECT count(*) n,count(DISTINCT symbol) symbols,SUM(json_extract(config,\'$.cap\')) gross FROM desk_plans WHERE active=1').get().gross,40);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM position_management_owners').get().n,2);
  const foreign=f.intent('SHORT','foreign-strategy');foreign.plan.strategy.id=2;
  assert.throws(()=>f.sql.prepare('INSERT INTO desk_plans(id,owner,account,symbol,credential_iv,config,state,active,due,updated) VALUES(?,?,?,?,?,?,?,1,0,0)').run('foreign','owner','live-account','AAAUSDT','iv',JSON.stringify(foreign.plan),'{}'),/DIRECTION_OWNER/);
  for(const input of inputs.slice(0,2)){
   const d=f.sql.prepare('SELECT * FROM desk_plans WHERE id=(SELECT desk_plan_id FROM strategy_live_jobs WHERE signal_id=?)').get(input.signalId),p=JSON.parse(d.config),s=JSON.parse(d.state);
   s.ticket=nextTicket(p,s,f.rule);s.ticket.exchangeId='entry-'+p.side;settle(p,s,f.rule,2,10,'FILLED');
   s.ticket={id:'exit-'+p.side,exchangeId:'exit-'+p.side,side:p.side,size:2,close:true,key:'STOP',sent:Date.now()};settle(p,s,f.rule,2,p.side==='LONG'?11:9,'FILLED');
   const trades=new Map(s.history.map(h=>[h.exchangeId,[{id:h.close?2:1,orderId:h.exchangeId,symbol:p.symbol,quantity:2,price:h.price,realizedPnl:h.close?2:0,commission:.01,commissionAsset:'USDT',time:Date.now()}]]));
   assert.equal(buildStrategyLiveSettlement(p.symbol,s.history,trades,[]).netUsdt,1.98);
   f.sql.prepare('UPDATE desk_plans SET state=?,active=0 WHERE id=?').run(JSON.stringify(s),d.id);
   if(p.side==='LONG')assert.equal(f.sql.prepare("SELECT count(*) n FROM desk_plans WHERE active=1 AND json_extract(config,'$.side')='SHORT'").get().n,1);
  }
  assert.equal(f.sql.prepare('SELECT count(*) n FROM position_management_owners').get().n,0);
  assert.equal((await reserveStrategyLivePlan(f.db,inputs[0])).replayed,true);
 }finally{f.sql.close();}
 const g=live();try{const p=g.intent('LONG','first');p.policy.maxGrossNotionalUsdt=30;g.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=?').run(JSON.stringify(p.policy));await reserveStrategyLivePlan(g.db,p);await assert.rejects(reserveStrategyLivePlan(g.db,g.intent('SHORT','second',{policy:p.policy})),/敞口/);}finally{g.sql.close();}
});

test('rollout gate blocks new opposite LIVE admission while existing directional exits remain writable',async()=>{
 const f=live();try{await reserveStrategyLivePlan(f.db,f.intent('LONG','long'));f.sql.exec('UPDATE strategy_directional_rollout SET live_enabled=0');await assert.rejects(reserveStrategyLivePlan(f.db,f.intent('SHORT','short')),/DIRECTION_OWNER/);assert.equal(f.sql.prepare('SELECT count(*) n FROM strategy_live_jobs').get().n,1);}finally{f.sql.close();}
});

test('directional migration preserves Kraken manual/grid allocations and preserves writes to both existing legs when entry rollout closes',async()=>{
 const f=live();try{
  const insert=f.sql.prepare('INSERT INTO desk_plans(id,owner,account,symbol,credential_iv,config,state,active,due,updated) VALUES(?,?,?,?,?,?,?,1,0,0)');
  for(const mode of ['MANUAL','GRID'])insert.run('kraken-'+mode,'owner','kraken','PF_TESTUSD','iv',JSON.stringify({venue:'KRAKEN_FUTURES',type:'MARKET',mode,side:'LONG'}),'{}');
  assert.equal(f.sql.prepare("SELECT count(*) n FROM desk_plans WHERE account='kraken'").get().n,2);
  await reserveStrategyLivePlan(f.db,f.intent('LONG','long'));await reserveStrategyLivePlan(f.db,f.intent('SHORT','short'));
  f.sql.exec('UPDATE strategy_directional_rollout SET live_enabled=0; UPDATE desk_plans SET active=active,revision=revision+1');
  assert.equal(f.sql.prepare("SELECT count(*) n FROM desk_plans WHERE account='live-account' AND active=1").get().n,2);
 }finally{f.sql.close();}
});

test('Binance HEDGE book validates only the requested exit direction and rejects one-way or foreign opposite inventory',()=>{
 const plan={strategy:{exitPolicy:{model:QUICK_TREND_MODEL}}},state={leg:{side:'LONG',left:2}},ticket={side:'LONG',close:true};
 const input={plan,state,ticket,hedgeMode:true,positions:[{positionSide:'LONG',quantity:2},{positionSide:'SHORT',quantity:7}],orders:[],peerClientIds:[]};
 assert.doesNotThrow(()=>checkDeskDirectionalBook(input));assert.throws(()=>checkDeskDirectionalBook({...input,hedgeMode:false}),/单向/);
 assert.throws(()=>checkDeskDirectionalBook({...input,positions:[{positionSide:'LONG',quantity:3}]}),/当前方向/);
 const entry={...input,state:{},ticket:{side:'LONG',close:false},positions:[{positionSide:'SHORT',quantity:7}]};assert.throws(()=>checkDeskDirectionalBook(entry),/未匹配/);
 assert.doesNotThrow(()=>checkDeskDirectionalBook({...entry,peer:{side:'SHORT',left:7},orders:[{positionSide:'SHORT',clientOrderId:'opposite'}],peerClientIds:['opposite']}));
 assert.throws(()=>checkDeskDirectionalBook({...entry,peer:{side:'SHORT',left:7},orders:[{positionSide:'LONG',clientOrderId:'foreign'}]}),/挂单/);
});

test('opposite LIVE exit commands have independent durable leases, partial exits and restart never replay the other leg',async()=>{
 const f=tradingFixture();try{
  const sends={LONG:0,SHORT:0},make=(side,id,quantity)=>({accountKey:'LIVE:owner:account',symbol:'AAAUSDT',side,requestId:id,quantity,orderType:'MARKET'});
  const transport=side=>({submit:async()=>{sends[side]++;return{data:{status:side==='LONG'?'PARTIALLY_FILLED':'FILLED',executedQty:side==='LONG'?'1':'2',orderId:'exchange-'+side},requestedQuantity:2};},lookup:async()=>({data:{status:'CANCELED',executedQty:'1',orderId:'exchange-LONG'},requestedQuantity:2})});
  await Promise.all([coordinateExit(f.db,make('LONG','long-exit',2),transport('LONG')),coordinateExit(f.db,make('SHORT','short-exit',2),transport('SHORT'))]);
  assert.equal(sends.LONG,1);assert.equal(sends.SHORT,1);
  assert.equal(f.sql.prepare("SELECT status FROM unified_exit_commands WHERE position_side='SHORT'").get().status,'COMPLETE');
  await assert.rejects(coordinateExit(f.db,make('LONG','long-exit',2),transport('LONG')),/已有退出|原仓位管理器/);
  await coordinateExit(f.db,make('LONG','long-remainder',1),{submit:async()=>({data:{status:'FILLED',executedQty:'1',orderId:'remaining'},requestedQuantity:1}),lookup:transport('LONG').lookup});
  assert.equal(f.sql.prepare("SELECT count(*) n FROM unified_exit_commands WHERE status IN ('PARTIAL','UNKNOWN','SUBMITTING')").get().n,0);
  assert.equal(sends.LONG,1);assert.equal(sends.SHORT,1);
 }finally{f.sql.close();}
});
