#!/usr/bin/env bash
set -euo pipefail
directory=$(cd "$(dirname "$0")" && pwd)
slot_tmp=$(mktemp /usr/local/sbin/.nexus-paper-replay-slot-XXXXXX)
install -m 755 "$directory/paper-replay-slot.sh" "$slot_tmp"
mv -f "$slot_tmp" /usr/local/sbin/nexus-paper-replay-slot
for name in desk-forward paired-replay xrp-spcx; do
  unit=nexus-paper-$name.service
  source=$(systemctl show "$unit" -p FragmentPath | cut -d= -f2-)
  drop=/etc/systemd/system/$unit.d/50-web-release-slot.conf
  mapfile -t commands < <(grep '^ExecStart=' "$source" | tr -d '\r')
  [[ ${#commands[@]} == 1 && ${commands[0]} == ExecStart=/* ]]
  # Refuse to supersede an independently configured ExecStart override.
  for conf in /etc/systemd/system/"$unit".d/*.conf; do
    [[ "$conf" == "$drop" || ! -f "$conf" ]] || ! grep -q '^ExecStart=' "$conf" || exit 1
  done
  mkdir -p "$(dirname "$drop")"
  printf '[Service]\nExecStart=\nExecStart=/usr/local/sbin/nexus-paper-replay-slot %s\n' "${commands[0]#ExecStart=}" > "$drop.tmp"
  printf '%s\n' 'CPUShares=128' 'CPUQuota=50%' 'BlockIOReadBandwidth=/dev/vda 8M' 'BlockIOWriteBandwidth=/dev/vda 2M' >> "$drop.tmp"
  mv "$drop.tmp" "$drop"
done
systemctl daemon-reload
