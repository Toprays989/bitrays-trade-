import importlib.util
from pathlib import Path
import sqlite3
import subprocess
import json
from decimal import Decimal
import unittest

script = Path(__file__).resolve().parents[1] / 'scripts/unified-fill-ledger.py'
spec = importlib.util.spec_from_file_location('ledger', script)
ledger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ledger)


class LedgerTest(unittest.TestCase):
    def test_two_paper_strategies_keep_exit_ownership_and_fees(self):
        run = subprocess.run(
            ['node', '--experimental-strip-types', 'tests/helpers/two-paper-strategies.mjs'],
            cwd=script.parents[1], capture_output=True, text=True, check=True)
        snapshot = json.loads(run.stdout)
        data = dict(snapshot, start=0, end=max(f['time'] for f in snapshot['fills']),
                    funding=[], cycles=[], gaps=[], fills=snapshot['fills'] * 2)
        with sqlite3.connect(':memory:') as db:
            result = ledger.reconcile(db, data)
            self.assertEqual(result['exceptions'], {})
            expected = [('STRATEGY_1', 'MANUAL', Decimal('9')), ('STRATEGY_2', 'DESK', Decimal('8'))]
            combined = Decimal(0)
            for source, actor, exit_price in expected:
                rows = db.execute('select qty,gross,fee,exit_actor from fills where source=? order by time,cast(fill_id as integer)', (source,)).fetchall()
                self.assertEqual([r[3] for r in rows], [None, actor])
                size = Decimal(rows[0][0])
                net = sum(Decimal(r[1])-Decimal(r[2]) for r in rows)
                entry = Decimal('8.2')
                self.assertAlmostEqual(net, size*((exit_price-entry)-(exit_price+entry)*Decimal('0.0004')), places=10)
                combined += net
            self.assertAlmostEqual(Decimal(str(snapshot['balance']))-1000, combined, places=10)

    def test_partial_fills_and_manual_strategy_exit(self):
        base = dict(venue='BINANCE_USDM', account='a', symbol='X', order='1')
        ref = dict(base, cycle='desk', source='STRATEGY_9', qty='2', client='client', close=True, actor='MANUAL')
        fill = dict(base, time=10, qty='1', price='20', asset='USDT', feeAsset='USDT', gross='1', fee='0.1', id='10')
        data = dict(start=0, end=20, refs=[ref], fills=[fill, dict(fill,id='11'),fill],
                    funding=[],cycles=[],gaps=[])
        with sqlite3.connect(':memory:') as db:
            result=ledger.reconcile(db,data)
            self.assertEqual(result['exceptions'],{})
            self.assertEqual(result['manualCloseOrders'],{'STRATEGY_9':1})
            self.assertEqual(db.execute('select count(*) from fills').fetchone()[0],2)
            self.assertEqual(db.execute('select distinct source,exit_actor from fills').fetchone(),('STRATEGY_9','MANUAL'))

    def test_conflicting_receipt(self):
        with self.assertRaises(ValueError):
            ledger.unique([dict(id='1',amount=2),dict(id='1',amount=3)],('id',))


if __name__ == '__main__':
    unittest.main()
