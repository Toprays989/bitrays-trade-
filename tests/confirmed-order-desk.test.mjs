import test from 'node:test';
import assert from 'node:assert/strict';
import {initialState,nextTicket,settle} from '../lib/desk-plan.ts';
import {confirmedPlan} from '../lib/desk-confirmed-order.ts';
const rule=price=>({symbol:"SOLUSDT",price,minimum:.01,notional:.1,step:.01,tick:.01,time:Date.now()});
const plan=source=>confirmedPlan({policy:{source,take:[{triggerPercent:5,closePercent:50,closeQuantity:1},{triggerPercent:10,closePercent:100,closeQuantity:1}],stop:[],hardStop:10,activation:4,giveback:2,cancelAfterMs:60000},accountId:"paper",credentialId:1,symbol:"SOLUSDT",side:"LONG",type:"MARKET",price:0,quantity:2,leverage:1,cap:300});
test("confirmed risk levels and trailing stop use actual remaining quantity",()=>{
 const p=plan("SEMI_AUTO"),s={...initialState(),paused:false};
 s.ticket=nextTicket(p,s,rule(100));settle(p,s,rule(100),2,100,"FILLED");
 s.ticket=nextTicket(p,s,rule(106));assert.equal(s.ticket.size,1);settle(p,s,rule(106),1,106,"FILLED");
 assert.equal(nextTicket(p,s,rule(107)),undefined);
 s.ticket=nextTicket(p,s,rule(104));assert.equal(s.ticket.key,"STOP");assert.equal(s.ticket.size,1);
});
test("grid keeps crossed quantities and adds under the same owner",()=>{
 const p=plan("GRID"),s={...initialState(),paused:false};p.mode="GRID";
 p.entryGrid={prices:[90,95],quantities:[1,1],hysteresisBps:5,expiresAt:null};
 assert.equal(nextTicket(p,s,rule(100)),undefined);
 s.ticket=nextTicket(p,s,rule(89));assert.equal(s.ticket.key,"GRID1");settle(p,s,rule(89),1,89,"FILLED");
 s.ticket=nextTicket(p,s,rule(89));assert.equal(s.ticket.key,"ADD");settle(p,s,rule(89),1,89,"FILLED");
 assert.equal(s.leg.left,2);assert.equal(nextTicket(p,s,rule(89)),undefined);
 s.ticket=nextTicket(p,s,rule(94));assert.equal(s.ticket.key,"GAIN0");
 settle(p,s,rule(94),.5,94,"PARTIALLY_FILLED",false);
 settle(p,s,rule(94),.5,94,"PARTIALLY_FILLED",false);assert.equal(s.leg.left,1.5);
 settle(p,s,rule(94),1,94,"FILLED");assert.equal(s.leg.left,1);
 s.ticket=nextTicket(p,s,rule(99));assert.equal(s.ticket.key,"GAIN1");
 settle(p,s,rule(99),1,99,"FILLED");assert.ok(!s.leg);
});
