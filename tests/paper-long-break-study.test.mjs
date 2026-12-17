import {test} from "node:test";
import assert from "node:assert/strict";
import {LongBreakStudy} from "../scripts/paper-long-break-study.mjs";
test("a long structural recovery after its hard stop never counts as a safe recovery",()=>{
 const s=new LongBreakStudy();s.start("x","A",100,98,99,1000);
 for(let i=1;i<=60;i++)s.observe(1000+i*1000,new Map([["A",{price:i===1?97:101,t:1000+i*1000}]]));
 assert.equal(s.results[0].snapshots[60].recoveredBeforeHard,false);
 assert.equal(s.results[0].snapshots[60].hitHard,true);
 s.start("y","A",100,98,99,1000);s.observe(8000,new Map());
 assert.equal(s.results[1].status,"gap");
});
