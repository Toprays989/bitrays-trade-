import {env} from "cloudflare:workers";
import {authorize} from "./desk-runner";
import type {Plan,State} from "./desk-plan";
import {credentialContext,decryptCredential} from "./credential-vault";
import {getBinanceLiveOrderTrades,getBinanceLiveFundingIncomeRange} from "./binance-usdm-live";
import {buildStrategyLiveSettlement,type SettlementTrade} from "./strategy-live-settlement";
import {tradingAssert} from "./unified-trading-policy";
import {directionalDeskFunding} from './strategy-directional-funding';

export async function syncStrategyLiveSettlement(){
 const now=Date.now();
 const job=await env.DB.prepare(`SELECT j.*,d.config,d.state,d.credential_iv FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id WHERE d.active=0 AND json_extract(d.state,'$.leg') IS NULL AND json_extract(d.state,'$.ticket') IS NULL AND json_extract(d.state,'$.protectionTicket') IS NULL AND (j.settlement_state='PENDING' OR (j.settlement_state='SYNCED' AND j.created_at>=?)) AND j.next_sync<=? ORDER BY j.next_sync,j.created_at LIMIT 1`).bind(now-86400000,now).first<{signal_id:string;desk_plan_id:string;owner_email:string;account_id:string;symbol:string;config:string;state:string;credential_iv:string;sync_failures:number}>();
 if(!job)return;
 const token=crypto.randomUUID();
 const claim=await env.DB.prepare("UPDATE strategy_live_jobs SET sync_token=?,next_sync=? WHERE signal_id=? AND next_sync<=?").bind(token,now+60000,job.signal_id,now).run();if(claim.meta.changes!==1)return;
 try{
  const plan=JSON.parse(job.config) as Plan,state=JSON.parse(job.state) as State;
  const c=await authorize(job.owner_email,plan,job.credential_iv,false);
  const keys={apiKey:await decryptCredential(c.apiKeyCiphertext,c.apiKeyIv,credentialContext(job.owner_email,job.account_id,"api-key")),secretKey:await decryptCredential(c.secretKeyCiphertext,c.secretKeyIv,credentialContext(job.owner_email,job.account_id,"secret-key"))};
  const orders=[...new Map(state.history.map(h=>[h.id,h])).values()];
  const trades=new Map<string,SettlementTrade[]>();
  for(const o of orders)if(o.size>0&&o.exchangeId)trades.set(o.exchangeId,await getBinanceLiveOrderTrades(keys,job.symbol,o.exchangeId));
  const preliminary=buildStrategyLiveSettlement(job.symbol,orders,trades,[]);
  const rawFunding=preliminary.firstFillAt&&preliminary.lastFillAt?await getBinanceLiveFundingIncomeRange(keys,job.symbol,preliminary.firstFillAt,preliminary.lastFillAt):[];
  const funding=preliminary.firstFillAt&&preliminary.lastFillAt?await directionalDeskFunding({symbol:job.symbol,side:plan.side,start:preliminary.firstFillAt,end:preliminary.lastFillAt,orders,trades,funding:rawFunding}):[];
  const settlement={...buildStrategyLiveSettlement(job.symbol,orders,trades,funding),observedAt:Date.now()};
  const stateName=!settlement.priced?'UNPRICED':settlement.lastFillAt&&now-settlement.lastFillAt<300000?'PENDING':'SYNCED';
  const q=(sql:string,values:(string|number)[])=>env.DB.prepare(sql).bind(...values);
  const writes=settlement.fundingIds.map(id=>q("INSERT OR IGNORE INTO strategy_live_funding_claims(owner_email,account_id,transaction_id,desk_plan_id) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM strategy_live_jobs WHERE signal_id=? AND sync_token=?)",[job.owner_email,job.account_id,id,job.desk_plan_id,job.signal_id,token]));
  writes.push(q("UPDATE strategy_live_jobs SET settlement_state=?,settlement_json=?,sync_token=NULL,next_sync=?,last_error=NULL,sync_failures=0 WHERE signal_id=? AND sync_token=?",[stateName,JSON.stringify(settlement),now+(stateName==='PENDING'?60000:3600000),job.signal_id,token]));
  const result=await env.DB.batch(writes);tradingAssert(result.at(-1)?.meta.changes===1,"结算执行权已变化");
 }catch(error){await env.DB.prepare("UPDATE strategy_live_jobs SET sync_token=NULL,next_sync=?,sync_failures=sync_failures+1,last_error=? WHERE signal_id=? AND sync_token=?").bind(now+Math.min(3600000,30000*2**Math.min(job.sync_failures,7)),error instanceof Error?error.message:"成交结算失败",job.signal_id,token).run();}
}
