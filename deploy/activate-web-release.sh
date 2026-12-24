#!/usr/bin/env bash
set -euo pipefail
root=/opt/nexus-quant-contract-trader
service=nexus-quant-contract-trader
release=${1:?release} digest=${2:?sha256}
[[ $release =~ ^[a-z0-9][a-z0-9.-]{0,50}$ && $digest =~ ^[a-f0-9]{64}$ ]]
exec 9>"$root/.web-release.lock"
flock -n 9
# Prevent new PAPER replays from starting, then let admitted work finish.
for name in desk-forward paired-replay xrp-spcx; do
  systemctl show "nexus-paper-$name.service" -p ExecStart | grep -q '/usr/local/sbin/nexus-paper-replay-slot'
done
exec 7>/run/lock/nexus-web-paper.admit
flock -x 7
exec 8>/run/lock/nexus-web-paper.running
flock -x 8
# Jobs already running when the slot wrapper was first installed have no lease.
for name in desk-forward paired-replay xrp-spcx; do
  while true; do
    pid=$(systemctl show "nexus-paper-$name.service" -p MainPID | cut -d= -f2)
    [[ "$pid" == 0 || ! -r "/proc/$pid/cmdline" ]] && break
    if tr '\0' '\n' <"/proc/$pid/cmdline" | grep -Fxq '/usr/local/sbin/nexus-paper-replay-slot'; then break; fi
    sleep 2
  done
done
echo "Replay slot acquired $(date -Is)"
archive="$root/incoming/$release.tgz"
printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
image=$(docker inspect -f '{{.Image}}' "$service")
docker exec "$service" test -S /tmp/nexus-web-release.sock
base="$root/web-releases"
umask 077
stage=$(mktemp -d "$base/.verify-XXXXXX")
probe="$service-verify-${stage##*-}"
cleanup() {
  docker rm -f "$probe" >/dev/null 2>&1 || true
  [[ "$stage" == "$base"/.verify-* ]] && rm -rf -- "$stage"
}
trap cleanup EXIT
dir="$base/$release"
if [[ -d "$dir" ]]; then
  [[ $(cat "$dir/sha256") == "$digest" ]]
else
  mkdir "$stage/bundle"
  tar -xzf "$archive" -C "$stage/bundle"
  test -s "$stage/bundle/server/wrangler.json"
  test -s "$stage/bundle/client/.vite/manifest.json"
  printf '%s\n' "$digest" > "$stage/bundle/sha256"
  mv -T "$stage/bundle" "$dir"
fi
# Verify the candidate in isolation before draining any production requests.
docker run -d --name "$probe" --network none --cpu-shares 128 --memory 768m --entrypoint sh \
  -v "$dir:/verify/bundle:ro" -e NQ_WEB_RELEASE="$release" \
  -e NQ_WRANGLER_CONFIG=/verify/bundle/server/wrangler.json \
  -e NQ_MINIFLARE_PERSIST_ROOT=/tmp/check -e HOST=127.0.0.1 "$image" \
  -c 'touch /app/.runtime.env; exec node /app/deploy/production-runtime.mjs' >/dev/null
docker exec -i "$probe" node --input-type=module - "$release" <<'JS'
import { setTimeout as delay } from "node:timers/promises";
const id=process.argv[2], base="http://127.0.0.1:3000";
let error;
for(let n=0;n<180;n++){
  try {
    const get = path => fetch(base+path,{signal:AbortSignal.timeout(2000)});
    const version=await get("/api/system/release");
    if(!version.ok || (await version.json()).releaseId!==id) throw Error("Wrong release");
    const home=await get("/");
    const html=await home.text();
    const asset=html.match(/(?:src|href)="(\/assets\/[^"]+\.js)"/);
    if(!home.ok || !asset || !(await get(asset[1])).ok) throw Error("Missing browser assets");
    process.exit(0);
  } catch(e) { error=e; }
  await delay(300);
}
throw error;
JS
docker rm -f "$probe" >/dev/null
printf '{"release":"%s","sha256":"%s"}\n' "$release" "$digest" > "$dir/verified.json.tmp"
mv -f "$dir/verified.json.tmp" "$dir/verified.json"
python3 "$(dirname "$0")/prewarm-web-release.py" "$release"
curl -fsS --max-time 5 http://127.0.0.1:61527/api/system/release | python3 -c 'import json,sys;sys.exit(json.load(sys.stdin)["releaseId"]!=sys.argv[1])' "$release"
