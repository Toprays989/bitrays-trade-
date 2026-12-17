import importlib.util
from pathlib import Path
import sqlite3
import unittest

script = Path(__file__).resolve().parents[1] / 'scripts/unified-fill-ledger.py'
spec = importlib.util.spec_from_file_location('ledger', script)
ledger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ledger)


class LedgerTest(unittest.TestCase):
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
