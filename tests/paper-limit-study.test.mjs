import {test} from "node:test";
import assert from "node:assert/strict";
import {PaperLimitStudy} from "../scripts/paper-limit-study.mjs";

test("quote study separates price improvement, partial size, expiry and missing quotes",()=>{
  const study=new PaperLimitStudy();
  const q=(id,t,bid,bq,ask,aq)=>[["X",id,t,bid,bq,ask,aq]];
  study.observe(1000,q(1,1000,100,5,100.1,5));study.start("entry","X",true,2,1000);
  study.observe(2000,q(2,2000,99.9,4,100,2)); // touch does not fill
  study.observe(3000,q(3,3000,99.8,5,99.95,1));
  for(let t=4000;t<=31000;t+=1000)study.observe(t,q(t,t,100,2,100.1,2));
  study.observe(32000,[]);
  assert.equal(study.groups.get("entry_0").partial,1);
  assert.equal(study.groups.get("entry_30").missed,1);
  study.observe(33000,q(80,33000,100,2,100.1,2));study.start("firstProfit","X",false,2,33000);
  study.observe(65000,[]);assert.equal(study.groups.get("firstProfit_0").unknown,1);
});

test("45-minute box candidates preserve the original long and short structure boundary",()=>{
 const s=new PaperLimitStudy();
 s.observe(1000,[["X",1,1000,100,2,100.1,2]]);
 s.start("entry","X",true,1,1000,91,{low:90,high:110});
 assert.equal(s.groups.get("entry_box45m_0").invalidStructure,1);
 assert.equal(s.groups.get("entry_box45m_10").started,1);
 assert.ok(s.pending.some(o=>o.limit===95 && o.buy));
 s.start("entry","X",false,1,1000,109,{low:90,high:110});
 assert.ok(s.pending.some(o=>o.limit===105 && !o.buy));
});

test("box matched-exit net includes both fees and excludes an unfinished reference cycle",()=>{
 const s=new PaperLimitStudy();
 s.observe(1000,[["X",1,1000,100,5,101,5]]);
 s.start("entry","X",true,2,1000,91,{low:90,high:110},"signal");
 s.observe(2000,[["X",2,2000,94,5,94.5,5]]);
 const closes=[{signal:"signal",dispatchAt:3000,fill:100,q:1,roundNet:null}];
 assert.deepEqual(s.boxSettlement(closes,5),{});
 closes.push({signal:"signal",dispatchAt:4000,fill:102,q:1,roundNet:1});
 const result=s.boxSettlement(closes,5).entry_box45m_25;
 assert.equal(result.cycles,1);assert.equal(result.gross,12);
 assert.equal(result.net,12-(95+101)*2*.0005);
});
