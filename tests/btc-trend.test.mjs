import {test} from "node:test";
import assert from "node:assert/strict";
import {createBtcTrend} from "../deploy/btc-trend.mjs";
test("BTC observations require a continuous fresh independent mark-price window",()=>{
  const trend=createBtcTrend(),start=1000000;
  for(let sec=0;sec<=900;sec++)trend.record(start+sec*1000,100+sec,start+sec*1000);
  const end=start+900000,r=trend.read(end);
  assert.equal(r.m15,900);assert.equal(r.m1,(1000/940-1)*100);
  assert.equal(r.m5,(1000/700-1)*100);
  trend.record(end-1000,1,end);
  assert.deepEqual(trend.read(end),r);
  assert.equal(trend.read(end+6000),null);
  trend.record(end+7000,1001,end+7000);
  assert.deepEqual(trend.read(end+7000),{at:end+7000,m1:null,m5:null,m15:null});
});
