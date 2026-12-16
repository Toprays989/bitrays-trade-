import test from 'node:test';
import assert from 'node:assert/strict';
import {tradingFixture} from './helpers/trading-db.mjs';
import {coordinateExit,requireConfirmedExit,ExitSubmissionUncertain,ExitDefinitelyNotFilled} from '../lib/unified-exit-coordinator.ts';
import {runStrategyPaperPipeline} from '../lib/strategy-paper-pipeline.ts';
import {executePaper,closePaper} from '../lib/paper-ledger.ts';
import {runPaperCycle} from '../lib/paper-engine.ts';
import {validateExecutionBinding} from '../lib/unified-trading-policy.ts';
import {saveStrategyBinding} from '../lib/strategy-execution-binding.ts';
import {mkdtempSync,unlinkSync,rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';

const exit=(extra={})=>({accountKey:'LIVE:owner:account',symbol:'AAAUSDT',side:'LONG',requestId:'exit-request-001',quantity:2,orderType:'MARKET',...extra});
const receipt=(status='FILLED',executedQty='2')=>({data:{status,executedQty,orderId:'exchange-order'},requestedQuantity:2});
const tick=()=>new Promise(r=>setImmediate(r));
test('one durable LIVE exit owner survives concurrent manual and automatic requests',async()=>{
 const f=tradingFixture();let send=0,release;const barrier=new Promise(r=>release=r);
 const t={submit:async()=>{send++;await barrier;return receipt();},lookup:async()=>receipt('NEW','0')};
 const first=coordinateExit(f.db,exit(),t);await tick();
 await assert.rejects(coordinateExit(f.db,exit({requestId:'competing-exit'}),t),/已有退出/);assert.equal(send,1);
 release();await first;await coordinateExit(f.db,exit(),t);assert.equal(send,1);
 await assert.rejects(coordinateExit(f.db,exit({quantity:3}),t),/交易意图/);f.sql.close();
});
test('ambiguous LIVE acknowledgement never resubmits and requires reconciliation after restart',async()=>{
 const f=tradingFixture();let sends=0;
 await assert.rejects(coordinateExit(f.db,exit(),{submit:async()=>{sends++;throw Error('network timeout after acceptance');},lookup:async()=>receipt()}),/timeout/);
 assert.equal(f.sql.prepare('SELECT status FROM unified_exit_commands').get().status,'UNKNOWN');
 await assert.rejects(coordinateExit(f.db,exit(),{submit:async()=>{sends++;return receipt();},lookup:async()=>receipt()}),/原仓位管理器/);
 assert.equal(sends,1);assert.equal(f.sql.prepare('SELECT status FROM unified_exit_commands').get().status,'COMPLETE');f.sql.close();
});
test('partial exits keep reservation until a terminal exchange receipt and stale replies cannot regress it',async()=>{
 const f=tradingFixture();let sends=0;
 const t={submit:async()=>{sends++;return receipt('PARTIALLY_FILLED','0.5');},lookup:async()=>receipt('PARTIALLY_FILLED','0.5')};
 await coordinateExit(f.db,exit(),t);
 await assert.rejects(coordinateExit(f.db,exit({requestId:'another-exit'}),t),/已有退出/);assert.equal(sends,1);
 await assert.rejects(coordinateExit(f.db,exit(),{...t,lookup:async()=>receipt('CANCELED','0.5')}),/已有退出/);
 await coordinateExit(f.db,exit({requestId:'remaining-exit',quantity:1.5}),{...t,submit:async()=>receipt('FILLED','1.5')});
 assert.equal(f.sql.prepare("SELECT count(*) n FROM unified_exit_commands WHERE status IN ('SUBMITTING','PARTIAL','UNKNOWN')").get().n,0);f.sql.close();
});

const market=(now,symbol='AAAUSDT')=>({symbol,eventAtMs:now,contractRule:{quantityStep:0.000001,minOrderQty:0.000001,minNotionalUsdt:1},dailyVolumeRank:1,markPrices:Array.from({length:11},(_,i)=>100-i),oneMinuteCandles:[{open:10,close:9},{open:9,close:8},{open:8,close:8.2}],currentMarkPrice:8.2});
test('strategy signal to PAPER fill to background exit settles without LIVE transport or slot duplication',async()=>{
 const f=tradingFixture(),binding=f.bind(),now=Date.now();
 const result=await runStrategyPaperPipeline(f.db,binding,[market(now)],new Map([['AAAUSDT',8.2]]),now);
 assert.equal(result.decisions[0].outcome,'FILLED');
 const p=f.sql.prepare("SELECT * FROM paper_positions WHERE status='OPEN'").get();assert.equal(p.manager_key,'STRATEGY:1');assert.equal(p.config_version,1);
 f.sql.exec('UPDATE strategy_execution_bindings SET enabled=0,revision=revision+1');
 await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',8.1]]));
 assert.equal(f.sql.prepare('SELECT status FROM paper_positions').get().status,'CLOSED');
 assert.equal(f.sql.prepare('SELECT exit_reason FROM paper_positions').get().exit_reason,'STRATEGY_EXIT');
 f.sql.exec('UPDATE strategy_execution_bindings SET enabled=1,revision=revision+1');
 const replay=await runStrategyPaperPipeline(f.db,{...binding,revision:3},[market(now)],new Map([['AAAUSDT',8.2]]),now);
 assert.equal(replay.decisions[0].outcome,'DUPLICATE');
 const a=f.sql.prepare('SELECT * FROM paper_accounts').get(),sum=f.sql.prepare('SELECT sum(gross_pnl_usdt-fee_usdt) delta FROM paper_execution_events').get();
 assert.ok(Math.abs(a.balance_usdt-1000-sum.delta)<1e-8);assert.equal(a.available_balance_usdt,a.balance_usdt);assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_fills').get().n,2);f.sql.close();
});
test('strategy and account risk budgets serialize concurrent entries and preserve manager ownership',async()=>{
 const f=tradingFixture(),binding=f.bind(1,{policy_json:JSON.stringify({...f.policy,maxPositions:1})});
 const order=symbol=>({owner:'owner',accountId:'PAPER-TEST',symbol,direction:'LONG',quantity:2,price:10,requestId:crypto.randomUUID(),strategyId:1,configVersion:1,managerKey:'STRATEGY:1',bindingRevision:binding.revision});
 const out=await Promise.allSettled([executePaper(f.db,order('AAAUSDT')),executePaper(f.db,order('BBBUSDT'))]);
 assert.equal(out.filter(x=>x.status==='fulfilled').length,1);
 const p=f.sql.prepare("SELECT * FROM paper_positions WHERE status='OPEN'").get();
 await assert.rejects(executePaper(f.db,{...order(p.symbol),managerKey:'MANUAL',direction:'SHORT'}),/其他策略/);
 await closePaper(f.db,'owner',p.id,10,'MANUAL_CLOSE','manual-override-close');assert.equal(f.sql.prepare("SELECT count(*) n FROM paper_positions WHERE status='OPEN'").get().n,0);f.sql.close();
});
test('PAPER binding rejects LIVE and stale quotes, paused binding prevents entry and policy stays frozen',async()=>{
 const f=tradingFixture(),binding=f.bind(),now=Date.now();
 await assert.rejects(runStrategyPaperPipeline(f.db,{...binding,environment:'LIVE',account_id:'live-account'},[],new Map(),now),/拒绝 LIVE/);
 assert.throws(()=>validateExecutionBinding('LIVE','PAPER-TEST'),/不匹配/);
 const stale=await runStrategyPaperPipeline(f.db,binding,[market(now-6000)],new Map([['AAAUSDT',8.2]]),now);assert.equal(stale.decisions[0].outcome,'BLOCKED');
 f.sql.exec('UPDATE strategy_execution_bindings SET enabled=0,revision=revision+1');
 const result=await runStrategyPaperPipeline(f.db,binding,[market(now)],new Map([['AAAUSDT',8.2]]),now);assert.equal(result.decisions[0].outcome,'BLOCKED');
 assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,0);f.sql.close();
});

