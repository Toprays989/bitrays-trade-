import test from 'node:test';
import assert from 'node:assert/strict';
import {initialState,nextTicket,settle} from '../lib/desk-plan.ts';

test('manual request follows a strategy exit through partial fills and reload',()=>{
 const p={mode:'MANUAL',venue:'BINANCE_USDM',accountId:'a',symbol:'X',side:'LONG',take:10,stop:-3,leverage:5,split:false, strategy:{id:9,exitPolicy:{trend:{mode:'TREND_SCALE_OUT'}}}};
 const r={symbol:'X',price:100,time:Date.now(),tick:.01,step:.01,minimum:.01,notional:1};
 const command={actor:'MANUAL',requestId:'request-1',user:'operator@example.test',requestedAt:r.time};
 const s={...initialState(),leg:{side:'LONG',price:100,original:1,left:1,taken:0,trailing:false},forceClose:true,manualExit:command};
 s.ticket=nextTicket(p,s,r);
 assert.deepEqual(s.ticket.manualExit,command);
 settle(p,s,r,.4,100,'PARTIALLY_FILLED',false);
 const restored=JSON.parse(JSON.stringify(s));
 settle(p,restored,r,1,100,'FILLED');
 assert.deepEqual(restored.history[0].manualExit,command);
 assert.equal(restored.history[0].exitActor,'MANUAL');
 assert.equal(p.strategy.id,9);
 assert.equal(restored.manualExit,undefined);
});
