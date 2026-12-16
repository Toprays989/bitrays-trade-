import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {tradingFixture} from './helpers/trading-db.mjs';
import * as drawdown from '../lib/account-daily-drawdown.ts';
import {parseLiveStrategyPolicy,buildStrategyDeskPlan} from '../lib/strategy-live-policy.ts';
import {reserveStrategyLivePlan} from '../lib/strategy-live-admission.ts';
import * as React from 'react';
import * as jsx from 'react/jsx-runtime';
import {renderToStaticMarkup} from 'react-dom/server';
import {keepLatestAccountDrawdown,mergeAccountDrawdown} from '../app/client/account-drawdown-state.ts';

const now=Date.parse('2026-12-16T16:00:00Z');
const row={day_key:'2026-12-16',opening_equity:100,peak_equity:110,equity:104.5,seen:now,daily_loss_limit_percent:5};

test('late refresh responses cannot undo a saved limit or discard unrelated unsaved account fields',()=>{
  const old={id:1,updatedAt:now,dailyLossLimitPercent:5,operatorName:'unsaved name',drawdownProtection:drawdown.accountDailyDrawdown(row,now)};
  const configuration={id:1,updatedAt:now+1,dailyLossLimitPercent:7,drawdownProtection:{...old.drawdownProtection,limitPercent:7}};
  const saved=mergeAccountDrawdown(old,configuration);
  assert.equal(saved.dailyLossLimitPercent,7);assert.equal(saved.operatorName,'unsaved name');
  assert.equal(mergeAccountDrawdown(saved,{...configuration,updatedAt:now,dailyLossLimitPercent:5}),saved);
  assert.equal(keepLatestAccountDrawdown(old,saved).dailyLossLimitPercent,7);
  assert.equal(mergeAccountDrawdown(saved,{...configuration,id:2}),saved);
});
function fixture(){
  const f=tradingFixture();
  f.sql.exec("CREATE TABLE trading_accounts(id INTEGER PRIMARY KEY,owner_email TEXT,account_id TEXT,account_type TEXT,exchange TEXT,daily_loss_limit_percent REAL,updated_at INTEGER,is_active INTEGER,risk_locked INTEGER,name TEXT)");
  const insert=f.sql.prepare('INSERT INTO trading_accounts VALUES(?,?,?,?,?,?,?,1,1,?)');
  insert.run(1,'owner','live-account','STRATEGY','BINANCE_USDM',5,now,'04');
  insert.run(2,'other','live-account','STRATEGY','BINANCE_USDM',5,now,'other');
  insert.run(3,'owner','main','MAIN','BINANCE_USDM',5,now,'main');
  insert.run(4,'owner','spot','STRATEGY','BINANCE_SPOT',5,now,'spot');
  f.sql.prepare("INSERT INTO strategy_live_account_snapshots VALUES('owner','live-account','2026-12-16',100,110,104.5,100,0,?,'[]')").run(now);
  f.sql.prepare("INSERT INTO strategy_live_account_snapshots VALUES('other','live-account','2026-12-16',1000,1000,1000,1000,0,?,'[]')").run(now);
  return f;
}

test('display matches the high-water gate, including exact threshold, zero equity and UTC rollover',()=>{
  const result=drawdown.accountDailyDrawdown(row,now);
  assert.equal(result.peakEquityUsdt,110);assert.equal(result.drawdownPercent,5);assert.equal(result.status,'TRIGGERED');
  assert.equal(drawdown.accountDailyDrawdown({...row,equity:105},now).status,'NORMAL');
  assert.equal(drawdown.accountDailyDrawdown({...row,equity:0},now).drawdownPercent,100);
  assert.equal(drawdown.accountDailyDrawdown({...row,opening_equity:120},now).peakEquityUsdt,120);
  const old=drawdown.accountDailyDrawdown(row,now+86400000);assert.equal(old.status,'UNAVAILABLE');assert.equal(old.peakEquityUsdt,null);
  for(const patch of [{seen:now-15001},{seen:now+2001}])assert.equal(drawdown.accountDailyDrawdown({...row,...patch},now).status,'STALE');
  for(const patch of [{equity:null},{peak_equity:NaN},{opening_equity:0,peak_equity:0}])assert.equal(drawdown.accountDailyDrawdown({...row,...patch},now).status,'UNAVAILABLE');
});