test('configuration changes race safely with fills and publication cannot overwrite an open position policy',async()=>{
 const f=tradingFixture();
 const binding=await saveStrategyBinding(f.db,{strategyId:1,owner:'owner',accountId:'PAPER-TEST',configVersion:1,policy:f.policy,enabled:true,expectedRevision:-1});
 const now=Date.now();await runStrategyPaperPipeline(f.db,binding,[market(now)],new Map([['AAAUSDT',8.2]]),now);
 await assert.rejects(saveStrategyBinding(f.db,{strategyId:1,owner:'owner',accountId:'PAPER-TEST',configVersion:1,policy:{...f.policy,holdMs:1000},enabled:true,expectedRevision:1}),/冻结配置/);
 f.sql.exec('UPDATE strategies SET published_version=2 WHERE id=1');
 await assert.rejects(saveStrategyBinding(f.db,{strategyId:1,owner:'owner',accountId:'PAPER-TEST',configVersion:1,policy:f.policy,enabled:true,expectedRevision:1}),/版本/);
 const p=f.sql.prepare('SELECT * FROM paper_positions').get();assert.equal(p.config_version,1);assert.equal(JSON.parse(p.exit_policy_json).holdMs,180000);f.sql.close();
});

test('pausing cancels unmarketable strategy limits without quotes and releases account reservations',async()=>{
 const f=tradingFixture();f.bind();
 await executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'AAAUSDT',direction:'LONG',quantity:2,price:10,orderType:'LIMIT',limitPrice:5,requestId:'strategy-limit-01',strategyId:1,configVersion:1,managerKey:'STRATEGY:1',bindingRevision:1});
 assert.equal(f.sql.prepare('SELECT available_balance_usdt n FROM paper_accounts').get().n,990);
 f.sql.exec('UPDATE strategy_execution_bindings SET enabled=0,revision=revision+1');
 const result=await runPaperCycle(f.db,async()=>{throw Error('market unavailable');});assert.equal(result.errors,0);
 assert.equal(f.sql.prepare('SELECT status FROM paper_orders').get().status,'CANCELED');
 assert.equal(f.sql.prepare('SELECT available_balance_usdt n FROM paper_accounts').get().n,1000);f.sql.close();
});

