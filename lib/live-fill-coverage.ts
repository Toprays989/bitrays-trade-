import type {PaperDb} from './paper-ledger.ts';

// Persist a real post-fill flat observation. Historical fills must not regain
// execution ownership when a later DESK position opens the same symbol.
// A changed event timestamp invalidates its old proof; pending/unknown orders
// and lifecycle positions never qualify for this coverage ledger.
export async function recordFlatLiveFillCoverage(db:PaperDb,owner:string,accountId:string,now=Date.now()){
  return db.prepare(`INSERT INTO live_order_fill_coverage(event_id,owner_email,account_id,event_created_at,event_updated_at,flat_snapshot_seen)
   SELECT o.id,o.owner_email,o.account_id,o.created_at,o.updated_at,a.seen
   FROM live_order_events o JOIN strategy_live_account_snapshots a ON a.owner_email=o.owner_email AND a.account_id=o.account_id
   WHERE o.owner_email=? AND o.account_id=? AND o.test_only=0 AND o.status='FILLED' AND o.position_side IN ('LONG','SHORT')
   AND o.created_at IS NOT NULL AND o.updated_at IS NOT NULL AND a.equity>0 AND a.seen>=? AND a.seen<=?
   AND MAX(o.created_at,o.updated_at)<=a.seen-5000
   AND NOT EXISTS(SELECT 1 FROM live_positions p WHERE p.source_event_id=o.id)
   AND NOT EXISTS(SELECT 1 FROM json_each(a.position_keys_json) k WHERE k.value=o.symbol||':'||o.position_side)
   AND NOT EXISTS(SELECT 1 FROM live_order_fill_coverage c WHERE c.event_id=o.id AND c.owner_email=o.owner_email AND c.account_id=o.account_id AND c.event_created_at=o.created_at AND c.event_updated_at=o.updated_at)
   ON CONFLICT(event_id) DO UPDATE SET owner_email=excluded.owner_email,account_id=excluded.account_id,event_created_at=excluded.event_created_at,event_updated_at=excluded.event_updated_at,flat_snapshot_seen=excluded.flat_snapshot_seen
   WHERE excluded.flat_snapshot_seen>=live_order_fill_coverage.flat_snapshot_seen`).bind(owner,accountId,now-15000,now+2000).run();
}
