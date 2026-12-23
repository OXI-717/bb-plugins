import contextlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import catalog_audit


class AuditPublicationTests(unittest.TestCase):
    def test_push_follows_publication_and_existing_dedup(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'inventory.json'
            config.write_text(json.dumps(dict(
                host='host', hosts=['host'], sourceId='audit', name='Inventory',
                owner='Operator', staleAfterMs=60000, notifyMissingRequired=True,
                registry=[dict(host='host', scheduler='systemd', scope='user',
                               unit='expected.timer', expectedPresent=True)],
            )))
            state = config.with_name('audit-state.json')
            calls = []
            reject = True

            def command(argv, **kwargs):
                if 'catalog_list' in argv:
                    return subprocess.CompletedProcess(argv, 0, '{"sources":[],"tasks":[]}')
                if 'catalog_publish' in argv:
                    return subprocess.CompletedProcess(argv, 0, json.dumps({'ok': not reject}))
                self.assertEqual(argv[1:3], ['push-notifications', 'send'])
                self.assertTrue(any(item['active'] for item in json.loads(state.read_text()).values()))
                calls.append(argv)
                return subprocess.CompletedProcess(argv, 0, '{"ok":true,"channels":["web"]}')

            inventory = dict(coverage=[dict(scheduler='systemd', scope='user', ok=True)],
                             observations=[])
            stdout = io.StringIO()
            with patch('sys.argv', ['audit', '--config', str(config), '--publish']), \
                    patch('catalog_audit.discover', return_value=inventory), \
                    patch('catalog_audit.subprocess.run', side_effect=command), \
                    contextlib.redirect_stdout(stdout):
                with self.assertRaisesRegex(RuntimeError, 'publication|rejected'):
                    catalog_audit.main()
                self.assertFalse(state.exists())
                self.assertEqual(calls, [])
                reject = False
                self.assertEqual(catalog_audit.main(), 0)
                self.assertEqual(catalog_audit.main(), 0)
            first, second = [json.loads(line) for line in stdout.getvalue().splitlines()]
            self.assertEqual(first['notification'], {'status': 'accepted', 'channels': ['web']})
            self.assertNotIn('notification', second)
            self.assertEqual(len(calls), 1)

    def test_notification_failure_distinguishes_no_channel_from_unknown(self):
        findings = {'key': {'kind': 'missing-required'}}
        events = [{'taskId': 'key', 'status': 'failed'}]
        with patch('catalog_audit.subprocess.run') as send:
            send.return_value = subprocess.CompletedProcess([], 1, '{"error":{"code":"not_delivered"}}')
            self.assertEqual(catalog_audit.notify_required_findings('bb', findings, events),
                             {'status': 'no-channel'})
            send.side_effect = subprocess.TimeoutExpired('bb', 15)
            self.assertEqual(catalog_audit.notify_required_findings('bb', findings, events),
                             {'status': 'unconfirmed'})
            self.assertEqual(send.call_count, 2)
            self.assertIsNone(catalog_audit.notify_required_findings('bb', findings, []))


class CoveredBBInventoryTests(unittest.TestCase):
    def write_config(self, directory, **extra):
        config = Path(directory) / 'inventory.json'
        config.write_text(json.dumps(dict(
            host='host', hosts=['host'], sourceId='audit', name='Inventory',
            owner='Operator', staleAfterMs=60000, registry=[], **extra)))
        return config

    def test_covered_observations_need_an_authoritative_source(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.write_config(directory, bbInventoryCoversObserved=True)
            with patch('sys.argv', ['audit', '--config', str(config)]):
                with self.assertRaisesRegex(ValueError, 'authoritative'):
                    catalog_audit.main()

    def test_non_boolean_flag_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.write_config(directory, bbInventorySource='bb-main', sources=['bb-main'],
                                       bbInventoryCoversObserved='yes')
            with patch('sys.argv', ['audit', '--config', str(config)]):
                with self.assertRaisesRegex(ValueError, 'boolean'):
                    catalog_audit.main()

    def test_invalid_resolved_retention_ms_is_rejected(self):
        for bad in (False, True, '30d', 0, -1, 59_999, 1.5):
            with self.subTest(bad=bad), tempfile.TemporaryDirectory() as directory:
                config = self.write_config(directory, resolvedRetentionMs=bad)
                with patch('sys.argv', ['audit', '--config', str(config)]):
                    with self.assertRaisesRegex(ValueError, 'retention'):
                        catalog_audit.main()

    def test_live_catalog_deduplicates_only_covered_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            config = self.write_config(directory, bbInventoryCoversObserved=True,
                                       bbInventorySource='bb-main', sources=['bb-main'])
            fresh = int(time.time() * 1000)
            covered = dict(scheduler='bb', sourceId='bb-main', id='auto_one', projectId='proj',
                           host='host', state='paused', missing=False)
            foreign = dict(scheduler='bb', sourceId='other', id='auto_two', projectId='proj',
                           host='host', state='paused', missing=False)
            catalog = dict(sources=[dict(id='bb-main', name='BB', lastSuccessAt=fresh,
                                         staleAfterMs=60000, error=None)], tasks=[covered, foreign])
            published = []

            def command(argv, **kwargs):
                if 'catalog_list' in argv:
                    return subprocess.CompletedProcess(argv, 0, json.dumps(catalog))
                published.append(json.loads(Path(argv[argv.index('--input-file') + 1]).read_text()))
                return subprocess.CompletedProcess(argv, 0, '{"ok":true}')

            inventory = dict(coverage=[dict(scheduler='bb', scope='proj', ok=True)], observations=[])
            stdout = io.StringIO()
            with patch('sys.argv', ['audit', '--config', str(config), '--publish']), \
                    patch('catalog_audit.discover', return_value=inventory), \
                    patch('catalog_audit.subprocess.run', side_effect=command), \
                    contextlib.redirect_stdout(stdout):
                self.assertEqual(catalog_audit.main(), 0)
                self.assertEqual(catalog_audit.main(), 0)
            reports = [json.loads(line) for line in stdout.getvalue().splitlines()]
            self.assertEqual([report['findings'] for report in reports], [1, 1])
            for payload in published:
                self.assertEqual(len(payload['tasks']), 1)
                self.assertTrue(payload['tasks'][0]['name'].startswith('OXI · unregistered ·'))
                self.assertIn('"auto_two"', payload['tasks'][0]['description'])
                # The covered entry never becomes a duplicate card.
                self.assertNotIn('"auto_one"', payload['tasks'][0]['description'])
