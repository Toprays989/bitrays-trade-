import { closePaper,executePaper,type PaperDb } from "./paper-ledger.ts";
import { paperExitReason,type PaperPosition,type PaperDirection } from "./paper-execution-model.ts";

export async function runPaperCycle(db:PaperDb,readMarks:(symbols:string[])=>Promise<Map<string,number>>,owner?:string){
  const pending=(await db.prepare(`SELECT o.*,a.account_id FROM paper_orders o JOIN paper_accounts a ON a.id=o.paper_account_id WHERE o.status='NEW' AND a.status='ACTIVE' AND (? IS NULL OR o.owner_email=?) ORDER BY o.updated_at,o.id LIMIT 100`).bind(owner??null,owner??null).all<{
    id:number;owner_email:string;account_id:string;symbol:string;direction:PaperDirection;quantity:number;limit_price:number;take_profit_plan_json:string;stop_loss_plan_json:string;
  }>()).results;
  const open=(await db.prepare("SELECT p.*,a.account_id FROM paper_positions p JOIN paper_accounts a ON a.id=p.paper_account_id WHERE p.status='OPEN' AND (? IS NULL OR p.owner_email=?) ORDER BY p.updated_at,p.id LIMIT 100").bind(owner??null,owner??null).all<PaperPosition&{symbol:string;owner_email:string;account_id:string}>()).results;
  const marks=await readMarks([...new Set([...pending.map(o=>o.symbol),...open.map(p=>p.symbol)])]);
  let filled=0,closed=0,errors=0;
  for(const p of open){
    const price=marks.get(p.symbol);
    if(!price){errors++;continue;}
    try{const reason=paperExitReason(p,price);if(reason){await closePaper(db,p.owner_email,p.id,price,reason,`AUTO-${p.id}-${p.revision}-${reason}`,p.revision);closed++;}}
    catch{
      const current=await db.prepare("SELECT status,revision FROM paper_positions WHERE id=?").bind(p.id).first<{status:string;revision:number}>();
      if(current?.status==="OPEN"&&current.revision===p.revision)errors++;
    }
  }
  for(const o of pending){
    const price=marks.get(o.symbol);
    if(!price){errors++;continue;}
    if(o.direction==="LONG"?price>o.limit_price:price<o.limit_price)continue;
    // A preceding protective exit may already have cancelled this order.
    if(!await db.prepare("SELECT id FROM paper_orders WHERE id=? AND status='NEW'").bind(o.id).first())continue;
    try{await executePaper(db,{owner:o.owner_email,accountId:o.account_id,symbol:o.symbol,direction:o.direction,quantity:o.quantity,price,pendingOrderId:o.id,requestId:`LIMIT-${o.id}-FILL`,takeProfitPlan:JSON.parse(o.take_profit_plan_json),stopLossPlan:JSON.parse(o.stop_loss_plan_json),sourceBusiness:"PAPER_LIMIT"});filled++;}
    catch{if(await db.prepare("SELECT id FROM paper_orders WHERE id=? AND status='NEW'").bind(o.id).first())errors++;}
  }
  // Rotate bounded batches, including stale symbols, so the oldest 100 cannot
  // permanently starve later accounts. This timestamp does not grant ownership.
  const touched=[...open.map(p=>db.prepare("UPDATE paper_positions SET updated_at=? WHERE id=? AND status='OPEN'").bind(Date.now(),p.id)),...pending.map(o=>db.prepare("UPDATE paper_orders SET updated_at=? WHERE id=? AND status='NEW'").bind(Date.now(),o.id))];
  if(touched.length)await db.batch(touched);
  if(!owner)await db.prepare("INSERT OR REPLACE INTO paper_runner_heartbeat(id,seen,checked,errors) VALUES(1,?,?,?)").bind(Date.now(),open.length+pending.length,errors).run();
  return {environment:"PAPER",checked:open.length+pending.length,filled,closed,errors};
}
