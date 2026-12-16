import {defaultTrendExitSettings} from '../lib/trend-scale-exit.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {minimumCompliantOrder,strategyEntryQuantity} from '../lib/strategy-order-sizing.ts';
import {parseStrategyRiskPolicy,runQuickPaperPipeline} from '../lib/strategy-paper-pipeline.ts';
import {parseLiveStrategyPolicy,buildStrategyDeskPlan} from '../lib/strategy-live-policy.ts';
import {tradingFixture} from './helpers/trading-db.mjs';
import {runPaperCycle} from '../lib/paper-engine.ts';
import {saveStrategyBinding} from '../lib/strategy-execution-binding.ts';
import {QUICK_TREND_MODEL,FIFTEEN_MINUTES as I} from '../lib/quick-three-minute.ts';

const rule={quantityStep:.1,minOrderQty:.1,minNotionalUsdt:5};
function row(){const now=Date.now(),b=Math.floor(now/I)*I;return {symbol:'AAAUSDT',price:10,time:now,rule:{quantityStep:1,minOrderQty:1,minNotionalUsdt:5},candles:[3,2,1].map(i=>({openTime:b-i*I,closeTime:b-(i-1)*I-1,open:11,high:12,low:8,close:10}))};}
function fixture(mode='EXCHANGE_MINIMUM',amount=20){const f=tradingFixture(),policy=parseStrategyRiskPolicy({...f.policy,model:QUICK_TREND_MODEL,holdMs:900000,sizingMode:mode,orderNotionalUsdt:amount});return {...f,policy,binding:f.bind(1,{policy_json:JSON.stringify(policy)})};}

test('minimum mode combines min quantity, min notional and step instead of treating leverage as size',()=>{
 assert.deepEqual(minimumCompliantOrder(80,rule),{quantity:.1,notional:8});
 const byValue=minimumCompliantOrder(55,{...rule,quantityStep:.01,minOrderQty:.01});
 assert.equal(byValue.quantity,.1);assert.equal(byValue.notional,5.5);
 assert.equal(strategyEntryQuantity(10,80,rule,'EXCHANGE_MINIMUM'),.1);
});
test('minimum mode never raises the configured notional ceiling to satisfy an exchange minimum',()=>{
 assert.throws(()=>strategyEntryQuantity(5,80,rule,'EXCHANGE_MINIMUM'),/超过单笔名义上限 5/);
 assert.throws(()=>strategyEntryQuantity(5,55,{...rule,quantityStep:.01,minOrderQty:.01},'EXCHANGE_MINIMUM'),/超过/);
 assert.throws(()=>strategyEntryQuantity(Number.NaN,80,rule,'EXCHANGE_MINIMUM'),/上限无效/);
});
test('fixed sizing remains the previous budget rounding; minimum sizing creates only the minimum order',()=>{
 const r={...rule,quantityStep:.1,minOrderQty:.1};
 assert.equal(strategyEntryQuantity(20,6,r),3.3);
 assert.equal(strategyEntryQuantity(20,6,r,'EXCHANGE_MINIMUM'),.9);
 assert.throws(()=>strategyEntryQuantity(5,6,r,'FIXED_NOTIONAL'),/低于最小/);
});
test('step alignment handles decimal boundaries and rejects missing cached rules',()=>{
 assert.equal(minimumCompliantOrder(3,{quantityStep:.1,minOrderQty:.1,minNotionalUsdt:.9}).quantity,.3);
 assert.equal(strategyEntryQuantity(.9,3,{quantityStep:.1,minOrderQty:.1,minNotionalUsdt:.9},'EXCHANGE_MINIMUM'),.3);
 for(const broken of [{...rule,quantityStep:0},{...rule,minOrderQty:Number.NaN},{...rule,minNotionalUsdt:-1}])assert.throws(()=>minimumCompliantOrder(10,broken),/规则缺失/);
 assert.throws(()=>strategyEntryQuantity(20,6,rule,'AUTO_GROW'),/模式无效/);
});
test('explicit fixed mode preserves old frozen policy JSON, while minimum mode persists explicitly',()=>{
 const f=fixture('FIXED_NOTIONAL');
 assert.equal(f.policy.sizingMode,undefined);
 assert.equal(JSON.stringify(parseStrategyRiskPolicy({...f.policy,sizingMode:'FIXED_NOTIONAL'})),JSON.stringify(f.policy));
 assert.equal(parseStrategyRiskPolicy({...f.policy,sizingMode:'EXCHANGE_MINIMUM'}).sizingMode,'EXCHANGE_MINIMUM');f.sql.close();
});
test('minimum PAPER entry, parallel replay and manager exit settle the real minimum quantity without LIVE transport',async()=>{
 const f=fixture(),market=row();f.policy.exitSettings={...defaultTrendExitSettings(),mode:'FULL_NET'};f.binding.policy_json=JSON.stringify(f.policy);f.sql.prepare('UPDATE strategy_execution_bindings SET policy_json=?').run(f.binding.policy_json);await Promise.all([runQuickPaperPipeline(f.db,f.binding,[market]),runQuickPaperPipeline(f.db,f.binding,[market])]);
 const p=f.sql.prepare('SELECT * FROM paper_positions').get();assert.equal(p.quantity,1);assert.equal(p.direction,'SHORT');
 assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,1);
 f.sql.exec(`UPDATE paper_positions SET opened_at=${Date.now()-181000}`);
 assert.equal((await runPaperCycle(f.db,async()=>new Map([['AAAUSDT',9.8]]))).closed,1);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_fills').get().n,2);f.sql.close();
});
test('insufficient minimum-order cap has no PAPER order side effect and no automatic amount increase',async()=>{
 const f=fixture('EXCHANGE_MINIMUM',5),out=await runQuickPaperPipeline(f.db,f.binding,[row()]);
 assert.equal(out.decisions[0].outcome,'BLOCKED');assert.match(out.decisions[0].reason,/超过单笔名义上限/);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM paper_orders').get().n,0);assert.equal(f.policy.orderNotionalUsdt,5);f.sql.close();
});
test('LIVE minimum plan uses the shared sizing function and keeps configured cap and protection',()=>{
 const f=fixture(),policy=parseLiveStrategyPolicy({...f.policy,leverage:5,stopLossPercent:1}),now=Date.now();
 const plan=buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'minimum-live-plan',accountId:'live-account',credentialId:1,policy,signalAt:now,now,rule:{symbol:'AAAUSDT',price:10,high:12,low:8,step:1,tick:.01,minimum:1,notional:5,time:now},signal:{symbol:'AAAUSDT',direction:'SHORT',referencePrice:10,signalAt:now,candleAt:now-I,structurePrice:12}}).plan;
 assert.equal(plan.quantity,1);assert.equal(plan.cap,10.1);assert.ok(plan.cap<=policy.orderNotionalUsdt);assert.equal(plan.side,'SHORT');assert.equal(plan.leverage,5);assert.ok(plan.strategy.exitPolicy);f.sql.close();
});
test('quantity mode cannot be changed underneath an existing strategy position',async()=>{
 const f=fixture('FIXED_NOTIONAL');await runQuickPaperPipeline(f.db,f.binding,[row()]);
 await assert.rejects(saveStrategyBinding(f.db,{strategyId:1,owner:'owner',accountId:'PAPER-TEST',environment:'PAPER',configVersion:1,policy:{...f.policy,sizingMode:'EXCHANGE_MINIMUM'},enabled:true,expectedRevision:1}),/冻结配置/);f.sql.close();
});

