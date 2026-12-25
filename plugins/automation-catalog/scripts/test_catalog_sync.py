import io
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import catalog_sync as s


class CatalogSyncResilienceTests(unittest.TestCase):
    def _write_config(self, root: Path, *, audit: bool = False):
        cfg = {
            'enabled': True,
            'serverUrl': 'http://127.0.0.1:38886',
            'sources': [
                {
                    'id': 'local-systemd',
                    'kind': 'systemd',
                    'name': 'Local systemd',
                    'intervalSeconds': 300,
                    'options': [],
                }
            ],
        }
        if audit:
            cfg['auditConfig'] = str(root / 'audit.json')
        path = root / 'sync.json'
        path.write_text(json.dumps(cfg))
        return path

    def test_corrupt_or_empty_state_file_is_quarantined_and_recovers(self):
        for broken in ['', '{truncated', '[]', json.dumps({'lastSuccess': 'not-a-dict'})]:
            with self.subTest(broken=broken), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                cfg = self._write_config(root)
                state_path = root / 'last-cycle.json'
                state_path.write_text(broken)
                state_path.chmod(0o600)
                ok = subprocess.CompletedProcess([], 0, '[]', '')
                buf = io.StringIO()
                with patch.object(s.subprocess, 'run', return_value=ok), \
                     patch.object(s.sys, 'argv', ['catalog_sync.py', '--config', str(cfg)]), \
                     patch.object(s.sys, 'stdout', buf):
                    rc = s.main()
                self.assertEqual(rc, 0)
                saved = json.loads(state_path.read_text())
                self.assertTrue(saved.get('recoveredCorruptState'))
                self.assertIn('local-systemd', saved['lastSuccess'])
                self.assertEqual(stat.S_IMODE(state_path.stat().st_mode), 0o600)
                quarantined = list(root.glob('last-cycle.corrupt-*.json'))
                self.assertEqual(len(quarantined), 1)
                self.assertEqual(quarantined[0].read_text(), broken)
                self.assertEqual(stat.S_IMODE(quarantined[0].stat().st_mode), 0o600)

    def test_start_state_write_is_atomic_via_replace(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cfg = self._write_config(root)
            ok = subprocess.CompletedProcess([], 0, '[]', '')
            replaces = []
            real_replace = os.replace
            def track_replace(src, dst):
                replaces.append((str(src), str(dst)))
                return real_replace(src, dst)
            with patch.object(s.subprocess, 'run', return_value=ok), \
                 patch.object(s.os, 'replace', side_effect=track_replace), \
                 patch.object(s.sys, 'argv', ['catalog_sync.py', '--config', str(cfg)]), \
                 patch.object(s.sys, 'stdout', io.StringIO()):
                rc = s.main()
            self.assertEqual(rc, 0)
            target = str(root / 'last-cycle.json')
            self.assertEqual(sum(1 for _, dst in replaces if dst == target), 2)

    def test_failed_collector_and_audit_record_safe_error_class_without_raw_stderr(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cfg = self._write_config(root, audit=True)
            marker = 'OPAQUE_DIAGNOSTIC_MARKER_12345'
            collector_fail = subprocess.CompletedProcess(
                [], 1, '', f'urllib.error.URLError: Connection refused detail {marker}\n'
            )
            audit_fail = subprocess.CompletedProcess(
                [], 1, '', f'rpc catalog_publish failed: validation failed detail {marker}\n'
            )
            buf = io.StringIO()
            with patch.object(s.subprocess, 'run', side_effect=[collector_fail, audit_fail]), \
                 patch.object(s.sys, 'argv', ['catalog_sync.py', '--config', str(cfg)]), \
                 patch.object(s.sys, 'stdout', buf):
                rc = s.main()
            self.assertEqual(rc, 1)
            output = buf.getvalue()
            self.assertNotIn(marker, output)
            rows = json.loads(output)
            self.assertEqual(rows[0]['source'], 'local-systemd')
            self.assertEqual(rows[0]['exitCode'], 1)
            self.assertEqual(rows[0]['errorClass'], 'connection_error')
            self.assertEqual(rows[1]['source'], 'inventory-audit')
            self.assertEqual(rows[1]['exitCode'], 1)
            self.assertEqual(rows[1]['errorClass'], 'validation_error')
            saved_text = (root / 'last-cycle.json').read_text()
            self.assertNotIn(marker, saved_text)

    def test_failed_command_name_reaches_state_and_log(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cfg = self._write_config(root, audit=True)
            collector = subprocess.CompletedProcess(
                [], 1, json.dumps(dict(error='Source unavailable (bb automation runs: exit 3)')), 'PRIVATE')
            audit = subprocess.CompletedProcess(
                [], 1, '', 'catalog_collect.SourceCommandTimeout: Source command failed: '
                           'bb plugin rpc call automation-catalog catalog_list: timeout\nPRIVATE')
            buf = io.StringIO()
            with patch.object(s.subprocess, 'run', side_effect=[collector, audit]), \
                 patch.object(s.sys, 'argv', ['catalog_sync.py', '--config', str(cfg)]), \
                 patch.object(s.sys, 'stdout', buf):
                self.assertEqual(s.main(), 1)
            rows = json.loads(buf.getvalue())
            self.assertEqual(rows, json.loads((root / 'last-cycle.json').read_text())['results'])
            self.assertEqual([(r['errorClass'], r['operation'], r['failure']) for r in rows], [
                ('command_failed', 'bb automation runs', 'exit 3'),
                ('timeout', 'bb plugin rpc call automation-catalog catalog_list', 'timeout')])
            self.assertNotIn('PRIVATE', buf.getvalue())

    def test_binding_status_reaches_state(self):
        status = dict(status='partial', findings=2, notChecked=['bb thread list: timeout'])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cfg = self._write_config(root, audit=True)
            done = [subprocess.CompletedProcess([], 0, '{}', ''),
                    subprocess.CompletedProcess([], 0, json.dumps(dict(findings=2, bindings=status)), '')]
            with patch.object(s.subprocess, 'run', side_effect=done), \
                 patch.object(s.sys, 'argv', ['catalog_sync.py', '--config', str(cfg)]), \
                 patch.object(s.sys, 'stdout', io.StringIO()):
                self.assertEqual(s.main(), 0)
            self.assertEqual(json.loads((root / 'last-cycle.json').read_text())['results'][1]['bindings'], status)

    def test_error_classification_covers_allowlist_and_fallback(self):
        cases = [
            ('subprocess.TimeoutExpired: timed out after 120s', 'timeout'),
            ('ConnectionRefusedError: [Errno 111] Connection refused', 'connection_error'),
            ('HTTP 503 Service Unavailable', 'http_error'),
            ('json.decoder.JSONDecodeError: Expecting value', 'json_error'),
            ('ValueError: Invalid input schema', 'validation_error'),
            ('PermissionError: Permission denied', 'permission_error'),
            ('FileNotFoundError: No such file or directory', 'not_found'),
            ('RuntimeError: Command failed', 'runtime_error'),
            ('unclassified opaque text with MARKER_VALUE', 'command_failed'),
            ('', 'command_failed'),
        ]
        for text, expected in cases:
            with self.subTest(expected=expected):
                self.assertEqual(s.classify_failure(text), expected)


if __name__ == '__main__':
    unittest.main()