test('definitive local rejection releases exit ownership while an accepted order with lost storage stays uncertain',async()=>{
 const f=tradingFixture();let count=0;
 await assert.rejects(coordinateExit(f.db,exit(),{submit:async()=>{throw Error('local no-position');},lookup:async()=>receipt(),definitelyNotSubmitted:e=>e.message==='local no-position'}),/no-position/);
 await coordinateExit(f.db,exit({requestId:'fresh-exit'}),{submit:async()=>{count++;return receipt();},lookup:async()=>receipt()});assert.equal(count,1);f.sql.close();
});

test('late NEW acknowledgement cannot replace a terminal reconciled fill',async()=>{
 const f=tradingFixture();let release;const pending=new Promise(r=>release=r);
 const transport={submit:async()=>{await pending;return receipt('NEW','0');},lookup:async()=>receipt()};
 const sent=coordinateExit(f.db,exit(),transport);await tick();
 await assert.rejects(coordinateExit(f.db,exit({requestId:'other-exit'}),transport),/已有退出/);
 release();await sent;assert.equal(f.sql.prepare('SELECT status FROM unified_exit_commands').get().status,'COMPLETE');
 assert.equal(f.sql.prepare('SELECT filled_quantity FROM unified_exit_commands').get().filled_quantity,2);f.sql.close();
});

