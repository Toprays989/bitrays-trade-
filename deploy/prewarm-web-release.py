"""Run the gateway switch with a separate CPU and block-I/O budget for its candidate."""
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

service = 'nexus-quant-contract-trader'
release = sys.argv[1]
if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,50}', release):
    sys.exit('Invalid release')
cid = subprocess.check_output(['docker', 'inspect', '-f', '{{.Id}}', service], universal_newlines=True).strip()
if not re.fullmatch('[0-9a-f]{64}', cid):
    sys.exit('Invalid container')
parents = [Path('/sys/fs/cgroup') / kind / 'docker' / cid for kind in ['cpu', 'blkio']]
groups = [path / 'web-prewarm' for path in parents]

def put(path, value):
    path.write_text(str(value))

def pids(group):
    return {int(n) for n in (group / 'cgroup.procs').read_text().split()}

def move(group, pid):
    try:
        put(group / 'cgroup.procs', pid)
    except ProcessLookupError:
        pass

def candidate(pid):
    try:
        proc = Path('/proc') / str(pid)
        env = (proc / 'environ').read_bytes().split(b'\0')
        return ('NQ_WEB_RELEASE=' + release).encode() in env and b'NQ_WEB_GATE=/tmp/nexus-active-port' in env
    except (FileNotFoundError, ProcessLookupError):
        return False

def restore():
    for parent, group in zip(parents, groups):
        if group.exists():
            # Forks inherit membership. Recheck until the child group is empty.
            for _ in range(100):
                members = pids(group)
                for pid in members:
                    move(parent, pid)
                try:
                    group.rmdir()
                    break
                except OSError:
                    time.sleep(.02)
            else:
                raise RuntimeError('Cannot restore scheduling for ' + str(group))

def status():
    return json.loads(subprocess.check_output(['docker','exec',service,'node','/app/deploy/web-release-control.mjs']))

def terminate(signum, frame):
    raise SystemExit(128 + signum)

for sig in [signal.SIGTERM, signal.SIGHUP]:
    signal.signal(sig, terminate)

restore()
before = status()['active']
if before == release:
    sys.exit(0)
# Resolve the physical backing device of this deployment; refuse ambiguous layouts.
device = subprocess.check_output(['findmnt','-n','-o','SOURCE','-T','/opt/nexus-quant-contract-trader/web-releases'], universal_newlines=True).strip()
disk = subprocess.check_output(['lsblk','-n','-o','PKNAME',device], universal_newlines=True).strip() or Path(device).name
major_minor = (Path('/sys/class/block') / disk / 'dev').read_text().strip()
switched = None
seen = set()
try:
    for group in groups:
        group.mkdir()
    put(groups[0]/'cpu.shares', 128)
    put(groups[0]/'cpu.cfs_quota_us', (groups[0]/'cpu.cfs_period_us').read_text().strip())  # one core
    put(groups[1]/'blkio.weight', 100)
    put(groups[1]/'blkio.throttle.read_bps_device', major_minor+' 33554432')
    put(groups[1]/'blkio.throttle.write_bps_device', major_minor+' 8388608')
    switched = subprocess.Popen(['docker','exec',service,'node','/app/deploy/web-release-control.mjs',release])
    while switched.poll() is None:
        for pid in pids(parents[0]) | pids(parents[1]):
            if candidate(pid):
                for group in groups:
                    move(group,pid)
        members = pids(groups[0]) & pids(groups[1])
        newly = members - seen
        if newly:
            seen.update(newly)
            print('candidate scheduled', sorted(newly), 'cpu shares=128 quota=1 core; blkio weight=100 read=32MiB/s write=8MiB/s',flush=True)
        time.sleep(.1)
    if switched.returncode:
        sys.exit(switched.returncode)
    if not seen:
        raise RuntimeError('Switch completed without observing the candidate priority')
finally:
    restore()
print('Production scheduling restored',flush=True)
