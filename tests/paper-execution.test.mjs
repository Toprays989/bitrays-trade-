import {gridProtectionPrices} from "../lib/desk-confirmed-order.ts";
import test from "node:test";
import paperLedgerReceipts from "../scripts/paper-ledger-receipts.cjs";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { executePaper,closePaper,changePaper } from "../lib/paper-ledger.ts";
import { runPaperCycle } from "../lib/paper-engine.ts";
import { checkPaperOrderProtection } from "../lib/paper-execution-model.ts";

test("PAPER confirmed entries require DESK protection before order admission", () => {
  for (const [entryPoint, sourceBusiness] of [["MANUAL_BOARD","MANUAL_ORDER"],["MANUAL_LEGACY","MANUAL_ORDER"],["SEMI_AUTO","SEMI_AUTO"],["MANUAL_GRID","GRID"]]) {
    for (const deskRisk of [undefined, null, false, []]) {
      assert.throws(() => checkPaperOrderProtection({entryPoint, sourceBusiness, deskRisk}), /DESK/);
      assert.throws(() => checkPaperOrderProtection({sourceBusiness, deskRisk}), /DESK/);
    }
    assert.throws(() => checkPaperOrderProtection({entryPoint, sourceBusiness:"PAPER_TRADING"}), /不一致/);
  }
  assert.throws(() => checkPaperOrderProtection({}), /来源/);
  checkPaperOrderProtection({sourceBusiness:"PAPER_TRADING"});
});

