// Only a successful account snapshot acquired AFTER a terminal fill can absorb
// its reservation. Five seconds cover the private cache (2s) and observation
// skew; age alone never releases pending, partial or unknown executions.
export const LIVE_FILL_SNAPSHOT_GUARD_MS = 5_000;

export function unreflectedLiveOrderSql(snapshotSeenSql:string){
  return `o.test_only=0 AND (o.status IN ('PENDING','SUBMITTED','NEW','PARTIALLY_FILLED','CANCEL_PENDING','EXECUTION_UNKNOWN') OR
    (o.status='FILLED' AND NOT EXISTS(SELECT 1 FROM live_positions lp WHERE lp.source_event_id=o.id)
      AND (o.created_at IS NULL OR o.updated_at IS NULL OR (${snapshotSeenSql}) IS NULL
        OR MAX(o.created_at,o.updated_at)>(${snapshotSeenSql})-${LIVE_FILL_SNAPSHOT_GUARD_MS})))`;
}

// Reporting only: cross-symbol quantity is not a risk limit.
// d is a strategy-owned DESK plan. Filled entry quantity moves into leg.left;
// only its unbooked remainder stays reserved. Exit orders do not add exposure.
export const strategyHeldQuantitySql = `CASE
  WHEN json_extract(d.state,'$.ticket.close')=0 THEN
    ABS(COALESCE(json_extract(d.state,'$.leg.left'),0))+
    MAX(COALESCE(json_extract(d.state,'$.ticket.size'),0)-COALESCE(json_extract(d.state,'$.ticket.booked'),0),0)
  WHEN json_extract(d.state,'$.leg') IS NOT NULL THEN ABS(COALESCE(json_extract(d.state,'$.leg.left'),0))
  WHEN d.active=1 AND COALESCE(json_extract(d.state,'$.done'),0)=0 THEN ABS(json_extract(d.config,'$.quantity'))
  ELSE 0 END`;
