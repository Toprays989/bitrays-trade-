#!/usr/bin/env bash
# For app-only updates with unchanged runtime dependencies and migrations.
set -euo pipefail
release=${1:?release} digest=${2:?sha256}
[[ $release =~ ^[a-z0-9][a-z0-9.-]{0,50}$ && $digest =~ ^[a-f0-9]{64}$ ]]
root=/opt/nexus-quant-contract-trader
service=nexus-quant-contract-trader
archive="$root/incoming/$release.tgz"
exec 9>"$root/.web-release.lock"
flock -n 9
printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
old=$(docker inspect -f '{{.Image}}' "$service")
project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$service")
config=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$service")
[[ "$config" == "$root/current/docker-compose.server.yml" ]]
oldrelease=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$service" | sed -n 's/^NQ_RELEASE_ID=//p')
dir=$(mktemp -d "$root/releases/$release-XXXXXX")
tar -xzf "$archive" -C "$dir"
test -f "$dir/server/wrangler.json"
test -f "$dir/client/.vite/manifest.json"
docker tag "$old" "$service:before-$release"
printf 'FROM %s\nCOPY client/ /app/dist/client/\nCOPY server/ /app/dist/server/\n' "$service:before-$release" > "$dir/Dockerfile"
docker build --pull=false -q -t "$service:$release" "$dir"
activate() {
  docker tag "$1" "$service:latest"
  NQ_RELEASE_ID="$2" docker compose -p "$project" -f "$config" up -d --no-deps --no-build nexus-quant
}
healthy() {
  for attempt in {1..45}; do
    if curl -fsS --max-time 3 http://127.0.0.1:61527/api/system/release 2>/dev/null | python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("releaseId") != sys.argv[1])' "$1" 2>/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}
if ! activate "$service:$release" "$release" || ! healthy "$release"; then
  activate "$old" "$oldrelease"
  healthy "$oldrelease"
  echo "Previous release restored" >&2
  exit 1
fi
printf 'Activated %s; rollback image %s\n' "$release" "$old"
