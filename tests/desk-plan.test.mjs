import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { initialState, levels, minimum, nextTicket, settle, validate, targets } from "../lib/desk-plan.ts";
import { krakenDeskTransport } from "../deploy/kraken-local-read.mjs";
const rule = (price=100)=>({price,symbol:"TESTUSDT",minimum:.01,tick:.1,step:.01,notional:5,time:Date.now()});
const plan = ()=>({mode:"GRID",name:"验收",venue:"BINANCE_USDM",symbol:"TESTUSDT",quantity:.1,side:"LONG",type:"MARKET",price:100,at:0,
 leverage:2,margin:"CROSSED",cap:20,take:8,stop:-20,split:false,start:5,end:15,parts:3,trail:false,floor:6,
 cells:3,hits:1,rounds:2,multiple:1,LONG:{enabled:true,low:90,high:100,minShift:1,maxShift:2},
 SHORT:{enabled:true,low:100,high:110,minShift:1,maxShift:2}});
const running=()=>({...initialState(),paused:false});
test("quote changes, min value, buffer, cap and precision are checked at trigger",()=>{
 assert.equal(minimum(rule()),.05);
 assert.equal(minimum(rule(),100,true),.06);
 assert.equal(validate(plan(),rule(50)),.11);
 for(const patch of [{cap:1},{multiple:6},{hits:0},{rounds:-1},{leverage:1.1},{stop:20},{parts:1,split:true},{split:true,trail:true,floor:10},{type:"LIMIT",mode:"MANUAL",price:99.93},{mode:"MANUAL",quantity:.056}])
   assert.throws(()=>validate({...plan(),...patch},rule()));
 assert.throws(()=>validate(plan(),{...rule(),time:Date.now()-16000}));
 assert.throws(()=>validate({...plan(),venue:"BINANCE_SPOT",leverage:1},rule()));
});
test("grid crossing uses one nearest cell, accounts for per-cell caps and skips stale samples",()=>{
 const s=running(),p=plan();
 assert.equal(nextTicket(p,s,rule(101)),undefined);
 const ticket=nextTicket(p,s,rule(94));assert.equal(ticket.key,"LONG1");
 s.ticket=ticket;assert.equal(nextTicket(p,s,rule(94)),undefined);
 settle(p,s,rule(),ticket.size,94,"FILLED");
 assert.equal(s.counts.LONG1,1);
 assert.equal(nextTicket(p,s,rule(95)),undefined);
 s.ticket=nextTicket(p,s,rule(98));assert.equal(s.ticket.close,true);
 settle(p,s,rule(),ticket.size,98,"FILLED");
 assert.equal(nextTicket(p,s,rule(96)),undefined);
 assert.equal(nextTicket(p,s,rule(94)),undefined);
 assert.equal(nextTicket(p,s,rule(105)).side,"SHORT");
 s.observed=Date.now()-90000;assert.equal(nextTicket(p,s,rule(91)),undefined);
});
test("rounds advance only after exits, shifts are directional and the last round ends",()=>{
 const p=plan();p.cells=1;p.SHORT.enabled=false;const s=running();
 assert.equal(levels(p,2,.1)[0].price,94.1);
 for(let i=0;i<2;i++){
  nextTicket(p,s,rule(100));s.ticket=nextTicket(p,s,rule(93));
  settle(p,s,rule(),s.ticket.size,93,"FILLED");
  s.ticket=nextTicket(p,s,rule(82));assert.equal(s.ticket.key,"STOP");
  settle(p,s,rule(),s.ticket.size,82,"FILLED");
 }
 assert.equal(s.done,true);assert.equal(s.total,2);
});
test("scheduled manual limit orders expire and do not replay after being claimed",()=>{
 const s=running(),p={...plan(),mode:"MANUAL",at:Date.now()+5000,type:"LIMIT",price:99.9};
 assert.equal(nextTicket(p,s,rule()),undefined);
 assert.throws(()=>nextTicket({...p,at:Date.now()-61000},s,rule()));
 p.at=Date.now()-1;s.ticket=nextTicket(p,s,rule());
 assert.equal(s.ticket.limit,99.9);assert.equal(nextTicket(p,s,rule()),undefined);
 settle(p,s,rule(),.04,99.9,"CANCELED");assert.equal(s.leg.left,.04);
 s.paused=true;assert.equal(nextTicket(p,s,rule(80)).size,.04);
});
test("split profits leave the rounding remainder for final exit, including retracement",()=>{
 const s=running(),p={...plan(),mode:"MANUAL",split:true,trail:true};
 assert.deepEqual(targets(p),[5,10,15]);
 s.ticket=nextTicket(p,s,rule());settle(p,s,rule(),.1,100,"FILLED");
 for(const px of [102.5,105]){
  s.ticket=nextTicket(p,s,rule(px));assert.equal(s.ticket.size,.03);settle(p,s,rule(),.03,px,"FILLED");
 }
 assert.equal(nextTicket(p,s,rule(103)).size,.04);
});
test("one active owner/account/symbol, immutable pending ID and independent accounts",()=>{
 const db=new DatabaseSync(":memory:");db.exec(readFileSync("drizzle/0091_desk_plans.sql","utf8"));
 const insert=db.prepare("INSERT INTO desk_plans VALUES(?, 'owner', ?, 'BTCUSDT', 'iv', '{}','{}',1,1,0,0,0)");
 insert.run("one","a");assert.throws(()=>insert.run("two","a"));insert.run("three","b");
 db.exec("INSERT INTO desk_plans SELECT 'grid',owner,account,symbol,credential_iv,config,state,0,1,0,0,0 FROM desk_plans WHERE id='one'");
 const start=db.prepare("UPDATE OR IGNORE desk_plans SET active=1,revision=revision+1 WHERE id='grid' AND revision=1");
 assert.equal(start.run().changes,0);
 assert.equal(db.prepare("SELECT active FROM desk_plans WHERE id='grid'").get().active,0);
 db.exec("UPDATE desk_plans SET active=0 WHERE id='one'");
 assert.equal(start.run().changes,1);
 const claim=db.prepare("UPDATE desk_plans SET revision=revision+1 WHERE id='one' AND revision=1");
 assert.equal(claim.run().changes,1);assert.equal(claim.run().changes,0);db.close();
});
test("Kraken desk transport restricts signed paths and rejects credential forwarding",async t=>{
 const mock=t.mock.method(globalThis,"fetch",async(url,options)=>{
  assert.equal(options.redirect,"error");assert.equal(options.headers.has("Cookie"),false);
  return Response.json({result:"success"});
 });
 const base="https://futures.kraken.com/derivatives/api/v3/";
 const init={method:"POST",body:"test",headers:{APIKey:"fixture",Authent:"fixture",Cookie:"omit"}};
 for(const path of ["sendorder","cancelorder","orders/status"])
  assert.equal((await krakenDeskTransport(new Request(base+path,init))).status,200);
 for(const url of [base+"withdrawal",base+"sendorder?test","https://example.org/derivatives/api/v3/sendorder"])
  assert.equal((await krakenDeskTransport(new Request(url,init))).status,403);
 assert.equal(mock.mock.callCount(),3);
});