test('LIVE margin input multiplies by leverage on the server without reinterpreting stored legacy notional',()=>{
 const f=fixture('FIXED_NOTIONAL');
 const policy=parseLiveStrategyPolicy({...f.policy,orderNotionalUsdt:undefined,orderMarginUsdt:5,leverage:5,maxGrossNotionalUsdt:100,stopLossPercent:1});
 assert.equal(policy.orderNotionalUsdt,25);assert.equal(Object.hasOwn(policy,'orderMarginUsdt'),false);
 assert.equal(parseLiveStrategyPolicy({...f.policy,orderNotionalUsdt:5,leverage:5,stopLossPercent:1}).orderNotionalUsdt,5);
 assert.equal(parseLiveStrategyPolicy({...f.policy,orderNotionalUsdt:undefined,orderMarginUsdt:.1,leverage:3,stopLossPercent:1}).orderNotionalUsdt,.3);
 assert.throws(()=>parseLiveStrategyPolicy({...f.policy,orderNotionalUsdt:5,orderMarginUsdt:5,leverage:5,stopLossPercent:1}),/不一致/);f.sql.close();
});
test('fixed margin order cannot raise total exposure implicitly; minimum cap may exceed total but actual reservation cannot',()=>{
 const f=fixture('FIXED_NOTIONAL');
 assert.throws(()=>parseLiveStrategyPolicy({...f.policy,orderNotionalUsdt:undefined,orderMarginUsdt:5,leverage:5,maxGrossNotionalUsdt:20,stopLossPercent:1}),/25 USDT.*20 USDT/);
 const policy=parseLiveStrategyPolicy({...f.policy,sizingMode:'EXCHANGE_MINIMUM',orderNotionalUsdt:undefined,orderMarginUsdt:5,leverage:5,maxGrossNotionalUsdt:20,stopLossPercent:1});
 const now=Date.now(),input={strategyId:1,bindingRevision:1,configVersion:1,signalId:'minimum-margin-plan',accountId:'live-account',credentialId:1,policy,signalAt:now,now,rule:{symbol:'AAAUSDT',price:80,high:90,low:70,step:.1,tick:.01,minimum:.1,notional:5,time:now},signal:{symbol:'AAAUSDT',direction:'LONG',referencePrice:80,signalAt:now,candleAt:now-I,structurePrice:70}};
 const plan=buildStrategyDeskPlan(input).plan;assert.equal(plan.quantity,.1);assert.equal(plan.cap,8.08);assert.ok(plan.cap<=20);
 assert.throws(()=>buildStrategyDeskPlan({...input,policy:{...policy,maxGrossNotionalUsdt:7}}),/名义敞口预算/);f.sql.close();
});
test('invalid margin or leverage is rejected before constructing an executable plan',()=>{
 const f=fixture();for(const orderMarginUsdt of [0,-1,Number.NaN,Number.POSITIVE_INFINITY])assert.throws(()=>parseLiveStrategyPolicy({...f.policy,orderNotionalUsdt:undefined,orderMarginUsdt,leverage:5,stopLossPercent:1}),/保证金/);
 assert.throws(()=>parseLiveStrategyPolicy({...f.policy,orderMarginUsdt:5,leverage:0,stopLossPercent:1}),/杠杆/);f.sql.close();
});
