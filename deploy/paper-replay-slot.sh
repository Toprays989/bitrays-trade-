#!/usr/bin/env bash
# Run one historical replay at a time and yield admission to Web releases.
set -eu
lock=/run/lock/nexus-web-paper
exec 6>"$lock.queue"
flock -x 6
exec 7>"$lock.admit"
flock -s 7
exec 8>"$lock.running"
flock -x 8
flock -u 7
exec 7>&-
exec 6>&-
# Keep the lease in this parent even when docker or a runner closes inherited FDs.
if [[ "$1" == /usr/bin/docker && "$2" == run ]]; then
  shift 2
  /usr/bin/docker run --cpu-shares 128 --cgroup-parent=/system.slice/nexus-paper-paired-replay.service "$@" 8>&-
else
  "$@" 8>&-
fi
