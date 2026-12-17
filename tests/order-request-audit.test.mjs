import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {auditOrder} from "../lib/order-request-audit.ts";
test("PAPER success and rejection retain independently attributable receipts",async()=>{
 const sql=new DatabaseSync(":memory:");
 sql.exec("CREATE TABLE live_order_events(id,status,client_order_id,owner_email,account_id,test_only,exchange_order_id,response_json,updated_at)");
 sql.exec("CREATE TABLE desk_plans(id,owner,account,state,config)");
 sql.exec(readFileSync("drizzle/0106_order_request_audit.sql","utf8"));
 const env={NQ_RELEASE_ID:"server-b",DB:{prepare:query=>({bind:(...args)=>({run:()=>sql.prepare(query).run(...args)})})}};
 for(const status of [201,409]){
  const req=new Request("http://localhost/api/control/paper-trading",{method:"POST",body:JSON.stringify({action:"PLACE_ORDER",entryPoint:"MANUAL_LEGACY",pageVersion:"build-a",accountId:"PAPER-TEST",symbol:"SOLUSDT",requestId:"sample-1234"})});
  await auditOrder(req,"operator","PAPER",async()=>Response.json(status===201?{order:{status:"FILLED",clientOrderId:"paper1"}}:{error:"budget exceeded"},{status}),env);
 }
 const rows=sql.prepare("select * from order_request_audit order by rowid").all();
 assert.deepEqual(rows.map(x=>x.outcome),["FILLED","REJECTED"]);
 for(const x of rows)assert.deepEqual([x.account,x.operator,x.environment,x.page_version,x.server_version,x.entry_point,x.request_id],["PAPER-TEST","operator","PAPER","build-a","server-b","MANUAL_LEGACY","sample-1234"]);
 const hist=JSON.stringify({history:[{id:"ticket",status:"REJECTED",size:0,time:123,submissionFailureCode:"EXCHANGE_REJECTION"}]});
 sql.prepare("insert into desk_plans values(?,?,?,?,?)").run("p","operator","a","{}",'{"mode":"MANUAL"}');
 for(let i=0;i<2;i++)sql.prepare("update desk_plans set state=?").run(hist);
 assert.equal(sql.prepare("select count(*) n from desk_execution_audit").get().n,1);
 sql.close();
});
