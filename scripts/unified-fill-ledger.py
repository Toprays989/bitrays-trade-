"""Build an atomic, read-only-to-trading monthly ledger from exchange receipts."""
import argparse
import collections
import json
import os
import sqlite3
import tempfile
from decimal import Decimal
from pathlib import Path

D = lambda x: Decimal(str(x))
ZERO = D(0)


def build(data, target):
    target = Path(target)
    fd, tmp = tempfile.mkstemp(dir=target.parent)
    os.close(fd)
    try:
        with sqlite3.connect(tmp) as db:
            result = reconcile(db, data)
        db.close()
        os.replace(tmp, target)
        return result
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def unique(rows, fields):
    seen = {}
    for row in rows:
        key = tuple(row[k] for k in fields)
        if key in seen and seen[key] != row:
            raise ValueError(f'Conflicting receipt {key}')
        seen[key] = row
    return list(seen.values())


def paired_hedge_owner(fee, peers, active, inventory):
    # Both legs share the same mark and funding rate at one settlement.
    if (fee['venue'] != 'BINANCE_USDM' or len(peers) != 2 or len(active) != 2
            or {r.get('positionSide') for r in active} != {'LONG', 'SHORT'}):
        return None
    other = next(row for row in peers if row['id'] != fee['id'])
    amount, opposite = D(fee['amount']), D(other['amount'])
    if amount * opposite >= 0:
        return None
    matches = []
    for owner, peer in (active, active[::-1]):
        if abs(amount) * inventory[peer['cycle']] == abs(opposite) * inventory[owner['cycle']]:
            matches.append(owner)
    return matches[0] if len(matches) == 1 else None


