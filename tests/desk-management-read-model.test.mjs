import test from 'node:test';
import assert from 'node:assert/strict';
import {tradingFixture} from './helpers/trading-db.mjs';
import {readDeskManagement,deskPhase,deskProtectionView,deskDisplayError} from '../lib/desk-management-read-model.ts';
import {quickExitPolicy} from '../lib/quick-three-minute.ts';

function job(now=Date.now()){
 return {id:'desk-sol',revision:1,active:true,config:{venue:'BINANCE_USDM',accountId:'live-account',symbol:'SOLUSDT',mode:'MANUAL',quantity:.1,leverage:5,stop:-5,take:5,strategy:{id:1,configVersion:13,exitPolicy:quickExitPolicy(55.07)}},
 state:{paused:false,history:[{id:'entry',size:.1,price:55.3,side:'LONG',close:false,status:'FILLED'}],leg:{side:'LONG',price:55.3,left:.1,original:.1},observed:now,previous:55.2,strategyOpenedAt:now-240000,strategyCosts:{known:true,entryFeesUsdt:.002765,fundingUsdt:0,quantity:.1,observedAt:now}},settlementState:'PENDING'};
}
function database(){
 const f=tradingFixture();f.sql.exec("ALTER TABLE strategies ADD COLUMN name TEXT; UPDATE strategies SET name='3分钟快单' WHERE id=1");return f;
}
function store(f,j,owner='owner'){
 f.sql.prepare('INSERT INTO desk_plans(id,owner,account,symbol,credential_iv,config,state,active,due,updated) VALUES(?,?,?,?,?,?,?,?,?,?)').run(j.id,owner,j.config.accountId,j.config.symbol,'do-not-expose-iv',JSON.stringify(j.config),JSON.stringify(j.state),Number(j.active),0,Date.now());
}
test('owner-scoped desk read displays actual strategy position and settlement without creating a lifecycle position',async()=>{
 const f=database(),j=job(),now=Date.now();store(f,j);store(f,{...j,id:'other-owner',config:{...j.config,accountId:'other-account'}},'someone-else');
 f.sql.prepare("INSERT INTO strategy_live_jobs(signal_id,strategy_id,owner_email,account_id,symbol,config_version,desk_plan_id,policy_json,created_at) VALUES('sig',1,'owner','live-account','SOLUSDT',13,'desk-sol','{}',?)").run(now);
 f.sql.prepare('INSERT INTO desk_heartbeat VALUES(1,?)').run(now);
 const db={prepare(sql){assert.match(sql.trim(),/^SELECT/i);return f.db.prepare(sql);}};
 const r=await readDeskManagement(db,'owner',true,now);
 assert.equal(r.jobs.length,1);assert.equal(r.jobs[0].state.leg.left,.1);assert.equal(r.jobs[0].config.strategy.configVersion,13);assert.equal(r.jobs[0].strategyName,'3分钟快单');assert.equal(r.online,true);
 assert.equal('credential_iv' in r.jobs[0],false);assert.equal(JSON.stringify(r).includes('do-not-expose-iv'),false);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM live_positions').get().n,0);assert.equal(f.sql.prepare('SELECT revision FROM desk_plans WHERE id=?').get(j.id).revision,1);f.sql.close();
});
test('desk view uses frozen structural and hard stops, known costs and same net-profit rule as manager',()=>{
 const now=Date.now(),j=job(now),v=deskProtectionView(j,now);
 assert.equal(v.phase,'持仓保护中');assert.equal(v.manager,'DESK');assert.equal(v.structurePrice,55.07);assert.ok(Math.abs(v.hardStopPrice-54.747)<1e-10);assert.equal(v.profitAfterSeconds,180);assert.equal(v.costsKnown,true);assert.ok(v.net<0);assert.equal(v.reason,null);
 j.state.previous=55.5;assert.equal(deskProtectionView(j,now).reason,'STRATEGY_EXIT');
 j.state.previous=55.06;j.state.strategyOpenedAt=now-1000;assert.equal(deskProtectionView(j,now).reason,'STRUCTURE_INVALID');
 j.state.leg.side='SHORT';assert.ok(Math.abs(deskProtectionView(j,now).hardStopPrice-55.853)<1e-10);
});
test('stale quote or unknown costs are shown as unknown net instead of a false zero or profit',()=>{
 const now=Date.now(),j=job(now);j.state.observed=now-20001;
 assert.equal(deskProtectionView(j,now).price,undefined);assert.equal(deskProtectionView(j,now).net,null);
 j.state.observed=now;j.state.strategyCosts.known=false;assert.equal(deskProtectionView(j,now).costsKnown,false);assert.equal(deskProtectionView(j,now).net,null);
 j.state.strategyCosts.known=true;j.state.strategyCosts.entryFeesUsdt=NaN;assert.equal(deskProtectionView(j,now).costsKnown,false);
});
test('old no-fill failures are stopped, partial exits stay visible and closed PENDING differs from final settlement',()=>{
 const j=job();assert.equal(deskPhase(false,{paused:true,history:[]},'SYNCED'),'已停止 · 未成交');
 j.state.ticket={close:true,size:.1};assert.equal(deskPhase(true,j.state,'PENDING'),'退出对账中');
 delete j.state.ticket;delete j.state.leg;j.active=false;j.state.history.push({id:'exit',close:true,size:.1,status:'FILLED'});
 assert.equal(deskPhase(false,j.state,'PENDING'),'已退出 · 结算中');assert.equal(deskPhase(false,j.state,'SYNCED'),'已退出 · 已结算');assert.equal(deskPhase(false,j.state,'UNPRICED'),'已退出 · 费用待折算');
 assert.match(deskDisplayError('D1_ERROR: POSITION_MANAGEMENT_OWNER_CONFLICT: SQLITE_CONSTRAINT'),/已有其他管理器/);
});
test('flat desk history exposes actual fee-adjusted settlement and heartbeat age without losing the archived record',async()=>{
 const f=database(),j=job(),now=Date.now();delete j.state.leg;j.active=false;j.state.done=true;j.state.history.push({id:'exit',close:true,size:.1,status:'FILLED'});store(f,j);f.sql.exec("UPDATE desk_plans SET deleted=1 WHERE id='desk-sol'");
 const result={grossUsdt:-.023,feesUsdt:.0055,fundingUsdt:0,netUsdt:-.0285,priced:true,tradeCount:2};
 f.sql.prepare("INSERT INTO strategy_live_jobs(signal_id,strategy_id,owner_email,account_id,symbol,config_version,desk_plan_id,policy_json,created_at,settlement_state,settlement_json) VALUES('sig',1,'owner','live-account','SOLUSDT',13,'desk-sol','{}',?,'SYNCED',?)").run(now,JSON.stringify(result));
 f.sql.prepare('INSERT INTO desk_heartbeat VALUES(1,?)').run(now-21000);
 assert.equal((await readDeskManagement(f.db,'owner',false,now)).jobs.length,0);
 const r=await readDeskManagement(f.db,'owner',true,now);assert.equal(r.jobs.length,1);assert.equal(r.jobs[0].settlement.netUsdt,-.0285);assert.equal(r.jobs[0].settlement.priced,true);assert.equal(r.online,false);f.sql.close();
});
