import test from 'node:test';
import assert from 'node:assert/strict';
import {createFundingQueryCache} from '../lib/funding-query-cache.ts';

test('20 symbols and concurrent settlement reads share one account funding request; accounts stay isolated',async()=>{
 const load=createFundingQueryCache(),now=Date.UTC(2026,11,16,14,40,1);let calls=0;
 const input={accountKey:'account1',symbol:'AAAUSDT',start:now-600000,end:now,now,query:async(from,until,symbol)=>{calls++;assert.equal(symbol,undefined);assert.equal(from,Date.UTC(2026,11,16));assert.equal(until,Date.UTC(2026,11,16,14,40,59,999));return[{symbol:'AAAUSDT',income:-1},{symbol:'BBBUSDT',income:2}];}};
 const rows=await Promise.all(Array.from({length:20},(_,i)=>load({...input,symbol:`S${i}USDT`,start:now-i*1000})));assert.equal(calls,1);assert.equal(rows[0].length,2);
 await load({...input,now:now+1000,end:now+1000,onObservedAt:at=>assert.equal(at,now)});
 await load({...input,accountKey:'account2'});assert.equal(calls,2);
 await load({...input,now:now+30000,end:now+30000});assert.equal(calls,3);
});

test('funding errors are not cached, history preserves symbol, and hour boundary refreshes',async()=>{
 const load=createFundingQueryCache(),now=Date.UTC(2026,11,16,14,59,50);let calls=0;
 const base={accountKey:'account',symbol:'AAAUSDT',start:now-10000,end:now,now,query:async()=>{calls++;throw Error('truncated');}};
 await assert.rejects(load(base),/truncated/);await assert.rejects(load(base),/truncated/);assert.equal(calls,2);
 await load({...base,query:async()=>[]});
 await load({...base,now:now+10000,end:now+10000,query:async()=>{calls++;return[];}});assert.equal(calls,3);
 await load({...base,start:now-86400001,query:async(from,until,symbol)=>{assert.equal(symbol,'AAAUSDT');assert.equal(from,now-86400001);assert.equal(until,now);return[];}});
});
