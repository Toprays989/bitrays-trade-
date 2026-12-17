import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {strategyProfitPeriodSql} from "../lib/strategy-profit-period.ts";

test("net operating profit counts closed cycles once across pages, scoped to owner and period",()=>{
  const db=new DatabaseSync(":memory:");
  try{
    db.exec("CREATE TABLE desk_plans(id,owner,account,symbol,active,state,config); CREATE TABLE strategy_live_jobs(desk_plan_id,owner_email,strategy_id,account_id,symbol,settlement_state,settlement_json)");
    const plan=db.prepare("INSERT INTO desk_plans VALUES(?,?, 'a','SOL',?,?,?)");
    const job=db.prepare("INSERT INTO strategy_live_jobs VALUES(?,?,9,'a','SOL',?,?)");
    function insert(id,owner,status,time,active=0){
      plan.run(id,owner,active,JSON.stringify({history:[{close:true,size:2,time:20},{close:true,size:1,time}]}),JSON.stringify({venue:"BINANCE_USDM"}));
      job.run(id,owner,status,JSON.stringify({lastFillAt:time,priced:true,netUsdt:-1.25}));
    }
    for(let i=0;i<56;i++)insert(i,"alice","SYNCED",101);
    insert(56,"alice","PENDING",101);insert(57,"alice","UNPRICED",101);
    insert(58,"bob","SYNCED",101);insert(59,"alice","SYNCED",110);
    insert(60,"alice","PENDING",101,1);
    const rows=db.prepare(strategyProfitPeriodSql).all("alice","a","a",101,110,9,9);
    assert.equal(rows.length,50);assert.equal(rows[0].totalNet,-70);
    assert.equal(rows[0].pendingCount,2);assert.equal(rows[0].settledCount,56);
  }finally{db.close();}
});