function fixture(){
 const sqlite=new DatabaseSync(":memory:");
 sqlite.exec("CREATE TABLE strategies(id INTEGER PRIMARY KEY,status TEXT)");
 for(const f of ['0087_paper_trading_core.sql','0088_paper_protection_plans.sql','0096_paper_execution_ledger.sql','0097_unified_trading_pipeline.sql','0101_paper_trend_exit_state.sql','0105_paper_partial_fills.sql'])sqlite.exec(readFileSync('drizzle/'+f,'utf8'));
 sqlite.exec("INSERT INTO paper_accounts(owner_email,account_id,name,initial_balance_usdt,balance_usdt,available_balance_usdt,fee_rate_bps,ledger_opening_balance_usdt,created_at,updated_at) VALUES('owner','PAPER-TEST','test',10000,10000,10000,4,10000,0,0),('other','PAPER-OTHER','other',10000,10000,10000,4,10000,0,0)");
 let fail=-1;
 const db={prepare(sql){return {sql,values:[],bind(...values){return {...this,values};},async first(){return sqlite.prepare(this.sql).get(...this.values)??null;},async all(){return {results:sqlite.prepare(this.sql).all(...this.values)};},async run(){return {meta:sqlite.prepare(this.sql).run(...this.values)};}};},async batch(statements){sqlite.exec('BEGIN IMMEDIATE');try{const results=statements.map((s,i)=>{if(i===fail)throw Error('injected failure');return {meta:sqlite.prepare(s.sql).run(...s.values)};});sqlite.exec('COMMIT');return results;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
 const position=()=>sqlite.prepare("SELECT * FROM paper_positions WHERE paper_account_id=1 AND status='OPEN'").get();
 const check=()=>{const a=sqlite.prepare('SELECT * FROM paper_accounts WHERE id=1').get();const e=sqlite.prepare('SELECT coalesce(SUM(gross_pnl_usdt-fee_usdt),0) delta FROM paper_execution_events WHERE paper_account_id=1').get();assert.ok(Math.abs(a.balance_usdt-a.ledger_opening_balance_usdt-e.delta)<1e-7);return a;};
 return {db,sqlite,position,check,setFailure:n=>{fail=n;}};
}
const intent=(extra={})=>({owner:'owner',accountId:'PAPER-TEST',symbol:'BTCUSDT',direction:'LONG',quantity:2,price:100,requestId:crypto.randomUUID(),...extra});
for(const sourceBusiness of ["MANUAL_ORDER","SEMI_AUTO"]){
 test(sourceBusiness+" partial receipt, duplicate, manual exit cancels remainder and settles both fees",async()=>{
  const {db,sqlite,position,check}=fixture();
  const base=intent({sourceBusiness,orderType:"LIMIT",limitPrice:100,exitPolicy:{model:"CONFIRMED_DESK",leverage:1,step:.01,minimum:.01,notional:1,confirmedOrder:{source:sourceBusiness==="SEMI_AUTO"?"SEMI_AUTO":"MANUAL",take:[],stop:[],hardStop:10,activation:0,giveback:0,cancelAfterMs:60000}}});
  const {order}=await executePaper(db,base);
  const fill={...base,orderType:"MARKET",pendingOrderId:order.id,quantity:.5,requestId:"match-000001"};
  await executePaper(db,fill);
  assert.equal((await executePaper(db,fill)).replayed,true);
  await executePaper(db,{...fill,requestId:"match-000002",quantity:.25,price:98});
  assert.equal(position().quantity,.75);
  const partial=sqlite.prepare("select * from paper_orders where id=?").get(order.id);
  assert.equal(partial.filled_quantity,.75);
  assert.equal(sqlite.prepare("select count(*) n from paper_fills f join paper_execution_events e on f.execution_event_id=e.event_id").get().n,2);
  assert.equal(partial.source_business,sourceBusiness);
  assert.ok(Math.abs(partial.average_price-74.5/.75)<1e-10);
  await closePaper(db,"owner",position().id,102,"MANUAL_CLOSE","exit-000001");
  const receipts=paperLedgerReceipts(sqlite,0,Date.now());
  assert.deepEqual(receipts,paperLedgerReceipts(sqlite,0,Date.now()));
  assert.equal(receipts.fills.length,3);
  assert.equal(receipts.refs.length,2);
  assert.equal(receipts.refs[1].actor,"MANUAL");
  assert.equal(receipts.refs[1].manualExit.user,"owner");
  assert.equal(receipts.refs[1].source,sourceBusiness==="MANUAL_ORDER"?"MANUAL":"SEMI_AUTO");
  assert.ok(Math.abs(receipts.fills.reduce((n,f)=>n+f.gross-f.fee,0)-1.9396)<1e-9);
  const account=check();
  assert.ok(Math.abs(account.balance_usdt-(10000+2-(74.5+76.5)*.0004))<1e-8);
  assert.equal(account.balance_usdt,account.available_balance_usdt);
  assert.equal(sqlite.prepare("select count(*) n from paper_fills").get().n,3);
  assert.equal(sqlite.prepare("select status from paper_orders where id=?").get(order.id).status,"CANCELED");
 });
}
test("confirmed DESK protects a partly filled order and settles the remaining position",async()=>{
 const {db,sqlite,position,check}=fixture();
 const policy={model:"CONFIRMED_DESK",quantity:2,leverage:1,step:.01,minimum:.01,notional:1,
   confirmedOrder:{source:"SEMI_AUTO",take:[{triggerPercent:5,closeQuantity:1},{triggerPercent:10,closeQuantity:1}],stop:[],hardStop:10,activation:5,giveback:2,cancelAfterMs:60000}};
 const base=intent({sourceBusiness:"SEMI_AUTO",orderType:"LIMIT",limitPrice:100,exitPolicy:policy});
 const {order}=await executePaper(db,base);
 await executePaper(db,{...base,pendingOrderId:order.id,orderType:"MARKET",quantity:1,requestId:"match-confirmed"});
 assert.equal((await runPaperCycle(db,marks(106))).errors,0);
 assert.equal(position().quantity,.5);
 assert.equal((await runPaperCycle(db,marks(103))).errors,0);
 assert.equal(position(),undefined);
 const a=check(); assert.equal(a.balance_usdt,a.available_balance_usdt);
 assert.ok(Math.abs(a.balance_usdt-10004.4182)<1e-8);
 assert.equal(sqlite.prepare("SELECT count(DISTINCT execution_event_id) n FROM paper_fills").get().n,3);
 sqlite.close();
});
test("PAPER grid books only crossed cells, retains the remaining reservation and releases it on manual close",async()=>{
 const {db,sqlite,position,check}=fixture();
 const policy={model:"CONFIRMED_DESK",quantity:2,leverage:2,minimum:.01,step:.01,notional:1,gridCells:[{price:99,size:1},{price:97,size:1}],
 confirmedOrder:{source:"GRID",stop:[],take:[],hardStop:50,activation:0,giveback:0,cancelAfterMs:180000}};
 await executePaper(db,intent({sourceBusiness:"GRID",exitPolicy:policy,orderType:"LIMIT",limitPrice:99}));
 assert.equal((await runPaperCycle(db,marks(99))).filled,1);
 assert.equal((await runPaperCycle(db,marks(99))).filled,0);
 assert.equal(position().quantity,1);
 await closePaper(db,"owner",position().id,101,"MANUAL_CLOSE","grid-test-close");
 const a=check();assert.equal(a.available_balance_usdt,a.balance_usdt);
 assert.ok(Math.abs(a.balance_usdt-10001.92)<1e-8);
 assert.equal(paperLedgerReceipts(sqlite,0,Date.now()).refs[1].source,"GRID");sqlite.close();
});
const marks=price=>async()=>new Map([['BTCUSDT',price]]);

test('PAPER open/add/partial reduce/close settles all gross PnL and fees with complete exit fills',async()=>{
 const f=fixture();await executePaper(f.db,intent());await executePaper(f.db,intent({price:110}));assert.equal(f.position().quantity,4);assert.equal(f.position().entry_price,105);
 await executePaper(f.db,intent({direction:'SHORT',quantity:1,price:120}));assert.equal(f.position().quantity,3);assert.equal(f.position().realized_pnl_usdt,15);f.check();
 await closePaper(f.db,'owner',f.position().id,90,'MANUAL_CLOSE','manual-close-001');assert.equal(f.position(),undefined);
 const a=f.check();assert.ok(Math.abs(a.balance_usdt-(10000-30-(200+220+120+270)*.0004))<1e-7);assert.equal(a.available_balance_usdt,a.balance_usdt);
 assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM paper_orders').get().n,4);assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM paper_fills').get().n,4);
 assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM paper_orders WHERE exit_reason='MANUAL_CLOSE' AND status='FILLED'").get().n,1);
 f.sqlite.close();
});

test('background engine closes TP and SL without a browser and survives repeat cycles',async()=>{
 for(const direction of ['LONG','SHORT'])for(const reason of ['TAKE_PROFIT','STOP_LOSS']){
 const f=fixture(),long=direction==='LONG';await executePaper(f.db,intent({direction,takeProfitPlan:[long?110:90],stopLossPlan:[long?90:110]}));
 const px=reason==='TAKE_PROFIT'?(long?111:89):(long?89:111);
 const result=await runPaperCycle(f.db,marks(px));assert.equal(result.closed,1);assert.equal(result.errors,0);assert.equal(f.position(),undefined);f.check();
 await runPaperCycle(f.db,marks(px));assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM paper_fills').get().n,2);
 assert.equal(f.sqlite.prepare('SELECT exit_reason FROM paper_positions').get().exit_reason,reason);f.sqlite.close();
 }
});

test('same request replay and simultaneous protection/manual close cannot double settle',async()=>{
 const f=fixture(),input=intent({takeProfitPlan:[110]});await Promise.all([executePaper(f.db,input),executePaper(f.db,input)]);
 assert.equal(f.position().quantity,2);assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM paper_fills').get().n,1);
 const p=f.position();await Promise.allSettled([closePaper(f.db,'owner',p.id,111,'MANUAL_CLOSE','close-manual-001'),closePaper(f.db,'owner',p.id,111,'TAKE_PROFIT','close-auto-001',p.revision)]);
 assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM paper_fills').get().n,2);assert.equal(f.position(),undefined);f.check();
 await assert.rejects(executePaper(f.db,{...input,quantity:3}),/不能更改/);f.sqlite.close();
});

test('atomic failure rolls back order, fill, position, event and balance before a safe retry',async()=>{
 const f=fixture(),input=intent();f.setFailure(3);await assert.rejects(executePaper(f.db,input),/injected/);
 for(const t of ['paper_orders','paper_positions','paper_fills','paper_execution_events'])assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM '+t).get().n,0);
 assert.equal(f.check().balance_usdt,10000);f.setFailure(-1);await executePaper(f.db,input);assert.equal(f.position().quantity,2);f.check();f.sqlite.close();
});

test('limit fill, cancel, protection change and stop canceling queued re-entry share one account revision',async()=>{
 const f=fixture();const queued=await executePaper(f.db,intent({orderType:'LIMIT',limitPrice:95,takeProfitPlan:[110],stopLossPlan:[90]}));assert.equal(f.position(),undefined);
 assert.equal((await runPaperCycle(f.db,marks(100))).filled,0);assert.equal((await runPaperCycle(f.db,marks(94))).filled,1);assert.equal(f.position().entry_price,94);
 const p=f.position();await changePaper(f.db,'owner','UPDATE_PROTECTION',p.id,'protect-change-001',[115],[92],p.revision);
 await assert.rejects(closePaper(f.db,'owner',p.id,91,'STOP_LOSS','stale-protect-001',p.revision),/版本/);
 const pending=await executePaper(f.db,intent({orderType:'LIMIT',limitPrice:91}));await runPaperCycle(f.db,marks(91));assert.equal(f.position(),undefined);
 assert.equal(f.sqlite.prepare('SELECT status FROM paper_orders WHERE id=?').get(pending.order.id).status,'CANCELED');f.check();
 const canceled=await executePaper(f.db,intent({orderType:'LIMIT',limitPrice:80}));await changePaper(f.db,'owner','CANCEL_ORDER',canceled.order.id,'cancel-limit-001');
 await runPaperCycle(f.db,marks(70));assert.equal(f.position(),undefined);assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM paper_fills WHERE paper_order_id=?').get(canceled.order.id).n,0);
 assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM paper_fills WHERE paper_order_id=?').get(queued.order.id).n,1);f.sqlite.close();
});

test('PAPER rejects live account, wrong owner, overspend and missing quote without exchange writes',async()=>{
 const f=fixture();for(const patch of [{accountId:'bys04'},{owner:'intruder'},{quantity:1000},{price:0}])await assert.rejects(executePaper(f.db,intent(patch)));
 await executePaper(f.db,intent({stopLossPlan:[90]}));const before=f.position();const result=await runPaperCycle(f.db,async()=>new Map());assert.equal(result.errors,1);assert.equal(f.position().quantity,before.quantity);f.check();
 for(const file of ['lib/paper-ledger.ts','lib/paper-engine.ts','lib/paper-execution-model.ts'])assert.doesNotMatch(readFileSync(file,'utf8'),/exchangeCredentials|decryptCredential|signedLiveRequest|placeBinance|submitLive|fetch\(/);
 f.sqlite.close();
});

test('reversal keeps a single open PAPER position and paused accounts retain exit protection',async()=>{
 const f=fixture();await executePaper(f.db,intent());
 await executePaper(f.db,intent({direction:'SHORT',quantity:3,price:90,stopLossPlan:[95]}));
 assert.equal(f.position().direction,'SHORT');assert.equal(f.position().quantity,1);f.check();
 assert.equal(f.sqlite.prepare("SELECT count(*) n FROM paper_positions WHERE status='OPEN'").get().n,1);
 f.sqlite.exec("UPDATE paper_accounts SET status='PAUSED' WHERE id=1");
 await assert.rejects(executePaper(f.db,intent()),/暂停/);
 assert.equal((await runPaperCycle(f.db,marks(96))).closed,1);assert.equal(f.position(),undefined);f.check();
 assert.equal(f.sqlite.prepare('SELECT count(*) n FROM paper_fills').get().n,3);f.sqlite.close();
});

import {runBtcSwing,BTC_SWING} from '../lib/btc-swing-paper.ts';
test('BTC five-minute PAPER limit, direction, reservation, net trigger and final settlement',async()=>{
 for(const direction of ['LONG','SHORT'])for(const reason of ['TAKE_PROFIT','STOP_LOSS']){
  const f=fixture(),now=Date.now(),slot=Math.floor(now/300000)*300000,bound=Math.floor(now/900000)*900000;
  const policy={model:BTC_SWING,allowedSymbols:['BTCUSDT'],maxPositions:1,orderNotionalUsdt:200,maxGrossNotionalUsdt:200};
  f.sqlite.exec("INSERT INTO strategies VALUES(10,'RUNNING')");
  const b={strategy_id:10,owner_email:'owner',environment:'PAPER',account_id:'PAPER-TEST',enabled:1,revision:2,config_version:2,policy_json:JSON.stringify(policy)};
  f.sqlite.prepare("INSERT INTO strategy_execution_bindings(strategy_id,owner_email,environment,account_id,enabled,revision,config_version,policy_json,created_at,updated_at) VALUES(10,'owner','PAPER','PAPER-TEST',1,2,2,?,0,0)").run(b.policy_json);
  const bar=(t,w)=>({openTime:t,closeTime:t+w-1,open:100,high:101,low:99,close:direction==='LONG'?101:99,closed:true});
  const row={symbol:'BTCUSDT',price:100,time:now,candles:[3,2,1].map(i=>bar(bound-i*900000,900000)),rule:{minNotionalUsdt:5,minOrderQty:.01,quantityStep:.01}};
  const five=[bar(slot-300000,300000)],limit=direction==='LONG'?99:101;
  const order=await runBtcSwing(f.db,b,row,five,now);
  assert.equal(order.state,'NEW');
  assert.ok(Math.abs(f.check().available_balance_usdt-(10000-order.quantity*limit/5))<1e-8);
  assert.equal((await runBtcSwing(f.db,b,row,five,now)).state,'MANAGED');
  assert.equal((await runPaperCycle(f.db,marks(limit))).filled,1);
  const sign=direction==='LONG'?1:-1;
  assert.equal((await runPaperCycle(f.db,marks(limit*(1+sign*.0201)))).closed,0);
  const px=limit*(1+sign*(reason==='TAKE_PROFIT'?.022:-.006));
  assert.equal((await runPaperCycle(f.db,marks(px))).closed,1);
  const net=order.quantity*(sign*(px-limit)-.0004*(limit+px));
  assert.ok(Math.abs(f.check().balance_usdt-10000-net)<1e-8);
  assert.equal(f.sqlite.prepare('select exit_reason from paper_orders order by id desc limit 1').get().exit_reason,reason);
  assert.equal(f.check().balance_usdt,f.check().available_balance_usdt);f.sqlite.close();
 }
});

test("two grid fills rebase both displayed protection prices and DESK exits on the weighted entry",async()=>{
 for(const side of ["LONG","SHORT"])for(const gain of [true,false]){
  const {db,sqlite,position,check}=fixture();
  const long=side==="LONG", first=long?99:101, second=long?97:103;
  const confirmedOrder={source:"GRID",take:[{triggerPercent:8,closePercent:100,closeQuantity:3}],stop:[],hardStop:8,activation:0,giveback:0,cancelAfterMs:180000};
  const policy={model:"CONFIRMED_DESK",quantity:3,leverage:2,minimum:.01,step:.01,notional:1,gridCells:[{price:first,size:1},{price:second,size:2}],confirmedOrder};
  await executePaper(db,intent({sourceBusiness:"GRID",direction:side,quantity:3,exitPolicy:policy,orderType:"LIMIT",limitPrice:Math.max(first,second)}));
  await runPaperCycle(db,marks(first));await runPaperCycle(db,marks(second));
  const avg=(first+2*second)/3;
  assert.equal(position().quantity,3);assert.equal(position().entry_price,avg);
  const levels=gridProtectionPrices(confirmedOrder,avg,side,2);
  const threshold=gain?levels.take[0]:levels.hardStop;
  assert.equal(threshold,avg*(1+((long===gain)?0.04:-0.04)));
  await runPaperCycle(db,marks((threshold+avg)/2));assert.equal(position().quantity,3);
  await runPaperCycle(db,marks(threshold));await runPaperCycle(db,marks(threshold));
  assert.equal(position(),undefined);
  assert.equal(sqlite.prepare("select exit_reason from paper_positions").get().exit_reason,gain?"TAKE_PROFIT":"STOP_LOSS");
  assert.equal(sqlite.prepare("select count(*) n from paper_fills").get().n,3);
  const a=check();assert.equal(a.balance_usdt,a.available_balance_usdt);sqlite.close();
 }
});

for (const winner of ["cancel", "fill"]) {
 test("grid cancel racing a second fill commits only the " + winner + " result", async () => {
  const {db, sqlite, position, check} = fixture();
  try {
   const policy = {model:"CONFIRMED_DESK", quantity:2, leverage:2, minimum:.01, step:.01, notional:1,
    gridCells:[{price:99,size:1},{price:97,size:1}],
    confirmedOrder:{source:"GRID",take:[],stop:[],hardStop:50,activation:0,giveback:0,cancelAfterMs:180000}};
   const {order} = await executePaper(db, intent({sourceBusiness:"GRID",exitPolicy:policy,orderType:"LIMIT",limitPrice:99}));
   await runPaperCycle(db, marks(99));
   const before = check();
   const cancel = connection => changePaper(connection,"owner","CANCEL_ORDER",order.id,"cancel-grid-remainder");
   let interleaved = false;
   // Run the competing transaction after the losing operation reads its snapshot, before it commits.
   const delayed = {...db, async batch(statements) {
    if (!interleaved) {
     interleaved = true;
     if (winner === "cancel") await cancel(db);
     else await runPaperCycle(db, marks(97));
    }
    return db.batch(statements);
   }};
   if (winner === "cancel") {
    await runPaperCycle(delayed, marks(97));
    const after = check();
    assert.equal(after.balance_usdt,before.balance_usdt);
    assert.ok(Math.abs(after.available_balance_usdt-before.available_balance_usdt-99/2)<1e-8);
    assert.deepEqual(await cancel(db),{replayed:true});
    assert.equal(check().revision,after.revision);
   } else {
    await assert.rejects(cancel(delayed),/已变化/);
    await assert.rejects(cancel(db),/已成交、已撤销或已关闭/);
   }
   assert.ok(interleaved);
   const size = winner === "cancel" ? 1 : 2;
   const persisted = sqlite.prepare("SELECT status,filled_quantity FROM paper_orders WHERE id=?").get(order.id);
   assert.equal(persisted.status,winner === "cancel" ? "CANCELED" : "FILLED");
   assert.equal(persisted.filled_quantity,size);
   assert.equal(position().quantity,size);
   assert.ok(Math.abs(check().balance_usdt-check().available_balance_usdt-position().entry_price*size/2)<1e-8);
   await runPaperCycle(db,marks(60));
   await runPaperCycle(db,marks(60));
   const fills = sqlite.prepare("SELECT count(*) n,count(DISTINCT execution_event_id) unique_n FROM paper_fills").get();
   assert.equal(fills.n,size+1);
   assert.equal(fills.unique_n,fills.n);
   assert.equal(position(),undefined);
   assert.equal(check().available_balance_usdt,check().balance_usdt);
  } finally { sqlite.close(); }
 });
}

test("concurrent identical PAPER cancels acknowledge one committed cancellation", async () => {
 const {db,sqlite,check}=fixture();
 try {
  const {order}=await executePaper(db,intent({orderType:"LIMIT",limitPrice:90}));
  const before=check();
  const cancel=()=>changePaper(db,"owner","CANCEL_ORDER",order.id,"same-cancel");
  const results=await Promise.all([cancel(),cancel()]);
  assert.deepEqual(results.map(result=>result.replayed).sort(),[false,true]);
  const after=check();
  assert.equal(after.revision,before.revision+1);
  assert.equal(after.balance_usdt,before.balance_usdt);
  assert.equal(after.available_balance_usdt,after.balance_usdt);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM paper_execution_events WHERE request_key=?").get("owner:PAPER-TEST:same-cancel").n,1);
  const other=await executePaper(db,intent({orderType:"LIMIT",limitPrice:80}));
  await assert.rejects(changePaper(db,"owner","CANCEL_ORDER",other.order.id,"same-cancel"),/请求编号与虚拟操作不符/);
  assert.equal(sqlite.prepare("SELECT status FROM paper_orders WHERE id=?").get(other.order.id).status,"NEW");
 } finally {sqlite.close();}
});
