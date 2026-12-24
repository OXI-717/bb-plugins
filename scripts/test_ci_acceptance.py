"""Public PR metadata is input, never a command or a source of diagnostics."""
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import check_unified_release as release
import live_acceptance as acceptance

ROOT = Path(__file__).resolve().parents[1]
HEAD = 'a' * 40
OTHER = 'b' * 40


def ago(seconds):
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


def local():
    return dict(head=HEAD, scope='local', reason='Pure calculation', data='Recorded sample',
                result='Count matched', source='Independent count')


def live():
    return dict(
        head=HEAD, scope='live', route='client through gateway to provider and back',
        boundaries=['network', 'model', 'limits'], expected=['tool round trip'],
        limits=dict(mode='measured', basis='Observed latency', period='One week',
                    samples=49, margin='Twice the peak'),
        baseline=dict(at=ago(90), source='Client log', failure='Interrupted stream'),
        candidate=dict(at=ago(60), source='Client trace', independent='Gateway counter',
                       mode='live', data='One turn', preflight='Public TLS route',
                       steps=['user', 'boundary', 'turn', 'tool', 'resume', 'stream', 'usage', 'result'],
                       results={'tool round trip': 'pass'}),
    )


class UnifiedReleaseTests(unittest.TestCase):
    def test_handler_arguments(self):
        for suffix in (')', ', owner, telemetry)', ',\n  owner)'):
            with self.subTest(suffix=suffix):
                self.assertTrue(release.has_selection_check('), selection,\n checkNativeStopped' + suffix))
        for args in ('selection)', 'selection,checkNativeStoppedLater)', 'other,checkNativeStopped)',
                     'selection,undefined,checkNativeStopped)', 'selection,checkNativeStopped()'):
            with self.subTest(args=args):
                self.assertFalse(release.has_selection_check('),' + args))

    def test_explicit_missing_floor_cannot_be_ignored(self):
        run = subprocess.run([sys.executable, str(ROOT / 'scripts/check_unified_release.py'),
                              '--main-ref', 'missing:ref'], cwd=ROOT, timeout=15, capture_output=True)
        self.assertEqual(run.returncode, 2)