test('NEW and partial exit acknowledgements never become requested-quantity fallback fills',()=>{
 assert.throws(()=>requireConfirmedExit(receipt('NEW','0')),ExitSubmissionUncertain);
 assert.throws(()=>requireConfirmedExit(receipt('PARTIALLY_FILLED','0.5')),ExitSubmissionUncertain);
 assert.throws(()=>requireConfirmedExit(receipt('FILLED','0')),ExitSubmissionUncertain);
 assert.throws(()=>requireConfirmedExit(receipt('CANCELED','0')),ExitDefinitelyNotFilled);
 assert.throws(()=>requireConfirmedExit(receipt('CANCELED','0.5')),ExitSubmissionUncertain);
 assert.equal(requireConfirmedExit(receipt('FILLED','0.5')).data.executedQty,'0.5');
});

test('account risk caps include queued orders across strategies before reserving money',async()=>{
 const f=tradingFixture();f.bind();f.bind(2);
 f.sql.exec('UPDATE paper_accounts SET max_gross_notional_usdt=25,max_entry_notional_usdt=20,max_open_positions=2');
 const first={owner:'owner',accountId:'PAPER-TEST',symbol:'AAAUSDT',direction:'LONG',quantity:2,price:10,requestId:'account-risk-001',strategyId:1,configVersion:1,managerKey:'STRATEGY:1',bindingRevision:1};
 await executePaper(f.db,first);
 await assert.rejects(executePaper(f.db,{...first,symbol:'BBBUSDT',requestId:'account-risk-002',strategyId:2,managerKey:'STRATEGY:2',orderType:'LIMIT',limitPrice:10}),/总敞口/);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,1);assert.equal(f.sql.prepare('SELECT available_balance_usdt n FROM paper_accounts').get().n,979.992);f.sql.close();
});

test('an independent process recovers an uncertain exit from disk without submitting another order',async()=>{
 const f=tradingFixture(),dir=mkdtempSync(join(tmpdir(),'unified-restart-')),file=join(dir,'ledger.sqlite');
 try{
  await assert.rejects(coordinateExit(f.db,exit(),{submit:async()=>{throw Error('ack lost');},lookup:async()=>receipt()}));
  f.sql.exec("VACUUM INTO '"+file.replaceAll("'","''")+"'");f.sql.close();
  const code=`import {DatabaseSync} from 'node:sqlite';import {databaseAdapter} from './tests/helpers/trading-db.mjs';import {coordinateExit} from './lib/unified-exit-coordinator.ts';const sql=new DatabaseSync(process.env.TEST_SQLITE_PATH);let sent=0;try{await coordinateExit(databaseAdapter(sql),${JSON.stringify(exit())},{submit:async()=>{sent++;throw Error('must not submit')},lookup:async()=>({data:{status:'FILLED',executedQty:'2'}})});}catch{}console.log(JSON.stringify({sent,status:sql.prepare('SELECT status FROM unified_exit_commands').get().status}));sql.close();`;
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',code],{cwd:process.cwd(),env:{...process.env,TEST_SQLITE_PATH:file},encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);assert.deepEqual(JSON.parse(child.stdout.trim()),{sent:0,status:'COMPLETE'});
 }finally{if(f.sql.isOpen)f.sql.close();unlinkSync(file);rmdirSync(dir);}
});

test('PAPER strategies obey cached exchange minimums without silently increasing the budget',async()=>{
 const f=tradingFixture(),binding=f.bind(),now=Date.now();
 const row={...market(now),contractRule:{quantityStep:10,minOrderQty:10,minNotionalUsdt:50}};
 const result=await runStrategyPaperPipeline(f.db,binding,[row],new Map([['AAAUSDT',8.2]]),now);
 assert.equal(result.decisions[0].outcome,'BLOCKED');assert.match(result.decisions[0].reason,/最小下单量/);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,0);
 assert.equal(f.sql.prepare('SELECT available_balance_usdt n FROM paper_accounts').get().n,1000);f.sql.close();
});
