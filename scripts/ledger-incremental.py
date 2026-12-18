"""Refresh the shadow execution ledger. Production trading tables are read only."""
import datetime as dt
import json
import os
import re
import runpy
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ledger = runpy.run_path(str(HERE / 'unified-fill-ledger.py'))
identity = ('venue','account','symbol','id')


def save(path, value):
    tmp=path.with_suffix(path.suffix+'.new')
    with tmp.open('w') as f:
        json.dump(value,f,separators=(',',':'))
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp,path)


def merge(old, delta):
    if old and (old['start']!=delta['start'] or old['end']>delta['end']):
        raise ValueError('Month or watermark mismatch')
    result=dict(delta)
    for field in ['fills','funding']:
        result[field]=ledger['unique']((old or {}).get(field,[])+delta[field], identity)
    # Order history can be trimmed in production. Retain its earlier identity.
    for name,keys in [('refs',('venue','account','cycle','client')),('cycles',('cycle',))]:
        items={}
        for row in (old or {}).get(name,[])+delta[name]:
            key=tuple(row[k] for k in keys)
            items[key]=row
        result[name]=list(items.values())
    return result


def sync(directory, month, now):
    snapshot=directory/(month+'.json')
    previous=json.loads(snapshot.read_text()) if snapshot.exists() else None
    cursor=previous['end'] if previous else 0
    statefile=directory/(month+'.retry.json')
    state=json.loads(statefile.read_text()) if statefile.exists() else {}
    if state.get('cursor')!=cursor:
        state={}
    if now<state.get('retryAt',0):
        print('Backoff until',state['retryAt']);return
    # Use the same upper bound and page cache on restart, including after 429.
    cutoff=state.get('cutoff',now-5000)
    state.update(cursor=cursor,cutoff=cutoff)
    save(statefile,state)
    cache='/tmp/nq-ledger-pages-'+str(cutoff)
    # The collector is streamed into the container; embed its pure SQLite reader.
    module=(HERE/'paper-ledger-receipts.cjs').read_text(encoding='utf8')
    reader=(HERE/'ledger-month-snapshot.cjs').read_text(encoding='utf8').replace(
        "require('./paper-ledger-receipts.cjs')", "(()=>{const module={};"+module+"\nreturn module.exports})()")
    proc=subprocess.run(['docker','exec','-i','-e','LEDGER_PAGE_CACHE='+cache,
            'nexus-quant-contract-trader','node','-',month,str(cursor),str(cutoff)],
            input=reader.encode(),stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    if proc.returncode:
        error=proc.stderr.decode(errors='replace')
        if proc.returncode==75:
            attempts=state.get('attempts',0)+1
            hint=re.search(r'LEDGER_RATE_LIMIT (\d+)',error)
            delay=max(int(hint.group(1)) if hint else 60,min(3600,60*2**min(attempts-1,6)))
            state.update(attempts=attempts,retryAt=int(time.time()*1000)+delay*1000)
            save(statefile,state)
            print('Rate limited; cursor retained; delay seconds',delay)
            return
        raise RuntimeError(error[-400:])
    delta=json.loads(proc.stdout)
    if delta['gaps']:
        raise ValueError(delta['gaps'])
    joined=merge(previous,delta)
    review=directory/(month+'.reviewed.json')
    if review.exists():
        joined['reviewed']=json.loads(review.read_text())
    # Validate in a private staging database before publishing or advancing.
    staging=directory/(month+'.staging.sqlite')
    report=ledger['build'](joined,staging)
    blocking={'order_quantity','settlement_mismatch','unpriced_fill','coverage'}
    if blocking.intersection(report['exceptions']):
        save(directory/(month+'.blocked.json'),report)
        raise ValueError(report['exceptions'])
    os.replace(staging,directory/(month+'.sqlite'))
    save(snapshot,joined)
    save(directory/(month+'.report.json'),report)
    blocked=directory/(month+'.blocked.json')
    if blocked.exists():
        blocked.unlink()
    statefile.unlink()
    subprocess.run(['docker','exec','nexus-quant-contract-trader','rm','-rf','--',cache],check=True)
    print(json.dumps(report))


if __name__=='__main__':
    import fcntl
    os.umask(0o077)
    directory=Path(sys.argv[1])
    directory.mkdir(parents=True,exist_ok=True)
    with (directory/'incremental.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        now=int(time.time()*1000)
        month=(dt.datetime.utcnow()+dt.timedelta(hours=8)).strftime('%Y-%m')
        sync(directory,sys.argv[2] if len(sys.argv)>2 else month,now)
