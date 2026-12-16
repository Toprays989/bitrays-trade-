import test from 'node:test';
import assert from 'node:assert/strict';
import {loadBinanceAccountWallet} from '../lib/binance-account-wallet.ts';
import {privateStateCacheTtl,privateStateCacheKey,mutatesPrivateAccountState} from '../deploy/binance-private-state-cache.mjs';

const balance={totalWalletBalance:'29.71464387',totalUnrealizedProfit:'-0.27600000',totalMarginBalance:'29.43864387',totalPositionInitialMargin:'8.57600000',totalOpenOrderInitialMargin:'0.00000000',availableBalance:'20.86264369'};
function reader(wallet=balance,config={canTrade:true}){const calls=[];return {calls,read:async path=>{calls.push(path);return {data:path==='/fapi/v3/account'?wallet:config,latencyMs:2,usedWeight:5};}};}

test('V3 balance without canTrade uses authoritative account configuration and preserves actual money',async()=>{
 const r=reader(),wallet=await loadBinanceAccountWallet(r.read);
 assert.equal(Object.hasOwn(balance,'canTrade'),false);assert.equal(wallet.canTrade,true);
 assert.equal(wallet.totalMarginBalance,29.43864387);assert.equal(wallet.availableBalance,20.86264369);
 assert.deepEqual(r.calls,['/fapi/v3/account','/fapi/v1/accountConfig']);
});
test('explicit exchange trading denial is never bypassed by balance or prior verification',async()=>{
 assert.equal((await loadBinanceAccountWallet(reader({...balance,canTrade:true},{canTrade:false}).read)).canTrade,false);
 assert.equal((await loadBinanceAccountWallet(reader({...balance,canTrade:false},{canTrade:true}).read)).canTrade,false);
});
test('missing or malformed permission fails closed instead of defaulting to true or false',async()=>{
 for(const canTrade of [undefined,null,'true','false',1])await assert.rejects(loadBinanceAccountWallet(reader(balance,{canTrade}).read),/明确的交易权限/);
 await assert.rejects(loadBinanceAccountWallet(reader({...balance,canTrade:'false'}).read),/权限字段无效/);
});
test('missing balance fields cannot become fictitious zeros, while genuine zero remains valid',async()=>{
 for(const availableBalance of [undefined,null,'','  ','NaN','Infinity'])await assert.rejects(loadBinanceAccountWallet(reader({...balance,availableBalance}).read),/availableBalance.*缺失或无效/);
 const wallet=await loadBinanceAccountWallet(reader({...balance,totalMarginBalance:'0',availableBalance:'0'}).read);
 assert.equal(wallet.totalMarginBalance,0);assert.equal(wallet.availableBalance,0);assert.equal(wallet.canTrade,true);
});
test('account configuration lookup failure does not fall back to a stale permission grant',async()=>{
 await assert.rejects(loadBinanceAccountWallet(async path=>{if(path==='/fapi/v1/accountConfig')throw Error('configuration unavailable');return {data:balance,latencyMs:0,usedWeight:0};}),/configuration unavailable/);
});
test('private config cache is short lived, key scoped, invalidated with account writes and never caches writes',()=>{
 assert.equal(privateStateCacheTtl('GET','/fapi/v1/accountConfig',true),30000);
 assert.equal(privateStateCacheTtl('GET','/fapi/v1/accountConfig',false),0);
 assert.equal(privateStateCacheTtl('POST','/fapi/v1/accountConfig',true),0);
 const base={environment:'live',pathname:'/fapi/v1/accountConfig',searchParams:new URLSearchParams(),apiKeyScope:'scope-a',epoch:0};
 assert.notEqual(privateStateCacheKey(base),privateStateCacheKey({...base,apiKeyScope:'scope-b'}));
 assert.notEqual(privateStateCacheKey(base),privateStateCacheKey({...base,epoch:1}));
 assert.equal(mutatesPrivateAccountState('POST','/fapi/v1/order'),true);
});
