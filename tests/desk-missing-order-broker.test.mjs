import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import * as plans from '../lib/desk-plan.ts';
import * as missing from '../lib/desk-missing-order.ts';

const brokerJs=ts.transpileModule(readFileSync('lib/desk-broker.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
test('real Binance DESK lookup only reads to confirm absence; a late fill prevents retirement',async()=>{
 let now=Date.now(),late=false,reads=0,blocked=false;
 class Clock extends Date {static now(){return now;}}
 class BinanceLiveError extends Error {constructor(){super('Order does not exist.');this.status=400;this.code=-2013;}}
 const modules={
  './desk-plan':plans,'./desk-missing-order':missing,
  './credential-vault':{decryptCredential:async()=>'',credentialContext:()=>''},
  './binance-usdm-live':{
   BinanceLiveError,queryLiveOrder:async()=>{if(!late)throw new BinanceLiveError();return{data:{clientOrderId:'original',symbol:'RIVERUSDT',orderId:'exchange',executedQty:'18',avgPrice:'.83',status:'FILLED'}};},
   signedLiveRequest:async(keys,method,path)=>{reads++;assert.equal(method,'GET');assert.ok(['/fapi/v1/allOrders','/fapi/v1/userTrades','/fapi/v3/positionRisk'].includes(path));if(blocked)throw Error('rate limited');return{data:[]};},
  },
 };
 const exports={};runInNewContext(brokerJs,{exports,require:id=>modules[id]??{},Date:Clock,JSON,Error,Number,Map,Set,URLSearchParams});
 const c={exchange:'BINANCE_USDM'},p={symbol:'RIVERUSDT',accountId:'account'},t={id:'original',sent:now-600000,size:18,side:'LONG',key:'MANUAL',close:false},s={ticket:t};
 await assert.rejects(exports.lookup(c,p,t,s),e=>e.code===-2013);assert.equal(t.absenceEvidence.observations,1);assert.equal(reads,3);
 now+=30001;blocked=true;await assert.rejects(exports.lookup(c,p,t,s),/rate limited/);assert.equal(t.absenceEvidence.observations,1);
 blocked=false;late=true;const filled=await exports.lookup(c,p,t,s);assert.equal(filled.filled,18);assert.equal(filled.id,'exchange');assert.equal(t.absenceEvidence,undefined);
 late=false;await assert.rejects(exports.lookup(c,p,t,s),e=>e.code===-2013);now+=30001;
 const terminal=await exports.lookup(c,p,t,s);assert.equal(terminal.filled,0);assert.equal(terminal.status,'REJECTED');assert.equal(terminal.id,null);assert.equal(t.id,'original');assert.equal(t.absenceEvidence.observations,2);
});
