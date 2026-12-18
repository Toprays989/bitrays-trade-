module.exports=function paperLedgerReceipts(db,start,end){
const fills=[],refs=[];
const paperRefs=new Map();
const paper= db.prepare(`WITH orders AS (
 SELECT o.*,CASE WHEN o.source_business='STRATEGY' AND o.strategy_id>0
 THEN 'STRATEGY_' || o.strategy_id ELSE o.source_business END ledger_source FROM paper_orders o
)
 SELECT f.*,a.account_id,o.position_id,o.ledger_source AS source_business,o.exit_reason,o.client_order_id,
 CASE WHEN e.event_id IS NOT NULL THEN e.gross_pnl_usdt WHEN f.quantity=o.filled_quantity AND (SELECT count(*) FROM paper_fills one WHERE one.paper_order_id=o.id)=1 THEN o.realized_pnl_usdt END gross_pnl_usdt,e.request_key,
 (SELECT group_concat(DISTINCT ent.ledger_source) FROM orders ent
 WHERE ent.position_id=o.position_id AND ent.exit_reason IS NULL AND ent.filled_quantity>0) opening_sources
 FROM paper_fills f JOIN paper_accounts a ON a.id=f.paper_account_id
 JOIN orders o ON o.id=f.paper_order_id
 LEFT JOIN paper_execution_events e ON e.event_id=f.execution_event_id
 WHERE f.created_at BETWEEN ? AND ?`).all(start,end);
for(const f of paper){
 const venue='PAPER',account=String(f.paper_account_id),id=String(f.id),symbol=f.symbol;
 const close=Boolean(f.exit_reason),manual= f.exit_reason==='MANUAL_CLOSE';
 const src=close?f.opening_sources:f.source_business;
 const source=src==='MANUAL_ORDER'?'MANUAL':src?.includes(',')?'MIXED':src??'UNKNOWN';
 const order=String(f.paper_order_id), client=f.client_order_id;
 // A reference identifies one order. Accumulate its actual fills before comparing quantities.
 const cycle='paper-'+account+'-'+(f.position_id??('order-'+order));
 const key=[account,order].join('/');
 let r=paperRefs.get(key);
 if(!r){
  r={venue,account,symbol,order,client,cycle,source,qty:0,time:f.created_at,close,actor:manual?'MANUAL':close?'DESK':null,reason:f.exit_reason};
  if(manual)r.manualExit={user:f.owner_email,requestId:f.request_key,requestedAt:f.created_at};
  paperRefs.set(key,r);refs.push(r);
 }
 r.qty+=f.quantity;
 fills.push({venue,account,symbol,id,order,client,qty:f.quantity,price:f.price,gross:f.gross_pnl_usdt,fee:f.fee_usdt,asset:'USDT',feeAsset:'USDT',time:f.created_at});
}
return {fills,refs};
};