test('snapshot reads isolate account owners and exclude unsupported accounts',async()=>{
  const f=fixture();try{
    const mine=await drawdown.readAccountDrawdownProtections(f.db,'owner',now);
    assert.equal(mine.length,1);assert.equal(mine[0].drawdownProtection.peakEquityUsdt,110);
    assert.equal((await drawdown.readAccountDrawdownProtections(f.db,'other',now))[0].drawdownProtection.peakEquityUsdt,1000);
    f.sql.exec("DELETE FROM strategy_live_account_snapshots WHERE owner_email='owner'");
    assert.equal((await drawdown.readAccountDrawdownProtections(f.db,'owner',now))[0].drawdownProtection.status,'UNAVAILABLE');
  }finally{f.sql.close();}
});

test('saving changes only the configured limit and timestamp, preserving high-water data and execution state',async()=>{
  const f=fixture();try{
    f.bind();const snapshots=f.sql.prepare('SELECT * FROM strategy_live_account_snapshots').all(),bindings=f.sql.prepare('SELECT * FROM strategy_execution_bindings').all();
    const before=f.sql.prepare('SELECT * FROM trading_accounts WHERE id=1').get();
    const saved=await drawdown.updateAccountDrawdownLimit(f.db,'owner',{id:1,dailyLossLimitPercent:7.5,expectedDailyLossLimitPercent:5},now);
    assert.equal(saved.dailyLossLimitPercent,7.5);assert.equal(saved.drawdownProtection.status,'NORMAL');assert.ok(saved.updatedAt>now);
    const after=f.sql.prepare('SELECT * FROM trading_accounts WHERE id=1').get();
    assert.deepEqual({...after,daily_loss_limit_percent:before.daily_loss_limit_percent,updated_at:before.updated_at},{...before});
    assert.deepEqual(f.sql.prepare('SELECT * FROM strategy_live_account_snapshots').all(),snapshots);
    assert.deepEqual(f.sql.prepare('SELECT * FROM strategy_execution_bindings').all(),bindings);
    assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_events').get().n,0);
  }finally{f.sql.close();}
});

