import test from 'node:test';
import assert from 'node:assert/strict';
import {deskExitRuntime} from './helpers/desk-exit-runtime.mjs';
import {createReducePositionVerificationStore} from '../lib/reduce-position-verification.ts';
import {spawnSync} from 'node:child_process';

test('real DESK exit reuses one fresh position read and durably claims the ID before dispatch',async()=>{
  const f=deskExitRuntime();try{
    await f.tick();
    const s=f.state(),orders=f.calls.filter(c=>c.method==='POST');
    assert.equal(orders.length,1);assert.equal(orders[0].params.positionSide,'LONG');
    assert.equal(orders[0].params.side,'SELL');assert.equal(orders[0].params.quantity,'2');
    assert.equal(f.calls.filter(c=>c.path==='/fapi/v3/positionRisk').length,1);
    assert.equal(f.calls.find(c=>c.path==='/fapi/v3/positionRisk').params.symbol,'AAAUSDT');
    assert.equal(f.calls.find(c=>c.path==='/fapi/v1/openOrders').params.symbol,'AAAUSDT');
    assert.equal(f.calls.filter(c=>c.path==='/fapi/v1/time').length,1);
    const t=s.lastExitExecution;assert.ok(t.phasesMs.positionVerified<=t.phasesMs.exchangeBookReady);assert.ok(t.phasesMs.openOrdersVerified<=t.phasesMs.exchangeBookReady);assert.equal(t.outcome,'ACKNOWLEDGED');assert.equal(t.verificationSource,'PREPARED');
    const phases=t.phasesMs;
    assert.ok(phases.accessQueryReady<=phases.initialAccessRead);
    assert.ok(phases.initialAccessRead<=phases.authorizedAndPeerChecked);
    assert.ok(phases.finalAccessRead<=phases.finalAuthorization);
    assert.ok(phases.finalAuthorization<=phases.ticketWriteReady && phases.ticketWriteReady<=phases.ticketPersisted);
    assert.ok(phases.ticketPersisted<=phases.exitCommandClaimed && phases.exitCommandClaimed<=t.decisionToAppDispatchMs);
    assert.ok(t.appDispatchedAt>=t.decidedAt);assert.ok(t.decisionToAppDispatchMs>=t.phasesMs.ticketPersisted);
    assert.ok(t.proxyDispatchedAt>=t.appDispatchedAt);assert.equal(t.targetMs,20);
    await f.tick();assert.equal(f.state().leg,undefined);assert.equal(f.state().lastExitExecution.requestId,t.requestId);
    assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
  }finally{f.sql.close();}
});

test('expired verification refreshes the position rather than bypassing safety',async()=>{
  const f=deskExitRuntime({expireVerification:true});try{
    await f.tick();assert.equal(f.calls.filter(c=>c.path==='/fapi/v3/positionRisk').length,2);
    assert.equal(f.state().lastExitExecution.verificationSource,'REFRESHED');
  }finally{f.sql.close();}
});

test('missing position, foreign orders and revoked permissions cannot use the fast path',async()=>{
  for(const options of [{foreignOrder:true},{ownerConflict:true},{quantity:0},{permission:false},{serverEnabled:false}]){
    const f=deskExitRuntime(options);try{
      if(options.quantity===0)f.setQuantity(0);if(options.permission===false)f.setPermission(false);
      await f.tick();assert.equal(f.calls.filter(c=>c.method==='POST').length,0);assert.ok(f.state().error);
      assert.equal(f.state().lastExitExecution?.appDispatchedAt,undefined);
    }finally{f.sql.close();}
  }
});

test('an uncertain write keeps its durable ID and only reconciles on the next cycle',async()=>{
  const f=deskExitRuntime({unknownWrite:true});try{
    await f.tick();const s=f.state();assert.ok(s.ticket?.id);assert.equal(s.lastExitExecution.outcome,'FAILED_OR_UNCERTAIN');
    assert.ok(s.lastExitExecution.appDispatchedAt);await f.tick();
    assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
    assert.equal(f.sql.prepare('SELECT count(*) n FROM unified_exit_commands').get().n,1);
  }finally{f.sql.close();}
});

test('a changed revision or permission revoked during preparation prevents submission',async()=>{
  for(const options of [{revokeAfterPreparation:true},{changeRevisionAfterPreparation:true}]){
    const f=deskExitRuntime(options);try{
      await f.tick();assert.equal(f.calls.filter(c=>c.method==='POST').length,0);
      assert.equal(f.state().lastExitExecution?.appDispatchedAt,undefined);
    }finally{f.sql.close();}
  }
});

test('verification is opaque, credential/direction-bound, immutable, single use and short lived',()=>{
  let now=0;const store=createReducePositionVerificationStore(()=>now),keys={},otherKeys={};
  const p={symbol:'AAAUSDT',positionSide:'LONG',quantity:2,hedgeMode:true};
  const token=store.capture(keys,[p]);p.quantity=200;
  assert.equal(store.consume({},keys,'AAAUSDT','LONG'),undefined);
  assert.equal(store.consume(token,otherKeys,'AAAUSDT','LONG'),undefined);
  assert.equal(store.consume(token,keys,'BBBUSDT','LONG'),undefined);
  assert.equal(store.consume(token,keys,'AAAUSDT','SHORT'),undefined);
  assert.equal(store.consume(token,keys,'AAAUSDT','LONG').quantity,2);
  assert.equal(store.consume(token,keys,'AAAUSDT','LONG'),undefined);
  const paired=store.capture(keys,[p,{...p,positionSide:'SHORT',quantity:3}]);
  assert.equal(store.consume(paired,keys,'AAAUSDT','SHORT').quantity,3);
  assert.equal(store.consume(paired,keys,'AAAUSDT','LONG').quantity,200);
  const expired=store.capture(keys,[p]);now=251;assert.equal(store.consume(expired,keys,'AAAUSDT','LONG'),undefined);
  const slowResponse=store.capture(keys,[p],0);assert.equal(store.consume(slowResponse,keys,'AAAUSDT','LONG'),undefined);
  const invalid=store.capture(keys,[p],NaN);assert.equal(store.consume(invalid,keys,'AAAUSDT','LONG'),undefined);
});

test('a slow required verification is measured from the original decision, never hidden to claim 20ms',async()=>{
  const f=deskExitRuntime({readDelayMs:30});try{
    await f.tick();const t=f.state().lastExitExecution;
    assert.ok(t.decisionToAppDispatchMs>=30);
    assert.ok(t.decisionToProxyDispatchMs>=30);
    assert.equal(t.verificationSource,'PREPARED');
  }finally{f.sql.close();}
});

test('proxy timestamps actual order forwarding and never labels a blocked request as dispatched',()=>{
  const child=spawnSync(process.execPath,['tests/helpers/desk-dispatch-proxy-probe.mjs'],{encoding:'utf8',timeout:15000});
  assert.equal(child.status,0,child.stderr);
  const p=JSON.parse(child.stdout.split('\n').find(s=>s.startsWith('DESK_DISPATCH_PROXY=')).slice('DESK_DISPATCH_PROXY='.length));
  assert.equal(p.firstStatus,200);assert.equal(p.upstreamCalls,1);assert.equal(p.secondStatus,429);
  assert.ok(Number(p.dispatchHeader)>=p.before&&Number(p.dispatchHeader)<=p.upstreamAt);
  assert.ok(p.after-Number(p.dispatchHeader)>=15);assert.equal(p.blockedHeader,null);
});
