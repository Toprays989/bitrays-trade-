import {env} from "cloudflare:workers";
import {authorize,heartbeat,peerPlan} from "./desk-runner";
import {deskRule} from "./desk-market";
import {check,initialState,validate,type Plan} from "./desk-plan";

// All statements succeed together. A failed analysis claim, owner trigger or
// duplicate key rolls back the plan as well as its compatibility receipt.
export async function admitConfirmedDesk(owner:string,plan:Plan,clientId:string,reference:number,expires:number|null){
  check(await heartbeat(),"DESK 执行器离线");
  const credential=await authorize(owner,plan);
  validate(plan,await deskRule(plan.venue,plan.symbol));
  const digest=clientId.slice(3,35);
  const id=[digest.slice(0,8),digest.slice(8,12),digest.slice(12,16),digest.slice(16,20),digest.slice(20,32)].join("-");
  check(!await peerPlan(owner,plan,id),"同合约已有 DESK 计划");
  const state=initialState();
  state.paused=false;
  const now=Date.now();
  const db=env.DB;
  const analysis=plan.confirmedOrder?.analysisId??null;
  const side=plan.side==="LONG"?"BUY":"SELL";
  const receipt=JSON.stringify({deskPlanId:id,manager:"DESK"});
  const writes=[
    db.prepare(`INSERT INTO live_order_events(owner_email,account_id,credential_id,client_order_id,symbol,side,position_side,order_type,quantity,reference_price,estimated_notional,test_only,status,response_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,0,'DESK_ACCEPTED',?,?,?)`).bind(owner,plan.accountId,plan.credentialId,clientId,plan.symbol,side,plan.side,plan.type,plan.quantity,reference,reference*plan.quantity,receipt,now,now),
  ];
  if(analysis)writes.push(db.prepare(`UPDATE semi_auto_analyses SET live_order_event_id=(SELECT id FROM live_order_events WHERE client_order_id=?),updated_at=?
    WHERE id=? AND owner_email=? AND live_order_event_id IS NULL AND ?>?`).bind(clientId,now,analysis,owner,expires,now));
  writes.push(db.prepare(`INSERT INTO desk_plans(id,owner,account,symbol,credential_iv,config,state,active,due,updated)
    VALUES(?,?,?,?,?,CASE WHEN NOT EXISTS(SELECT 1 FROM desk_plans WHERE owner=? AND account=? AND symbol=? AND active=1)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM semi_auto_analyses a JOIN live_order_events e ON e.id=a.live_order_event_id WHERE a.id=? AND e.client_order_id=?))
      THEN ? ELSE NULL END,?,1,?,?)`).bind(id,owner,plan.accountId,plan.symbol,credential.apiKeyIv,owner,plan.accountId,plan.symbol,analysis,analysis,clientId,JSON.stringify(plan),JSON.stringify(state),now,now));
  await db.batch(writes);
  return Response.json({pending:true,deskPlanId:id,order:{clientOrderId:clientId,status:"DESK_ACCEPTED"}},{status:201});
}
