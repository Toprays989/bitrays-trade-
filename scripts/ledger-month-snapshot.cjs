// Read-only exchange receipts and a consistent copy of local order references.
// Run inside the application container; stdout is private reconciliation input.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dir = '/var/lib/nexus-quant/wrangler/state/v3/v3/d1/miniflare-D1DatabaseObject';
const file = fs.readdirSync(dir).find(f => /^[0-9a-f]{64}\.sqlite$/.test(f));
const db = new DatabaseSync(path.join(dir,file), {readOnly:true});
const month = process.argv[2];
if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Error('Supply YYYY-MM');
const start = Date.parse(month+'-01T00:00:00+08:00');
const next = new Date(month+'-01T00:00:00Z');
next.setUTCMonth(next.getUTCMonth()+1);
db.exec('BEGIN');
const end = Math.min(Number(process.argv[4]||Date.now()),next.getTime()-8*3600000-1);
if(!Number.isSafeInteger(end)||end<start||end>Date.now())throw Error('Invalid snapshot end');
const previousEnd = Number(process.argv[3] || 0);
if (!Number.isSafeInteger(previousEnd) || previousEnd < 0 || previousEnd > end) throw Error('Invalid checkpoint');
const since = previousEnd ? Math.max(start,previousEnd-15*60000) : start;
const cacheDir = process.env.LEDGER_PAGE_CACHE;
if (cacheDir) fs.mkdirSync(cacheDir,{recursive:true,mode:0o700});
const refs=[], cycles=[], gaps=[];
const all = sql => db.prepare(sql).all();
const plans=all('select d.id,d.account,d.symbol,d.config,d.state,j.settlement_state status,j.settlement_json settlement from desk_plans d left join strategy_live_jobs j on d.id=j.desk_plan_id');
for(const r of plans){
  const c=JSON.parse(r.config), s=JSON.parse(r.state), v=JSON.parse(r.settlement||'null');
  const h=s.history.filter(x=>x.size>0&&x.time<=end);
  if(!h.some(x=>x.time>=start&&x.time<=end))continue;
  const source=c.strategy?'STRATEGY_'+c.strategy.id:(c.confirmedOrder?.source??c.mode);
  for(const x of h)refs.push({venue:c.venue,account:r.account,symbol:r.symbol,cycle:r.id,source,positionSide:c.side,order:x.exchangeId,client:x.id,qty:x.size,time:x.time,close:x.close,manualExit:x.manualExit,actor:!x.close?null:x.exitActor??(x.purpose==='手动平仓'?'MANUAL':!x.purpose||x.purpose==='风险保护退出'?'UNKNOWN':'DESK'),reason:x.purpose});
  if(v && r.status==='SYNCED' && v.priced && !s.leg && !s.ticket && !s.protectionTicket && v.lastFillAt>=start && v.lastFillAt<=end)cycles.push({cycle:r.id,gross:v.grossUsdt,fees:v.feesUsdt,funding:v.fundingUsdt,net:v.netUsdt,claims:v.fundingIds,tradeCount:v.tradeCount});
}
const legacy=all(`select p.id pid,e.*,a.id analysis,g.id grid from live_positions p join live_order_events e on e.id=p.source_event_id left join semi_auto_analyses a on a.live_order_event_id=e.id left join manual_entry_grid_levels g on g.last_order_event_id=e.id where e.test_only=0`);
for(const r of legacy){
 const extra= db.prepare('select exchange_order_id,client_order_id,created_at,quantity,reason,response_json from live_position_reductions where position_id=?').all(r.pid);
 const adds=db.prepare('select exchange_order_id,client_order_id,created_at,quantity from live_position_additions where position_id=?').all(r.pid);
 if(![r.created_at,...extra.map(x=>x.created_at),...adds.map(x=>x.created_at)].some(t=>t>=start&&t<=end))continue;
 const response=JSON.parse(r.response_json||'{}');
 const source=r.analysis?'SEMI_AUTO':r.grid?'GRID':response.manualPendingEntry?'MANUAL':'UNKNOWN';
 const base={venue:'BINANCE_USDM',account:r.account_id,symbol:r.symbol,cycle:'legacy-'+r.pid,source};
 refs.push({...base,order:r.exchange_order_id,client:r.client_order_id,qty:Number(response.executedQty)||null,time:r.created_at,close:false});
 for(const x of adds)refs.push({...base,order:x.exchange_order_id,client:x.client_order_id,qty:x.quantity,time:x.created_at,close:false});
 for(const x of extra)refs.push({...base,order:x.exchange_order_id,client:x.client_order_id,qty:x.quantity,time:x.created_at,close:true,manualExit:JSON.parse(x.response_json||'{}').manualExit,actor:x.reason==='MANUAL'?'MANUAL':'LIFECYCLE',reason:x.reason});
}
// A filled event may predate (or fail) position persistence. Keep its order
// evidence even without a position; never infer manual from absence of a tag.
for(const e of all(`select e.*,a.id analysis,g.id grid from live_order_events e
 left join semi_auto_analyses a on a.live_order_event_id=e.id
 left join manual_entry_grid_levels g on g.last_order_event_id=e.id
 where e.test_only=0 and e.exchange_order_id is not null`)){
 if(e.created_at<start||e.created_at>end)continue;
 const v=JSON.parse(e.response_json||'{}'),qty=Number(v.executedQty??0);
 if(!(qty>0)&&e.status!=='FILLED')continue;
 if(refs.some(r=>r.venue==='BINANCE_USDM'&&r.account===e.account_id&&r.symbol===e.symbol&&r.order===e.exchange_order_id))continue;
 refs.push({venue:'BINANCE_USDM',account:e.account_id,symbol:e.symbol,cycle:'event-'+e.id,
   source:e.analysis?'SEMI_AUTO':e.grid?'GRID':v.manualPendingEntry?'MANUAL':'UNKNOWN',
   order:e.exchange_order_id,client:e.client_order_id,qty:qty||null,time:e.created_at,close:Boolean(v.reduceOnly)});
}
const credentials=all("select * from exchange_credentials where exchange in ('BINANCE_USDM','KRAKEN_FUTURES')");
const fills=[], funding=[];
// PAPER receipts use a separate venue and the same fill identity as every replay.
// Read by month so old receipts also appear when upgrading an existing checkpoint.
const paper=require('./paper-ledger-receipts.cjs')(db,start,end);
fills.push(...paper.fills);
refs.push(...paper.refs);
db.exec('COMMIT');
async function receipts(c){
 const venue=c.exchange,account=c.account_id;
 const context='nexusquant:'+c.owner_email+':'+account+':'+(venue==='KRAKEN_FUTURES'?'kraken-futures:':'');
 const key=await crypto.webcrypto.subtle.importKey('raw',Buffer.from(process.env.NQ_CREDENTIAL_MASTER_KEY,'base64'),'AES-GCM',false,['decrypt']);
 async function unlock(col,field){
  const data=await crypto.webcrypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(c[col+'_iv'],'base64'),additionalData:Buffer.from(context+field+':v1')},key,Buffer.from(c[col+'_ciphertext'],'base64'));
  return Buffer.from(data).toString();
 }
 const api=await unlock('api_key','api-key'),secret=await unlock('secret_key','secret-key');
 async function read(url,headers){
  const r=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(15000)});
  if(r.status===429 || r.status===418){
   const retry=r.headers.get('retry-after');
   const seconds=retry && !/^\d+$/.test(retry) ? Math.ceil((Date.parse(retry)-Date.now())/1000) : Number(retry);
   throw Error('LEDGER_RATE_LIMIT '+(Number.isFinite(seconds)?Math.max(60,seconds):60));
  }
  if(!r.ok)throw Error('exchange HTTP '+r.status);
  // Preserve the wire representation of numeric exchange identifiers.
  return JSON.parse((await r.text()).replace(/("(?:tranId|orderId|id)"\s*:\s*)(\d+)(?=\s*[,}])/g,'$1"$2"'));
 }
 async function bin(endpoint,params){
  const q=new URLSearchParams({...params,timestamp:String(Date.now()),recvWindow:'5000'});
  q.set('signature',crypto.createHmac('sha256',secret).update(q.toString()).digest('hex'));
  await new Promise(resolve=>setTimeout(resolve,200));
  const rows=await read(process.env.NQ_BINANCE_PROXY_URL+'/live/fapi/v1/'+endpoint+'?'+q,{'X-MBX-APIKEY':api});
  if(!Array.isArray(rows))throw Error('Invalid exchange response');
  return rows;
 }
 async function range(endpoint,params,lo,hi){
  const cacheKey=crypto.createHash('sha256').update(JSON.stringify([account,endpoint,params,lo,hi])).digest('hex');
  const saved=cacheDir && path.join(cacheDir,cacheKey);
  if(saved && fs.existsSync(saved))return JSON.parse(fs.readFileSync(saved,'utf8'));
  const rows=await bin(endpoint,{...params,startTime:lo,endTime:hi,limit:1000});
  if(saved && rows.length<1000){fs.writeFileSync(saved+'.tmp',JSON.stringify(rows),{mode:0o600});fs.renameSync(saved+'.tmp',saved);}
  if(rows.length<1000)return rows;
  if(lo===hi)throw Error('Timestamp pagination exhausted');
  const mid=Math.floor((lo+hi)/2);
  return [...await range(endpoint,params,lo,mid),...await range(endpoint,params,mid+1,hi)];
 }
 if(venue==='BINANCE_USDM'){
  // Discover traded symbols from account income as well as local order evidence.
  const symbols=new Map();
  function include(symbol,t){const a=symbols.get(symbol)||[t,t];symbols.set(symbol,[Math.min(a[0],t),Math.max(a[1],t)]);}
  for(const r of refs.filter(x=>x.account===account&&x.venue===venue&&(!previousEnd||x.time>=since)))include(r.symbol,r.time);
  for(let lo=since;lo<=end;lo+=7*86400000){
   for(const x of await range('income',{},lo,Math.min(end,lo+7*86400000-1))){
    if(x.symbol)include(x.symbol,x.time);
    if(x.incomeType==='FUNDING_FEE')funding.push({venue,account,symbol:x.symbol,id:String(x.tranId),asset:x.asset,amount:x.income,time:x.time});
   }
  }
  for(const [symbol,[first,last]] of symbols){
   const hi=Math.min(last+60000,end);
   for(let lo=Math.max(previousEnd?since:0,first-60000);lo<=hi;lo+=7*86400000){
    for(const t of await range('userTrades',{symbol},lo,Math.min(hi,lo+7*86400000-1)))fills.push({venue,account,symbol,id:String(t.id),order:String(t.orderId),qty:t.qty,price:t.price,gross:t.realizedPnl,fee:t.commission,feeAsset:t.commissionAsset,asset:'USDT',time:t.time});
   }
  }
 }else{
  async function kr(resource,q=''){
   const digest=crypto.createHash('sha256').update(q+resource.replace('/derivatives','')).digest();
   const auth=crypto.createHmac('sha512',Buffer.from(secret,'base64')).update(digest).digest('base64');
   return read('https://futures.kraken.com'+resource+(q?'?'+q:''),{APIKey:api,Authent:auth});
  }
  const executions=(await kr('/derivatives/api/v3/fills')).fills;
  const logs=(await kr('/api/history/v3/account-log','count=500')).logs;
  if(!Array.isArray(executions)||!Array.isArray(logs))throw Error('Incomplete Kraken response');
  if(executions.length>=100&&Math.min(...executions.map(x=>Date.parse(x.fillTime)))>=since)gaps.push(account+': execution archive requires pagination');
  if(logs.length>=500&&Math.min(...logs.map(x=>Date.parse(x.date)))>=since)gaps.push(account+': account log requires pagination');
  for(const x of executions.filter(x=>Date.parse(x.fillTime)>=since && Date.parse(x.fillTime)<=end)){
   const l=logs.filter(z=>z.execution===x.fill_id&&z.asset==='usd');
   fills.push({venue,account,symbol:x.symbol.toUpperCase(),id:x.fill_id,order:x.order_id,client:x.cliOrdId,qty:x.size,price:x.price,gross:l.length===1?l[0].realized_pnl??0:null,fee:l.length===1?l[0].fee??0:null,feeAsset:'USD',asset:'USD',time:Date.parse(x.fillTime)});
  }
  for(const l of logs.filter(x=>x.realized_funding&&x.asset==='usd'&&Date.parse(x.date)>=since&&Date.parse(x.date)<=end))funding.push({venue,account,symbol:String(l.contract).toUpperCase(),id:String(l.id),fill:l.execution,amount:l.realized_funding,asset:'USD',time:Date.parse(l.date)});
 }
}
(async()=>{
 for(const c of credentials.filter(c=>refs.some(r=>r.account===c.account_id&&r.venue===c.exchange)))await receipts(c);
 console.log(JSON.stringify({start,end,refs,cycles,fills,funding,gaps}));
})().catch(e=>{console.error(e.message);process.exitCode=e.message.startsWith('LEDGER_RATE_LIMIT')?75:1;});