test('the real account control renders peak/current/drawdown, saved limit, input bounds and a read-only state',()=>{
  const js=ts.transpileModule(readFileSync('app/components/account-drawdown-control.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const exports={};runInNewContext(js,{exports,require:id=>({'react':React,'react/jsx-runtime':jsx})[id],Date,Number,NaN});
  const account={id:1,name:'04',dailyLossLimitPercent:5,drawdownProtection:drawdown.accountDailyDrawdown(row,now)};
  const html=renderToStaticMarkup(React.createElement(exports.AccountDrawdownControl,{account,disabled:true,onSave:()=>{throw Error('render cannot save');}}));
  for(const label of ['当日峰值权益','当前权益','实际回撤','回撤上限（%）','保存回撤上限','已达回撤上限'])assert.ok(html.includes(label));
  assert.match(html,/id="account-drawdown-1"/);assert.match(html,/min="0.01"/);assert.match(html,/max="100"/);assert.match(html,/disabled=""/);
  assert.ok(html.includes('110'));assert.ok(html.includes('104.5'));assert.ok(html.includes('5%'));
});

test('invalid values, foreign accounts and stale forms cannot change a limit',async()=>{
  const f=fixture();try{
    for(const value of [undefined,null,'7',0,-1,NaN,Infinity,100.01])await assert.rejects(drawdown.updateAccountDrawdownLimit(f.db,'owner',{id:1,dailyLossLimitPercent:value,expectedDailyLossLimitPercent:5},now),e=>e.status===400);
    await assert.rejects(drawdown.updateAccountDrawdownLimit(f.db,'other',{id:1,dailyLossLimitPercent:7,expectedDailyLossLimitPercent:5},now),e=>e.status===404);
    for(const id of [3,4])await assert.rejects(drawdown.updateAccountDrawdownLimit(f.db,'owner',{id,dailyLossLimitPercent:7,expectedDailyLossLimitPercent:5},now),e=>e.status===400);
    await assert.rejects(drawdown.updateAccountDrawdownLimit(f.db,'owner',{id:1,dailyLossLimitPercent:7,expectedDailyLossLimitPercent:4},now),e=>e.status===409);
    assert.equal(f.sql.prepare('SELECT daily_loss_limit_percent n FROM trading_accounts WHERE id=1').get().n,5);
  }finally{f.sql.close();}
});

test('concurrent edits from the same saved limit have exactly one winner',async()=>{
  const f=fixture();try{
    const results=await Promise.allSettled([7,8].map(value=>drawdown.updateAccountDrawdownLimit(f.db,'owner',{id:1,dailyLossLimitPercent:value,expectedDailyLossLimitPercent:5},now)));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
    assert.equal(f.sql.prepare("SELECT peak_equity FROM strategy_live_account_snapshots WHERE owner_email='owner'").get().peak_equity,110);
  }finally{f.sql.close();}
});

test('the saved limit controls real strategy admission without resetting equity or creating exchange orders',async()=>{
  const f=fixture();try{
    const current=Date.now(),policy=parseLiveStrategyPolicy({...f.policy,model:'QUICK_TREND_15M',leverage:5,stopLossPercent:1});
    f.bind(1,{environment:'LIVE',account_id:'live-account',policy_json:JSON.stringify(policy)});
    f.sql.prepare("UPDATE strategy_live_account_snapshots SET seen=? WHERE owner_email='owner'").run(current);
    const rule={symbol:'AAAUSDT',price:10,high:11,low:9,step:1,tick:.01,minimum:1,notional:5,time:current};
    const attempt=()=>reserveStrategyLivePlan(f.db,{owner:'owner',accountId:'live-account',credentialIv:'iv',strategyId:1,configVersion:1,bindingRevision:1,signalId:'drawdown-test',policy,...buildStrategyDeskPlan({strategyId:1,bindingRevision:1,configVersion:1,signalId:'drawdown-test',accountId:'live-account',credentialId:1,policy,rule,signalAt:current,signal:{symbol:'AAAUSDT',direction:'LONG',structurePrice:8,candleAt:current,signalAt:current}}),reservePercent:0,equityLimit:1000,maxSymbolMarginPercent:100,dailyLossLimitPercent:f.sql.prepare('SELECT daily_loss_limit_percent n FROM trading_accounts WHERE id=1').get().n});
    await assert.rejects(attempt(),/回撤已达上限/);
    await drawdown.updateAccountDrawdownLimit(f.db,'owner',{id:1,dailyLossLimitPercent:6,expectedDailyLossLimitPercent:5},current);
    assert.ok((await attempt()).id);assert.equal(f.sql.prepare('SELECT count(*) n FROM live_order_events').get().n,0);
  }finally{f.sql.close();}
});

test('HTTP read/write permissions are separate and unauthorised PATCH does not touch storage',async()=>{
  const f=fixture();try{
    let permission='sys:account:view';
    const js=ts.transpileModule(readFileSync('app/api/control/accounts/drawdown/route.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const modules={'cloudflare:workers':{env:{DB:f.db}},'../../../../../lib/account-daily-drawdown':drawdown,'../../shared':{requirePermission:async(req,p)=>p===permission?{email:'owner'}:Response.json({error:'forbidden'},{status:403}),isResponse:r=>r instanceof Response}};
    const exports={};runInNewContext(js,{exports,require:id=>modules[id],Response,SyntaxError});
    const request=body=>new Request('http://local/api/control/accounts/drawdown',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const get=await exports.GET(new Request('http://local'));assert.equal(get.status,200);assert.equal(get.headers.get('cache-control'),'no-store');
    const edit={id:1,dailyLossLimitPercent:6,expectedDailyLossLimitPercent:5};
    assert.equal((await exports.PATCH(request(edit))).status,403);
    permission='sys:account:manage';assert.equal((await exports.PATCH(request(edit))).status,200);
    assert.equal((await exports.PATCH(request(edit))).status,409);
    for(const body of [null,[],{},'bad'])assert.equal((await exports.PATCH(request(body))).status,400);
    const bad=new Request('http://local',{method:'PATCH',body:'{'});assert.equal((await exports.PATCH(bad)).status,400);
  }finally{f.sql.close();}
});
