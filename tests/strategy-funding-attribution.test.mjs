import test from 'node:test';
import assert from 'node:assert/strict';
import {attributeDirectionalFunding} from '../lib/strategy-funding-attribution.ts';
import {buildStrategyLiveSettlement} from '../lib/strategy-live-settlement.ts';
import {createFundingHistoryCache} from '../deploy/funding-history-cache.mjs';
const at=Date.UTC(2026,11,16,8),symbol='AAAUSDT';
const rates=[{symbol,fundingTime:at,fundingRate:'.001',markPrice:'100'}];
const orders=[{exchangeId:'entry',size:2,close:false,status:'FILLED'},{exchangeId:'exit',size:2,close:true,status:'FILLED'}];
const trade=(id,orderId,time,quantity,realizedPnl=0)=>({id,orderId,symbol,time,quantity,price:100,realizedPnl,commission:.02,commissionAsset:'USDT'});
const trades=new Map([['entry',[trade(1,'entry',at-60000,2)]],['exit',[trade(2,'exit',at+60000,2,2)]]]);
const funding=[{transactionId:'long-charge',income:-.2,asset:'USDT',time:at},{transactionId:'short-credit',income:.2,asset:'USDT',time:at}];

test('opposite legs allocate actual funding IDs independently using settled rate, sign, and held quantity',()=>{
 const long=attributeDirectionalFunding(symbol,'LONG',orders,trades,funding,rates),short=attributeDirectionalFunding(symbol,'SHORT',orders,trades,funding,rates);
 assert.deepEqual(long.map(f=>f.transactionId),['long-charge']);assert.deepEqual(short.map(f=>f.transactionId),['short-credit']);
 const l=buildStrategyLiveSettlement(symbol,orders,trades,long),s=buildStrategyLiveSettlement(symbol,orders,trades,short);
 assert.equal(l.netUsdt,1.76);assert.equal(s.netUsdt,2.16);assert.equal(l.fundingUsdt+s.fundingUsdt,0);assert.equal(l.netUsdt+s.netUsdt,3.92);
 const negative=[{...rates[0],fundingRate:'-.001'}];assert.equal(attributeDirectionalFunding(symbol,'LONG',orders,trades,funding,negative)[0].transactionId,'short-credit');
});

test('netted, delayed, missing, truncated or ambiguous funding never becomes a fabricated zero-fee settlement',()=>{
 assert.throws(()=>attributeDirectionalFunding(symbol,'LONG',orders,trades,[],rates),/金额尚未/);
 assert.throws(()=>attributeDirectionalFunding(symbol,'LONG',orders,trades,[{...funding[0],income:-.1}],rates),/金额尚未/);
 assert.throws(()=>attributeDirectionalFunding(symbol,'LONG',orders,trades,funding,[]),/唯一/);
 assert.throws(()=>attributeDirectionalFunding(symbol,'LONG',orders,trades,[{...funding[0],income:0}],rates),/零额/);
 assert.throws(()=>attributeDirectionalFunding(symbol,'LONG',orders,new Map([['entry',[]]]),funding,rates),/成交尚未完整/);
 const near=new Map(trades);near.set('entry',[trade(1,'entry',at,2)]);assert.throws(()=>attributeDirectionalFunding(symbol,'LONG',orders,near,funding,rates),/时点附近/);
});

test('funding after a partial exit uses the quantity actually held at the funding time',()=>{
 const partial=[{...orders[0]},{exchangeId:'partial',size:1,close:true,status:'FILLED'},{...orders[1],size:1}],t=new Map(trades);
 t.set('partial',[trade(3,'partial',at-10000,1)]);t.set('exit',[trade(2,'exit',at+60000,1)]);
 assert.equal(attributeDirectionalFunding(symbol,'LONG',partial,t,[{...funding[0],income:-.1}],rates)[0].income,-.1);
});

test('shared funding history cache deduplicates symbols/days and rejects incomplete or failed histories',async()=>{
 let clock=at+120000,calls=0;
 const load=createFundingHistoryCache(async(s)=>{calls++;return rates.map(r=>({...r,symbol:s}));},()=>clock);
 const rows=await Promise.all(Array.from({length:20},()=>load(symbol,at-60000,at+60000)));assert.equal(calls,1);assert.equal(rows[0].length,1);
 await load('BBBUSDT',at-60000,at+60000);assert.equal(calls,2);clock+=60001;await load(symbol,at-60000,at+60000);assert.equal(calls,2);clock+=240000;await load(symbol,at-60000,at+60000);assert.equal(calls,3);
 let failures=0;const bad=createFundingHistoryCache(async()=>{failures++;return Array(200).fill(rates[0]);},()=>clock);await assert.rejects(bad(symbol,at-60000,at+60000),/不完整/);await assert.rejects(bad(symbol,at-60000,at+60000),/不完整/);assert.equal(failures,2);
 await assert.rejects(load(symbol,at-8*86400000,at),/范围/);
});
