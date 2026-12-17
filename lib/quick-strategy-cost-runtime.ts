import {env,waitUntil} from "cloudflare:workers";
import {authorize,reevaluateDeskCosts,safeMessage} from "./desk-runner";
import {credentialContext,decryptCredential} from "./credential-vault";
import {getBinanceLiveOrderTrades,getBinanceLiveFundingIncomeRange} from "./binance-usdm-live";
import type {Plan,State} from "./desk-plan";
import {quickPositionCosts} from "./quick-strategy-costs";
import type {SettlementTrade} from "./strategy-live-settlement";
import {directionalDeskFunding} from './strategy-directional-funding';

// Refresh at most one active plan per cycle and once a minute per plan.
// No order writes; the independent DESK worker remains the sole position manager.
export async function syncQuickStrategyCosts(){
 const now=Date.now();
 const row=await env.DB.prepare("SELECT j.signal_id,j.desk_plan_id,j.owner_email,d.credential_iv,d.config,d.state FROM strategy_live_jobs j JOIN desk_plans d ON d.id=j.desk_plan_id WHERE d.active=1 AND json_extract(d.config,'$.strategy.exitPolicy.model')='QUICK_TREND_15M' AND json_extract(d.state,'$.leg') IS NOT NULL AND j.management_due<=? ORDER BY j.management_due LIMIT 1").bind(now).first<{signal_id:string;desk_plan_id:string;owner_email:string;credential_iv:string;config:string;state:string}>();
 if(!row)return;
 const token=crypto.randomUUID(),claim=await env.DB.prepare("UPDATE strategy_live_jobs SET management_due=?,management_token=? WHERE signal_id=? AND management_due<=?").bind(now+60000,token,row.signal_id,now).run();if(!claim.meta.changes)return;
 let ready=false;
 try{
  const p=JSON.parse(row.config) as Plan,s=JSON.parse(row.state) as State,c=await authorize(row.owner_email,p,row.credential_iv,false);
  const keys={apiKey:await decryptCredential(c.apiKeyCiphertext,c.apiKeyIv,credentialContext(row.owner_email,p.accountId,"api-key")),secretKey:await decryptCredential(c.secretKeyCiphertext,c.secretKeyIv,credentialContext(row.owner_email,p.accountId,"secret-key"))};
  const orders=[...new Map(s.history.filter(h=>h.size>0).map(h=>[h.id,h])).values()],trades=new Map<string,SettlementTrade[]>();
  for(const o of orders)if(o.exchangeId)trades.set(o.exchangeId,await getBinanceLiveOrderTrades(keys,p.symbol,o.exchangeId));
  let fundingObservedAt=Date.now();
  const start=s.strategyOpenedAt??s.lastAt!;
  const rawFunding=await getBinanceLiveFundingIncomeRange(keys,p.symbol,start,Date.now(),at=>{fundingObservedAt=at;});
  const funding=await directionalDeskFunding({symbol:p.symbol,side:s.leg!.side,start,end:fundingObservedAt,orders,trades,funding:rawFunding});
  const costs=quickPositionCosts(p.symbol,orders,trades,funding,s.leg!.left,fundingObservedAt);
  const publishedAt=Date.now();
  const write=await env.DB.prepare("UPDATE strategy_live_jobs SET management_json=?,management_token=NULL WHERE signal_id=? AND management_token=?").bind(JSON.stringify({...costs,publishedAt}),row.signal_id,token).run();
  ready=costs.known && write.meta.changes===1;
 }catch(error){
  await env.DB.prepare("UPDATE strategy_live_jobs SET management_json=?,management_token=NULL WHERE signal_id=? AND management_token=?").bind(JSON.stringify({known:false,observedAt:Date.now(),quantity:0,entryFeesUsdt:0,fundingUsdt:0,waitReason:safeMessage(error)}),row.signal_id,token).run();
 }
 if(ready)waitUntil(reevaluateDeskCosts(row.desk_plan_id));
}