test("Kraken additions use actual fills, preserve exit policy and reject stale or unsafe requests",()=>{
 const p={...plan(),mode:"MANUAL",venue:"KRAKEN_FUTURES",leverage:1,split:true};
 const r={...rule(),notional:0};
 const make=()=>({...running(),leg:{price:100,original:.06,left:.06,taken:0,side:"LONG",trailing:false},addition:{size:.03,expires:Date.now()+10000}});
 const s=make();
 s.ticket=nextTicket(p,s,r);
 assert.equal(s.ticket.key,"ADD");
 assert.equal(s.addition,undefined);
 settle(p,s,r,.02,102,"CANCELED");
 assert.equal(s.leg.price,100.5);
 assert.equal(s.leg.left,.08);
 assert.equal(s.leg.original,.08);
 assert.equal(nextTicket(p,s,{...r,price:106}).size,.02);
 for(const size of [.001,.5,-1,0]){
   const x=make();x.addition.size=size;assert.throws(()=>nextTicket(p,x,r));
 }
 const expired=make(); expired.addition.expires=0;assert.throws(()=>nextTicket(p,expired,r));
 const reduced=make();reduced.leg.taken=1;assert.throws(()=>nextTicket(p,reduced,r));
 const stop=make();assert.equal(nextTicket(p,stop,{...r,price:75}).close,true);
 assert.equal(stop.addition,undefined);
 const tp=make();assert.equal(nextTicket(p,tp,{...r,price:107}).key,"TP");
 assert.equal(tp.addition,undefined);
});

test("native Kraken guards split exact units, round by direction and suppress local duplicates",async()=>{
 const {nativeOrders,nativeFields}=await import("../lib/desk-plan.ts");
 const p={...plan(),mode:"MANUAL",venue:"KRAKEN_FUTURES",symbol:"PF_AAVEUSD",leverage:1,split:true};
 const r={...rule(89.4),symbol:p.symbol,tick:.01,notional:0};
 for(const side of ["LONG","SHORT"]){
 const s={...running(),leg:{price:89.36,original:.04,left:.04,taken:0,side,trailing:false}};
 const orders=nativeOrders(p,s,r);
 assert.deepEqual(orders.map(x=>x.trigger),side==="LONG"?[71.49,93.83,98.3,102.77]:[107.23,84.89,80.42,75.95]);
 assert.deepEqual(orders.map(x=>x.size),[.04,.01,.01,.02]);
 for(const o of orders){
 const f=nativeFields(p.symbol,side,o);
 assert.equal(f.get("side"),side==="LONG"?"sell":"buy");
 assert.equal(f.get("reduceOnly"),"true");
 assert.equal(f.get("triggerSignal"),"mark");
 assert.equal(f.get("orderType"),o===orders[0]?"stp":"take_profit");
 assert.equal(f.has("limitPrice"),false);
 }
 assert.throws(()=>nativeOrders({...p,trail:true},s,r));
 assert.throws(()=>nativeOrders(p,s,{...r,price:150}));
 s.native={orders};
 assert.throws(()=>nativeOrders(p,s,r));
 assert.equal(nextTicket(p,s,{...r,price:150}),undefined);
 s.forceClose=true;
 assert.equal(nextTicket(p,s,r).close,true);
 }
});