def reconcile(db, data):
    db.executescript("""
      CREATE TABLE fills(venue, account, symbol, fill_id TEXT, order_id TEXT, time INTEGER,
        qty TEXT, price TEXT, asset, gross TEXT, fee TEXT, fee_asset, source, cycle, exit_actor, reason,
        exit_user TEXT, exit_request_id TEXT, exit_requested_at INTEGER,
        PRIMARY KEY(venue,account,symbol,fill_id));
      CREATE TABLE funding(venue,account,symbol,transaction_id TEXT, time INTEGER,asset,amount TEXT,
        cycle,source,basis,PRIMARY KEY(venue,account,symbol,transaction_id));
      CREATE TABLE exceptions(kind,reference);
      CREATE TABLE cycle_check(cycle PRIMARY KEY, gross TEXT, fees TEXT, funding TEXT, net TEXT, matched INTEGER);
    """)
    refs = list(data['refs'])
    scope = lambda x: (x['venue'], x['account'], x['symbol'])
    reviewed=data.get('reviewed',{})
    existing_orders={scope(r)+(r.get('order'),) for r in refs}
    existing_clients={scope(r)+(r['client'],) for r in refs if r.get('client')}
    for r in reviewed.get('refs',[]):
        if scope(r)+(r['order'],) not in existing_orders and scope(r)+(r['client'],) not in existing_clients:
            refs.append(r)
    anchors={scope(row)+(row['id'],):row for row in reviewed.get('funding',[])}
    orders = collections.defaultdict(list)
    clients = collections.defaultdict(list)
    for r in refs:
        for field, index in [('order', orders), ('client', clients)]:
            if r.get(field):
                index[scope(r)+(r[field],)].append(r)
    issues = []
    totals = collections.defaultdict(lambda: [ZERO, ZERO, ZERO, 0])
    qty = collections.defaultdict(Decimal)
    by_cycle = collections.defaultdict(list)
    by_symbol = collections.defaultdict(list)
    by_fill = {}
    manual = collections.Counter()
    for f in unique(data['fills'], ('venue','account','symbol','id')):
        candidates = orders[scope(f)+(f['order'],)] or clients[scope(f)+(f.get('client'),)]
        r = candidates[0] if candidates and all(x==candidates[0] for x in candidates) else None
        cycle, source = (r['cycle'],r['source']) if r else (None,'UNATTRIBUTED')
        if not r:
            issues.append(('unattributed_fill', f['id']))
        if f['fee'] is None or f['gross'] is None or f['feeAsset'] != f['asset']:
            issues.append(('unpriced_fill', f['id']))
        command = (r or {}).get('manualExit') or {}
        db.execute('INSERT INTO fills VALUES ('+','.join('?'*19)+')',
                   (*scope(f), f['id'],f['order'],f['time'],str(f['qty']),str(f['price']),f['asset'],
                    None if f['gross'] is None else str(f['gross']),None if f['fee'] is None else str(f['fee']),f['feeAsset'],source,cycle,
                    r.get('actor') if r else None,r.get('reason') if r else None,
                    command.get('user'),command.get('requestId'),command.get('requestedAt')))
        by_symbol[scope(f)].append((f,r))
        by_fill[scope(f)+(f['id'],)] = r
        if r:
            by_cycle[cycle].append((f,r))
            qty[(cycle,r['client'])] += D(f['qty'])
            if r.get('actor')=='MANUAL':
                manual[(('PAPER ' if f['venue']=='PAPER' else '')+source,cycle,r['client'])] += 1
        if data['start']<=f['time']<=data['end']:
            a=totals[(('PAPER ' if f['venue']=='PAPER' else '')+f['asset'],source)]
            a[0]+=D(f['gross'] or 0)
            if f['feeAsset']==f['asset']:
                a[1]+=D(f['fee'] or 0)
            a[3]+=1
    bad=set()
    for r in refs:
        if r.get('qty') is None or abs(qty[(r['cycle'],r['client'])]-D(r['qty']))>D('0.00000001'):
            issues.append(('order_quantity',r['client']))
            bad.add(r['cycle'])
    allocations=collections.defaultdict(Decimal)
    funding_rows = unique(data['funding'], ('venue','account','symbol','id'))
    funding_at = collections.defaultdict(list)
    for row in funding_rows:
        funding_at[scope(row)+(row['time'],row['asset'])].append(row)
    for f in funding_rows:
        matched=by_fill.get(scope(f)+(f.get('fill'),))
        basis='execution' if matched else None
        anchor=anchors.get(scope(f)+(f['id'],))
        if not matched and anchor and not f.get('fill') and anchor['time']==f['time'] and D(anchor['amount'])==D(f['amount']) and anchor['asset']==f['asset']:
            ref=by_fill.get(scope(f)+(anchor['anchorFill'],))
            if ref and ref['cycle'] not in bad and not ref['close'] and anchor['opened']<=f['time']<anchor['closed']:
                matched,basis=ref,'verified_position_interval'
        if not matched:
            inventory=collections.defaultdict(Decimal)
            latest={}
            unknown=False
            for t,r in sorted(by_symbol[scope(f)],key=lambda x:x[0]['time']):
                if t['time']>f['time']:
                    break
                if not r:
                    unknown=True
                    continue
                inventory[r['cycle']]+=D(t['qty'])*(-1 if r['close'] else 1)
                latest[r['cycle']]=r
            active=[latest[c] for c,q in inventory.items() if q>0 and c not in bad]
            if len(active)==1 and not unknown:
                matched=active[0]
                basis='sole_position'
            elif active:
                if not unknown and not any(q != 0 and (q < 0 or c in bad) for c,q in inventory.items()):
                    matched = paired_hedge_owner(f, funding_at[scope(f)+(f['time'],f['asset'])], active, inventory)
                    if matched:
                        basis = 'paired_hedge_quantity'
                # Historical JS settlements rounded some 64-bit IDs. Only use
                # aliases constrained to active cycles and unique wire receipts.
                candidates=[]
                alias=float(f['id'])
                peers=[x for x in funding_rows if scope(x)==scope(f) and float(x['id'])==alias]
                for r in active:
                    c=next((x for x in data['cycles'] if x['cycle']==r['cycle']),None)
                    if c and any(float(k)==alias for k in c['claims']) and len(peers)==1 and not unknown:
                        candidates.append(r)
                if not matched and len(candidates)==1:
                    matched=candidates[0]
                    basis='unique_claim_and_position'
        cycle,source=(matched['cycle'],matched['source']) if matched else (None,'UNATTRIBUTED')
        if not matched:
            issues.append(('unattributed_funding',f['id']))
        allocations[cycle]+=D(f['amount'])
        totals[(f['asset'],source)][2]+=D(f['amount'])
        db.execute('INSERT INTO funding VALUES (?,?,?,?,?,?,?,?,?,?)',
                   (*scope(f),f['id'],f['time'],f['asset'],str(f['amount']),cycle,source,basis))
    verified=0
    net=ZERO
    for c in data['cycles']:
        key=c['cycle']
        rows=[f for f,r in by_cycle[key]]
        gross=sum((D(f['gross'] or 0) for f in rows),ZERO)
        fee=sum((D(f['fee'] or 0) for f in rows),ZERO)
        fund=allocations[key]
        actual=[gross,fee,fund,gross-fee+fund]
        ok=(key not in bad and len(rows)==c['tradeCount'] and all(f['feeAsset']=='USDT' and f['gross'] is not None and f['fee'] is not None for f in rows)
            and all(abs(x-D(c[k]))<D('0.00000001') for x,k in zip(actual,['gross','fees','funding','net'])))
        db.execute('INSERT INTO cycle_check VALUES (?,?,?,?,?,?)',(key,*map(str,actual),ok))
        if ok:
            verified+=1
            net+=actual[3]
        else:
            issues.append(('settlement_mismatch',key))
    issues.extend(('coverage',s) for s in data['gaps'])
    db.executemany('INSERT INTO exceptions VALUES (?,?)',issues)
    return {'cutoff':data['end'],'settlements':len(data['cycles']),'matched':verified,'verifiedNet':str(net),
            'manualCloseOrders':dict(collections.Counter(k[0] for k in manual)),
            'exceptions':dict(collections.Counter(x[0] for x in issues)),
            'byAssetSource':{str(k):list(map(str,v)) for k,v in totals.items()}}


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('snapshot')
    parser.add_argument('output')
    args=parser.parse_args()
    print(json.dumps(build(json.loads(Path(args.snapshot).read_text()),args.output),indent=2))