class ReceiptTests(unittest.TestCase):
    def check_cli(self, record, *flags, ok=False, body=None, changes=None):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'input.json'
            if body is None:
                path.write_text(json.dumps(record))
                source = ['--receipt', str(path), '--head', HEAD]
            else:
                path.write_text(json.dumps({'pull_request': {'body': body, 'head': {'sha': HEAD}}}))
                source = ['--event', str(path)]
            if changes is not None:
                diff = Path(folder) / 'changed'
                diff.write_bytes(changes)
                source.extend(['--changed-files', str(diff)])
            result = subprocess.run(
                [sys.executable, '-I', str(ROOT / 'scripts/live_acceptance.py'), *source, *flags],
                capture_output=True, timeout=10, text=True)
        self.assertEqual(result.returncode, 0 if ok else 1, result.stderr)
        self.assertNotIn('private-marker', result.stdout + result.stderr)
        return result.stderr

    def test_event_head_single_block_and_duplicate_keys(self):
        def fence(data):
            return '```live-acceptance\r\n' + data + '\r\n```\r\n'
        data = json.dumps(local())
        self.check_cli(None, body='Summary\r\n' + fence(data), ok=True)
        for body in ('', fence(data) * 2, fence(data.replace(HEAD, OTHER)),
                     fence('{"head":"private-marker",' + data[1:]), fence('private-marker')):
            with self.subTest(body=body):
                self.check_cli(None, body=body)

    def test_local_and_rule_changes(self):
        record = local()
        self.check_cli(record, ok=True)
        self.check_cli(record, '--ready', OTHER)
        self.check_cli(record, '--rules')
        self.check_cli(dict(record, candidate=live()['candidate']))
        self.check_cli(dict(record, reason=' '))
        self.check_cli(dict(record, result='blocked'))
        record['models'] = {'First': 'case A', ' FIRST ': 'case B'}
        self.check_cli(record, '--rules')
        record['models'] = {'First': 'case A', 'Second': 'case B'}
        self.check_cli(record, '--rules', ok=True)

    def test_diff_cannot_downgrade_evidence(self):
        self.check_cli(local(), changes=b'docs/notes.md\0plugins/demo/src/app.test.ts\0', ok=True)
        for changes in (b'', b'not-terminated', b'plugins/demo/server.ts\0', b'scripts/upgrade-pool.sh\0',
                        b'plugins/demo/skills/example/SKILL.md\0', b'AGENTS.md\0'):
            with self.subTest(changes=changes):
                self.check_cli(local(), changes=changes)
        mixed = b'AGENTS.md\0plugins/demo/server.ts\0'
        self.check_cli(live(), changes=mixed)
        self.check_cli(dict(live(), models={'one': 'first', 'two': 'second'}), changes=mixed, ok=True)

    def test_required_evidence(self):
        with self.assertRaises(acceptance.Blocked):
            acceptance.validate(local(), OTHER)
        with self.assertRaises(acceptance.Blocked):
            acceptance.validate(local(), HEAD, require_live=True)
        with self.assertRaises(acceptance.Blocked):
            acceptance.validate(live(), HEAD, ready=OTHER)
        for step in live()['candidate']['steps']:
            with self.subTest(step=step), self.assertRaises(acceptance.Blocked):
                record = live()
                record['candidate']['steps'].remove(step)
                acceptance.validate(record, HEAD)

    def test_live_delivery(self):
        record = live()
        self.check_cli(record, ok=True)
        self.check_cli(record, '--ready', OTHER)
        record['delivery'] = dict(record['candidate'], target='installed client', revision=OTHER,
                                  at=ago(20), source='Installed trace', independent='Server count')
        self.check_cli(record, '--ready', OTHER, ok=True)
        self.check_cli(record, '--ready', HEAD)
        record['delivery']['source'] = record['candidate']['source']
        self.check_cli(record, '--ready', OTHER)

    def test_missing_or_unproven_evidence(self):
        for path, value in [
            ('expected', []), ('boundaries', ['other']), ('candidate.mode', 'mock'),
            ('candidate.at', ago(-300)), ('candidate.at', ago(120)), ('candidate.at', 'invalid'),
            ('candidate.independent', 'Client trace'), ('candidate.steps', ['user', 'result']),
            ('candidate.results', {}), ('candidate.results', {'tool round trip': 'skipped'}),
            ('candidate.results', {'other': 'pass'}), ('baseline.source', 'Client trace'),
            ('limits.samples', True), ('limits.margin', ''), ('limits', None),
        ]:
            with self.subTest(path=path):
                record = live()
                section, _, key = path.rpartition('.')
                obj = record[section] if section else record
                obj[key] = value
                self.check_cli(record)
        record = live()
        record['limits'] = dict(mode='observe-only', basis='Measure before enforcement', enforced=False)
        self.check_cli(record, ok=True)
        record['limits']['enforced'] = True
        self.check_cli(record)

    def test_observed_failure(self):
        record = live()
        record['candidate']['results']['tool round trip'] = 'fail'
        self.assertIn('FAIL', self.check_cli(record))

    def test_protected_workflow(self):
        workflow = (ROOT / '.github/workflows/ci.yml').read_text()
        job = workflow.split('\n  public-hygiene:\n')[1].split('\n  check:\n')[0]
        self.assertIn('ready_for_review', workflow)
        self.assertIn('python3 -I scripts/live_acceptance.py --event "$GITHUB_EVENT_PATH"', job)
        self.assertIn('--no-renames --name-only -z', job)
        self.assertIn('--changed-files "$RUNNER_TEMP/changed"', job)
        self.assertIn('python3 scripts/check_unified_release.py', job)
        self.assertNotIn('continue-on-error', job)
