import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createHmac} from 'node:crypto';
import ts from 'typescript';
import {tradingFixture} from './trading-db.mjs';
import * as plans from '../../lib/desk-plan.ts';
import * as partial from '../../lib/desk-partial-protection.ts';
import * as missing from '../../lib/desk-missing-order.ts';
import * as timing from '../../lib/desk-execution-timing.ts';
import * as directionBook from '../../lib/desk-direction-book.ts';
import * as snapshot from '../../lib/live-position-snapshot.ts';
import * as shadow from '../../lib/nexus-ws-execution-shadow.ts';
import * as funding from '../../lib/funding-query-cache.ts';
import * as verification from '../../lib/reduce-position-verification.ts';
import * as coordinator from '../../lib/unified-exit-coordinator.ts';
import {parseJsonPreservingIntegerFields} from '../../deploy/json-integer-fields.mjs';

const compiled = new Map();
function load(file, modules, extra = {}, source) {
  const key = source ?? file;
  if (!compiled.has(key)) compiled.set(key, ts.transpileModule(source ?? readFileSync(file, 'utf8'), {
    compilerOptions: {module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  }).outputText);
  const exports = {};
  runInNewContext(compiled.get(key), {exports, require:id=>modules[id]??{},
    Date, JSON, Error, Number, Map, Set, WeakMap, Object, URL, URLSearchParams,
    AbortController, Response, setTimeout, clearTimeout, performance,
    crypto:globalThis.crypto, console, ...extra});
  return exports;
}

// Executes the real runner, broker, adapter and durable coordinator. Only
// framework wiring, credentials and HTTP transport are injected; no real keys.
export function deskExitRuntime(options = {}) {
  const f=tradingFixture(),calls=[],env={DB:f.db,NQ_BINANCE_PROXY_URL:'http://mock'};
  let permission=true,externalQuantity=2,price=7,verificationClock=0;
  let decision;
  const c={ownerEmail:'owner',id:1,accountId:'live-account',exchange:'BINANCE_USDM',environment:'LIVE',apiKeyIv:'iv',liveTradingEnabled:true,connectionStatus:'VERIFIED',lastVerifiedAt:Date.now(),positionMode:'HEDGE',maxLeverage:5,maxOrderNotionalUsdt:20};
  const plan={mode:'MANUAL',venue:'BINANCE_USDM',accountId:'live-account',credentialId:1,name:'latency test',symbol:'AAAUSDT',side:'LONG',type:'MARKET',price:0,quantity:2,at:0,leverage:5,margin:'ISOLATED',take:20,stop:-5,split:false,trail:false,floor:0,parts:1,rounds:1,multiple:1,cap:20};
  const state=plans.initialState();state.leg={side:'LONG',price:10,original:2,left:2,taken:0,trailing:false};
  f.sql.prepare("INSERT INTO desk_plans(id,owner,account,symbol,credential_iv,config,state,active,revision,due,updated) VALUES('exit-test','owner','live-account','AAAUSDT','iv',?,?,1,1,0,0)").run(JSON.stringify(plan),JSON.stringify(state));
  const body=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json','x-nq-order-dispatched-at':String(Date.now())}});
  const fetch=async(raw,init)=>{
    const url=new URL(raw),path=url.pathname.replace(/^\/live/,''),method=init.method??'GET';
    calls.push({path,method,params:Object.fromEntries(url.searchParams)});
    if(options.readDelayMs&&method==='GET')await new Promise(resolve=>setTimeout(resolve,options.readDelayMs));
    if(path==='/fapi/v1/time')return body({serverTime:Date.now()});
    if(path==='/fapi/v3/positionRisk')return body([{symbol:'AAAUSDT',positionSide:'LONG',positionAmt:String(externalQuantity),entryPrice:'10',markPrice:String(price),liquidationPrice:'1',leverage:'5'}]);
    if(path==='/fapi/v1/openOrders')return body(options.foreignOrder?[{clientOrderId:'foreign',positionSide:'LONG'}]:[]);
    if(path==='/fapi/v1/order'&&method==='POST'){
      options.onDispatchSample?.({decisionToDispatchMs:performance.now()-decision,positionReads:calls.filter(c=>c.path==='/fapi/v3/positionRisk').length});
      const persisted=JSON.parse(f.sql.prepare("SELECT state FROM desk_plans WHERE id='exit-test'").get().state);
      assert.equal(persisted.ticket.id,url.searchParams.get('newClientOrderId'));
      assert.equal(f.sql.prepare("SELECT count(*) n FROM unified_exit_commands WHERE request_id=? AND status='SUBMITTING'").get(persisted.ticket.id).n,1);
      if(options.unknownWrite)throw Error('simulated lost acknowledgement');
      return body({orderId:'123456789123456789',clientOrderId:persisted.ticket.id,status:'FILLED',executedQty:url.searchParams.get('quantity'),avgPrice:String(price)});
    }
    if(path==='/fapi/v1/order'&&method==='GET')return body({symbol:'AAAUSDT',orderId:'123456789123456789',clientOrderId:url.searchParams.get('origClientOrderId'),status:'FILLED',executedQty:'2',avgPrice:String(price)});
    throw Error('Unexpected external request '+method+' '+path);
  };
  const adapter=load('lib/binance-usdm-live.ts',{
    'cloudflare:workers':{env},'node:crypto':{createHmac},'./funding-query-cache':funding,
    './live-position-snapshot':snapshot,'./nexus-ws-execution-shadow':shadow,
    '../deploy/json-integer-fields.mjs':{parseJsonPreservingIntegerFields},
    './execution/exchange-write-timeout.ts':{exchangeWriteTimeoutIsExecutionUnknown:()=>false},
    './reduce-position-verification.ts':{createReducePositionVerificationStore:()=>verification.createReducePositionVerificationStore(()=>performance.now()+verificationClock)},
  },{fetch},options.sources?.['lib/binance-usdm-live.ts']);
  const gateway=load('lib/execution/exchange-order-gateway.ts',{
    'cloudflare:workers':{env},'../unified-exit-coordinator.ts':coordinator,'../binance-usdm-live.ts':adapter,
  });
  const broker=load('lib/desk-broker.ts',{
    'cloudflare:workers':{env},'./desk-plan':plans,'./desk-direction-book':directionBook,
    './desk-missing-order':missing,'./binance-usdm-live':adapter,'./execution/exchange-order-gateway':gateway,
    './position-management-owner':{assertPositionManager:async()=>{if(options.ownerConflict)throw Error('仓位管理归属冲突');assert.equal(f.sql.prepare("SELECT count(*) n FROM position_management_owners WHERE manager<>'DESK'").get().n,0);}},
    './credential-vault':{decryptCredential:async()=> 'mock-key',credentialContext:()=>''},
  },{},options.sources?.['lib/desk-broker.ts']);
  const guardedBroker={...broker,async prepareExecution(...args){
    const send=await broker.prepareExecution(...args);
    if(options.expireVerification)verificationClock+=251;
    if(options.revokeAfterPreparation)permission=false;
    if(options.changeRevisionAfterPreparation)f.sql.prepare("UPDATE desk_plans SET revision=revision+1 WHERE id='exit-test'").run();
    return send;
  }};
  const row={c,serverEnabled:true,a:{accountType:'STRATEGY',executionMode:'LIVE',isActive:true,maxLeverage:5},u:{isActive:true,mustChangePassword:false}};
  const chain={select(){return this;},from(){return this;},innerJoin(){return this;},leftJoin(){return this;},where(){return this;},async limit(){row.u.isActive=permission;row.serverEnabled=options.serverEnabled !== false;return [row];}};
  const rule=()=>({symbol:'AAAUSDT',price,high:11,low:6,step:1,tick:.01,minimum:1,notional:5,time:Date.now()});
  const runner=load('lib/desk-runner.ts',{
    'cloudflare:workers':{env},'drizzle-orm':{and(){},eq(){},sql(){return {};}},'../db':{getDb:()=>chain},
    '../db/schema':{exchangeCredentials:{},tradingAccounts:{},userAccess:{},runtimeControls:{}},
    './control-access-policy':{resolveStoredAccess:()=>({permissions:['trade:live_order:create','trade:position:close','trade:manual:create']})},
    './live-trading-control':{liveTradingAllowedByServer:async()=>true},'./desk-plan':{...plans,nextTicket(...args){const t=plans.nextTicket(...args);if(t?.close)decision=performance.now();return t;}},
    './desk-market':{deskRule:async()=>rule()},'./desk-partial-protection':partial,
    './desk-missing-order':missing,'./desk-broker':guardedBroker,'./desk-execution-timing':timing,
  },{},options.sources?.['lib/desk-runner.ts']);
  return {...f,calls,adapter,plan,rule,
    setPermission:value=>{permission=value;},setQuantity:value=>{externalQuantity=value;},setPrice:value=>{price=value;},
    async tick(){f.sql.prepare("UPDATE desk_plans SET due=0 WHERE id='exit-test'").run();await runner.runDesk();},
    state:()=>JSON.parse(f.sql.prepare("SELECT state FROM desk_plans WHERE id='exit-test'").get().state),
  };
}
