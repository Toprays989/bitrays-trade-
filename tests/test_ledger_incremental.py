import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace

sync = runpy.run_path(str(Path(__file__).resolve().parents[1]/'scripts/ledger-incremental.py'))['sync']


class IncrementalTest(unittest.TestCase):
    def test_retry_keeps_cursor_and_reuses_window(self):
        old=dict(start=1,end=100,refs=[],cycles=[],gaps=[],fills=[],funding=[])
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            snapshot=root/'2026-12.json'
            snapshot.write_text(json.dumps(old))
            with patch('subprocess.run',return_value=SimpleNamespace(returncode=75,stderr=b'LEDGER_RATE_LIMIT 120')) as call:
                sync(root,'2026-12',100000)
                state=json.loads((root/'2026-12.retry.json').read_text())
                self.assertEqual(json.loads(snapshot.read_text()),old)
                sync(root,'2026-12',state['retryAt']-1)
                self.assertEqual(call.call_count,1)
            delta=dict(old,end=state['cutoff'])
            with patch('subprocess.run',side_effect=[SimpleNamespace(returncode=0,stdout=json.dumps(delta)),None]) as call:
                sync(root,'2026-12',state['retryAt'])
                self.assertEqual(call.call_args_list[0].args[0][-2:],['100',str(state['cutoff'])])
            self.assertEqual(json.loads(snapshot.read_text()),delta)
            self.assertFalse((root/'2026-12.retry.json').exists())