test("Kraken allocation migration preserves live plans and serializes same-symbol writes",()=>{
 const db=new DatabaseSync(":memory:");
 db.exec(readFileSync("drizzle/0091_desk_plans.sql","utf8"));
 const insert=db.prepare("INSERT OR IGNORE INTO desk_plans VALUES(?, 'owner', ?, 'PF_AAVEUSD', 'iv', ?,?,1,1,0,0,0)");
 const add=(id,mode,account="a",state={},type="MARKET",venue="KRAKEN_FUTURES")=>insert.run(id,account,JSON.stringify({mode,type,venue}),JSON.stringify(state)).changes;
 assert.equal(add("manual","MANUAL"),1);
 db.exec(readFileSync("drizzle/0092_kraken_allocations.sql","utf8"));
 assert.equal(add("grid","GRID"),1);
 assert.equal(add("grid2","GRID"),0);
 const update=db.prepare("UPDATE OR IGNORE desk_plans SET state=? WHERE id=?");
 assert.equal(update.run('{"native":{}}',"manual").changes,0);
 assert.equal(update.run('{"ticket":{}}',"manual").changes,1);
 assert.equal(update.run('{"ticket":{}}',"grid").changes,0);
 assert.equal(update.run('{}',"manual").changes,1);
 assert.equal(update.run('{"ticket":{}}',"grid").changes,1);
 assert.equal(add("protected","MANUAL","b",{native:{}}),1);
 assert.equal(add("blocked","GRID","b"),0);
 assert.equal(add("limit","MANUAL","c",{},"LIMIT"),1);
 assert.equal(add("blocked2","GRID","c"),0);
 assert.equal(add("other","MANUAL","d",{},"MARKET","BINANCE_USDM"),1);
 assert.equal(add("blocked3","GRID","d",{},"MARKET","BINANCE_USDM"),0);
 db.close();
});
test("same-direction plans own their cost, quantity, exits and realized gross",async()=>{
 const {allocatedSize,shareable}=await import("../lib/desk-plan.ts");
 const grid={...plan(),venue:"KRAKEN_FUTURES",symbol:"PF_AAVEUSD",leverage:1,cap:10};
 const manual={...grid,mode:"MANUAL"};
 const leg={side:"LONG",price:95,original:.06,left:.06,taken:0,trailing:false};
 const m={...running(),leg:{...leg,left:.03,original:.03,price:90}};
 assert.equal(shareable(grid,{config:manual,state:m}),true);
 assert.equal(shareable(grid,{config:manual,state:{...m,native:{}}}),false);
 assert.equal(allocatedSize([leg,m.leg],"LONG"),.09);
 assert.throws(()=>allocatedSize([leg,m.leg],"SHORT"));
 const r={...rule(99),symbol:grid.symbol,notional:0};
 m.ticket=nextTicket(manual,m,r);
 assert.equal(m.ticket.size,.03);
 settle(manual,m,r,.03,99,"FILLED");
 assert.equal(m.realizedGross,.27);
 assert.equal(allocatedSize([leg,m.leg],"LONG"),.06);
 assert.equal(leg.price,95);
 assert.equal(nextTicket(grid,{...running(),leg},r),undefined);
});

test("terminal partial TP only retries the residual at its target, partial stop stays protective",()=>{
 const s=running(),p={...plan(),mode:"MANUAL",split:true};
 s.ticket=nextTicket(p,s,rule());settle(p,s,rule(),.1,100,"FILLED");
 s.ticket=nextTicket(p,s,rule(103));assert.equal(s.ticket.size,.03);
 settle(p,s,rule(),.01,103,"CANCELED");
 assert.equal(nextTicket(p,s,rule(101)),undefined);
 s.ticket=nextTicket(p,s,rule(103));assert.equal(s.ticket.size,.02);
 settle(p,s,rule(),.02,103,"FILLED");
 assert.equal(s.leg.taken,1);
 s.ticket=nextTicket(p,s,rule(105));assert.equal(s.ticket.size,.03);
 settle(p,s,rule(),.01,105,"EXPIRED");
 s.ticket=nextTicket(p,s,rule(89));assert.equal(s.ticket.size,.06);
 settle(p,s,rule(),.02,89,"CANCELED");
 s.ticket=nextTicket(p,s,rule(100));assert.equal(s.ticket.key,"STOP");
 assert.equal(s.ticket.size,.04);
 assert.equal(nextTicket(p,s,rule(100)),undefined);
 settle(p,s,rule(),.04,100,"FILLED");assert.equal(s.done,true);
});
