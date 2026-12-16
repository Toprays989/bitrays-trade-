import test from 'node:test';
import assert from 'node:assert/strict';
import {tradingFixture} from './helpers/trading-db.mjs';
import {parseStrategyRiskPolicy} from '../lib/strategy-paper-pipeline.ts';
import {parseLiveStrategyPolicy,buildStrategyDeskPlan} from '../lib/strategy-live-policy.ts';
import {QUICK_TREND_MODEL} from '../lib/quick-three-minute.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import {assertStrategyWalletBudget} from '../lib/strategy-live-wallet-budget.ts';
import {executePaper} from '../lib/paper-ledger.ts';
const symbols=Array.from({length:21},(_,i)=>`S${String(i).padStart(2,'0')}USDT`);

test('QUICK supports 1–20 contracts while retired raw quantity remains serialization-compatible only',()=>{
 const f=tradingFixture();try{
  const base={...f.policy,model:QUICK_TREND_MODEL,maxPositions:20,maxTotalQuantity:.001};
  const p=parseStrategyRiskPolicy(base);assert.equal(p.maxPositions,20);assert.equal(p.maxTotalQuantity,.001);assert.equal(JSON.stringify(parseStrategyRiskPolicy(p)),JSON.stringify(p));
  for(const n of [0,.5,20.5,21])assert.throws(()=>parseStrategyRiskPolicy({...base,maxPositions:n}),/合约数/);
  assert.throws(()=>parseStrategyRiskPolicy({...base,model:undefined,maxPositions:6}),/合约数/);
 }finally{f.sql.close();}
});

test('PAPER atomically limits a strategy to20, ignores account count and old quantity, keeps other strategy independent and manual gate intact',async()=>{
 const f=tradingFixture();try{
  const p=parseStrategyRiskPolicy({...f.policy,model:QUICK_TREND_MODEL,maxPositions:20,maxTotalQuantity:.001,allowedSymbols:[...symbols,'OTHERUSDT'],orderNotionalUsdt:15,maxGrossNotionalUsdt:250});f.bind(1,{policy_json:JSON.stringify(p)});f.bind(2,{policy_json:JSON.stringify(p)});
  f.sql.exec('UPDATE paper_accounts SET max_open_positions=1,max_entry_notional_usdt=100,max_gross_notional_usdt=1000');
  const enter=(symbol,id=1)=>executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol,direction:'LONG',quantity:20,price:.5,requestId:`strategy-seat-${id}-${symbol}`,strategyId:id,configVersion:1,bindingRevision:1,managerKey:`STRATEGY:${id}`});
  for(const symbol of symbols.slice(0,19))await enter(symbol);
  const final=await Promise.allSettled(symbols.slice(19).map(symbol=>enter(symbol)));assert.equal(final.filter(x=>x.status==='fulfilled').length,1);assert.match(final.find(x=>x.status==='rejected').reason.message,/席位/);
  assert.equal(f.sql.prepare("SELECT count(*) n FROM paper_positions WHERE manager_key='STRATEGY:1'").get().n,20);
  await enter('OTHERUSDT',2);assert.equal(f.sql.prepare("SELECT count(*) n FROM paper_positions WHERE manager_key='STRATEGY:2'").get().n,1);
  await assert.rejects(executePaper(f.db,{owner:'owner',accountId:'PAPER-TEST',symbol:'MANUALUSDT',direction:'LONG',quantity:20,price:.5,requestId:'manual-account-seat-check'}),/席位/);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_events').get().n,0);
 }finally{f.sql.close();}
});

test('LIVE admission and dispatch use strategy-specific seats and gross, ignoring account count and retired quantities',async()=>{
 const f=tradingFixture();try{
  const now=Date.now(),p=parseLiveStrategyPolicy({...f.policy,model:QUICK_TREND_MODEL,sizingMode:'EXCHANGE_MINIMUM',maxPositions:20,maxTotalQuantity:.001,allowedSymbols:[...symbols,'OTHERUSDT'],orderNotionalUsdt:2,maxGrossNotionalUsdt:100,leverage:5,stopLossPercent:1});
  f.bind(1,{environment:'LIVE',account_id:'live',policy_json:JSON.stringify(p)});f.bind(2,{environment:'LIVE',account_id:'live',policy_json:JSON.stringify(p)});
  f.sql.prepare("INSERT INTO strategy_live_account_snapshots VALUES('owner','live','day',1000,1000,1000,500,100,?,'[]')").run(now);
  f.sql.exec("CREATE TABLE trading_accounts(owner_email TEXT,account_id TEXT,reserve_percent REAL,max_open_positions INTEGER,equity_limit REAL,max_symbol_margin_percent REAL,daily_loss_limit_percent REAL);INSERT INTO trading_accounts VALUES('owner','live',0,1,1000,100,5)");
  const intent=(symbol,id=1)=>({owner:'owner',accountId:'live',credentialIv:'iv',strategyId:id,configVersion:1,bindingRevision:1,signalId:`live-seat-${id}-${symbol}`,policy:p,...buildStrategyDeskPlan({strategyId:id,bindingRevision:1,configVersion:1,signalId:`live-seat-${id}-${symbol}`,accountId:'live',credentialId:1,policy:p,rule:{symbol,price:1,high:2,low:.8,step:1,tick:.01,minimum:1,notional:1,time:Date.now()},signalAt:Date.now(),signal:{symbol,direction:'LONG',structurePrice:.8}}),reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:5});
  for(const symbol of symbols.slice(0,19))await reserveStrategyLivePlan(f.db,intent(symbol));
  const out=await Promise.allSettled(symbols.slice(19).map(symbol=>reserveStrategyLivePlan(f.db,intent(symbol))));assert.equal(out.filter(x=>x.status==='fulfilled').length,1);assert.match(out.find(x=>x.status==='rejected').reason.message,/策略持仓.*数量上限/);
  const row=f.sql.prepare('SELECT config FROM desk_plans LIMIT 1').get(),plan=JSON.parse(row.config),keys=Array.from({length:100},(_,i)=>`EXTERNAL${i}USDT:LONG`);
  await assertStrategyWalletBudget(f.db,'owner',plan,500,keys,1000);
  const lower={...p,maxPositions:19};f.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=? WHERE strategy_id=1').run(JSON.stringify(lower));await assert.rejects(assertStrategyWalletBudget(f.db,'owner',plan,500,keys,1000),/策略.*席位/);
  f.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=? WHERE strategy_id=1').run(JSON.stringify({...p,maxGrossNotionalUsdt:10}));await assert.rejects(assertStrategyWalletBudget(f.db,'owner',plan,500,keys,1000),/策略总名义敞口/);
  f.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=? WHERE strategy_id=1').run(JSON.stringify(p));await assert.rejects(assertStrategyWalletBudget(f.db,'owner',plan,0,keys,1000),/资金|保证金/);
  await reserveStrategyLivePlan(f.db,intent('OTHERUSDT',2));assert.equal(f.sql.prepare('SELECT count(*) n FROM strategy_live_jobs WHERE strategy_id=2').get().n,1);
 }finally{f.sql.close();}
});
