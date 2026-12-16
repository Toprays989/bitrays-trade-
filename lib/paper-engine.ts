import { closePaper,executePaper,changePaper,type PaperDb } from "./paper-ledger.ts";
import { type PaperPosition,type PaperDirection } from "./paper-execution-model.ts";
import { decideManagedExit } from "./unified-trading-policy.ts";
import {QUICK_TREND_MODEL} from "./quick-three-minute.ts";

export async function runPaperCycle(db:PaperDb,readMarks:(symbols:string[])=>Promise<Map<string,number>>,owner?:string){
  const pending=(await db.prepare(`SELECT o.*,a.account_id FROM paper_orders o JOIN paper_accounts a ON a.id=o.paper_account_id WHERE o.status='NEW' AND a.status='ACTIVE' AND (? IS NULL OR o.owner_email=?) ORDER BY o.updated_at,o.id LIMIT 100`).bind(owner??null,owner??null).all<{
    id:number;owner_email:string;account_id:string;symbol:string;direction:PaperDirection;quantity:number;limit_price:number;take_profit_plan_json:string;stop_loss_plan_json:string;manager_key:string;strategy_id:number|null;config_version:number|null;exit_policy_json:string;
  }>()).results;
  const open=(await db.prepare("SELECT p.*,a.account_id FROM paper_positions p JOIN paper_accounts a ON a.id=p.paper_account_id WHERE p.status='OPEN' AND (? IS NULL OR p.owner_email=?) ORDER BY p.updated_at,p.id LIMIT 100").bind(owner??null,owner??null).all<PaperPosition&{symbol:string;owner_email:string;account_id:string;opened_at:number;exit_policy_json:string}>()).results;
  const marks=await readMarks([...new Set([...pending.map(o=>o.symbol),...open.map(p=>p.symbol)])]).catch(()=>new Map<string,number>());
  let filled=0,closed=0,errors=0;
  for(const p of open){
    const price=marks.get(p.symbol);
    if(!price){errors++;continue;}
    try{
      let costs;
      if(JSON.parse(p.exit_policy_json).model===QUICK_TREND_MODEL){
        const entry=await db.prepare("SELECT COALESCE(SUM(o.fee_usdt),0) fees,COALESCE(SUM(o.filled_quantity),0) quantity FROM paper_orders o WHERE o.position_id=? AND o.direction=? AND o.status='FILLED' AND o.exit_reason IS NULL").bind(p.id,p.direction).first<{fees:number;quantity:number}>();
        const a=await db.prepare("SELECT fee_rate_bps FROM paper_accounts WHERE owner_email=? AND account_id=?").bind(p.owner_email,p.account_id).first<{fee_rate_bps:number}>();
        const policy=JSON.parse(p.exit_policy_json);policy.exitFeeBps=Math.max(policy.exitFeeBps,a?.fee_rate_bps??0);
        p.exit_policy_json=JSON.stringify(policy);
        costs={known:!!entry&&entry.quantity>0,entryFeesUsdt:entry?entry.fees*p.quantity/entry.quantity:0,fundingUsdt:0,quantity:p.quantity,observedAt:Date.now()};
      }
      const reason=decideManagedExit(p,price,Date.now(),costs);if(reason){await closePaper(db,p.owner_email,p.id,price,reason,`AUTO-${p.id}-${p.revision}-${reason}`,p.revision);closed++;}
    }
    catch{
      const current=await db.prepare("SELECT status,revision FROM paper_positions WHERE id=?").bind(p.id).first<{status:string;revision:number}>();
      if(current?.status==="OPEN"&&current.revision===p.revision)errors++;
    }
  }
  for(const o of pending){
    // A preceding protective exit may already have cancelled this order.
    if(!await db.prepare("SELECT id FROM paper_orders WHERE id=? AND status='NEW'").bind(o.id).first())continue;
    try{
      const binding=o.manager_key==="MANUAL"?null:await db.prepare("SELECT revision FROM strategy_execution_bindings WHERE strategy_id=? AND owner_email=? AND account_id=? AND environment='PAPER' AND enabled=1 AND config_version=? AND EXISTS(SELECT 1 FROM strategies WHERE id=strategy_execution_bindings.strategy_id AND status<>'ARCHIVED')").bind(o.strategy_id,o.owner_email,o.account_id,o.config_version).first<{revision:number}>();
      if(o.manager_key!=="MANUAL"&&!binding){await changePaper(db,o.owner_email,"CANCEL_ORDER",o.id,`PAUSED-LIMIT-${o.id}`);continue;}
      const price=marks.get(o.symbol);
      if(!price){errors++;continue;}
      if(o.direction==="LONG"?price>o.limit_price:price<o.limit_price)continue;
      await executePaper(db,{owner:o.owner_email,accountId:o.account_id,symbol:o.symbol,direction:o.direction,quantity:o.quantity,price,pendingOrderId:o.id,requestId:`LIMIT-${o.id}-FILL`,takeProfitPlan:JSON.parse(o.take_profit_plan_json),stopLossPlan:JSON.parse(o.stop_loss_plan_json),sourceBusiness:"PAPER_LIMIT",managerKey:o.manager_key,strategyId:o.strategy_id??undefined,configVersion:o.config_version??undefined,exitPolicy:JSON.parse(o.exit_policy_json),bindingRevision:binding?.revision});filled++;
    }
    catch{if(await db.prepare("SELECT id FROM paper_orders WHERE id=? AND status='NEW'").bind(o.id).first())errors++;}
  }
  // Rotate bounded batches, including stale symbols, so the oldest 100 cannot
  // permanently starve later accounts. This timestamp does not grant ownership.
  const touched=[...open.map(p=>db.prepare("UPDATE paper_positions SET updated_at=? WHERE id=? AND status='OPEN'").bind(Date.now(),p.id)),...pending.map(o=>db.prepare("UPDATE paper_orders SET updated_at=? WHERE id=? AND status='NEW'").bind(Date.now(),o.id))];
  if(touched.length)await db.batch(touched);
  if(!owner)await db.prepare("INSERT OR REPLACE INTO paper_runner_heartbeat(id,seen,checked,errors) VALUES(1,?,?,?)").bind(Date.now(),open.length+pending.length,errors).run();
  return {environment:"PAPER",checked:open.length+pending.length,filled,closed,errors};
}
