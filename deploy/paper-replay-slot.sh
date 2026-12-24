#!/usr/bin/env bash
# Admit concurrent historical replays, but queue new jobs during a Web release.
set -eu
lock=/run/lock/nexus-web-paper
exec 7>"$lock.admit"
flock -s 7
exec 8>"$lock.running"
flock -s 8
flock -u 7
exec 7>&-
# Keep the lease in this parent even when docker or a runner closes inherited FDs.
"$@" 8>&-
