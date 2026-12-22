#!/bin/sh
# Recover only a stalled polling loop. Ordinary endpoint errors keep their backoff.
set -eu
for runner in live-risk:3201 liquidation-monitor:3202; do
  name=nexus-quant-contract-trader-${runner%:*}
  port=${runner#*:}
  if ! docker inspect -f '{{.State.Running}}' "$name" | grep -qx true; then continue; fi
  status=$(timeout 12 docker exec "$name" node -e "
    fetch('http://127.0.0.1:$port/health', {signal: AbortSignal.timeout(4000)})
      .then(r => r.json()).then(h => {
        const attempts = [h.lastAttemptAt];
        if (h.pendingEntryReconciliation) attempts.push(h.pendingEntryReconciliation.lastAttemptAt);
        const cutoff = Date.now() - 15 * 60000;
        console.log(attempts.some(t => Number.isFinite(t) && t > 0 && t < cutoff) ? 'stalled' : 'running');
      }).catch(() => process.exitCode = 1);
  ") || continue
  if [ "$status" = stalled ]; then
    echo "Restarting stalled polling loop in $name"
    docker restart "$name"
  fi
done
