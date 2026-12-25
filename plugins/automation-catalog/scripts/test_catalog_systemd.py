import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
import catalog_collect
import catalog_systemd as s
from catalog_collect import task_base

ID = 'a' * 32
TIMER = 'LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nTimersCalendar=OnCalendar=hourly\nNextElapseUSecRealtime=Fri 2026-11-06 17:00:00 UTC'
SERVICE = f'LoadState=loaded\nActiveState=inactive\nResult=success\nInvocationID={ID}\nExecMainCode=1\nExecMainStatus=0\nExecMainStartTimestamp=Fri 2026-11-06 16:00:00 UTC\nExecMainExitTimestamp=Fri 2026-11-06 16:00:01 UTC'
SELECTION = {'system:example.timer': {'name': 'Example cleanup', 'service': 'example.service'}}

class SystemdTests(unittest.TestCase):
    def test_latest_result_with_inaccessible_journal_is_honest(self):
        read = Mock(side_effect=[TIMER, SERVICE, RuntimeError('denied')])
        tasks, runs = s.collect('worker', SELECTION, read, task_base)
        self.assertEqual(tasks[0]['state'], 'active')
        self.assertEqual(runs[0]['status'], 'succeeded')
        self.assertIn('Journal unavailable', runs[0]['summary'])
        self.assertEqual(runs[0]['id'], 'systemd:' + ID)
        self.assertTrue(tasks[0]['nextRunAt'] > runs[0]['finishedAt'])
        self.assertFalse(any('sudo' in argv for argv in [call.args[0] for call in read.call_args_list]))

    def test_only_known_counters_are_exported(self):
        data = dict(eligible=['PRIVATE'], kept=[], removed=['PRIVATE'], errors=[], removed_allocated_bytes=4096)
        event = {'_SYSTEMD_INVOCATION_ID': ID, 'MESSAGE': json.dumps(data)}
        read = Mock(side_effect=[TIMER, SERVICE, json.dumps(event)])
        _, runs = s.collect('worker', SELECTION, read, task_base)
        self.assertIn('4096', runs[0]['summary'])
        self.assertNotIn('PRIVATE', str(runs))

    def test_never_infers_execution_from_enabled_timer(self):
        read = Mock(side_effect=[TIMER, 'LoadState=loaded\nResult=success\nExecMainStatus=0'])
        tasks, runs = s.collect('worker', SELECTION, read, task_base)
        self.assertEqual(runs, [])
        self.assertEqual(tasks[0]['history'], 'not-recorded')

    def test_failure_and_pause_are_distinct(self):
        read = Mock(side_effect=[TIMER.replace('enabled', 'disabled').replace('active', 'inactive'),
                                SERVICE.replace('Result=success', 'Result=exit-code').replace('ExecMainStatus=0','ExecMainStatus=2'), ''])
        tasks, runs = s.collect('worker', SELECTION, read, task_base)
        self.assertEqual(tasks[0]['state'], 'paused')
        self.assertEqual(runs[0]['status'], 'failed')
        self.assertEqual(runs[0]['exitCode'], 2)

    def test_rejects_wildcards_and_command_injection(self):
        for key in ('system:*.timer', 'system:foo.timer;id', 'example.timer'):
            read = Mock()
            with self.assertRaises(ValueError):
                s.collect('worker', {key: {'name': 'Bad'}}, read, task_base)
            read.assert_not_called()

    def test_new_invocation_does_not_reuse_previous_completion(self):
        live = SERVICE.replace('ActiveState=inactive', 'ActiveState=activating').replace('16:00:01 UTC', '15:00:01 UTC')
        _, runs = s.collect('worker', SELECTION, Mock(side_effect=[TIMER, live, '']), task_base)
        self.assertEqual(runs[0]['status'], 'running')
        self.assertIsNone(runs[0]['finishedAt'])

    def test_unknown_timestamp_is_unknown(self):
        self.assertIsNone(s.timestamp('n/a'))
        self.assertIsNone(s.timestamp('Fri 2026-11-06 16:00:00 Invalid/Zone'))

class StandaloneTests(unittest.TestCase):
    def test_long_running_service_has_no_invented_schedule(self):
        live=SERVICE.replace('ActiveState=inactive','ActiveState=active').replace('ExecMainExitTimestamp=Fri 2026-11-06 16:00:01 UTC','ExecMainExitTimestamp=')
        tasks,runs=s.collect('worker',{'user:example.service':{'name':'Example service'}},Mock(side_effect=[live,'']),task_base)
        self.assertEqual(tasks[0]['state'],'active')
        self.assertIsNone(tasks[0]['schedule'])
        self.assertIsNone(tasks[0]['nextRunAt'])
        self.assertEqual(runs[0]['status'],'running')
    def test_timer_companion_cannot_be_separate_card(self):
        with self.assertRaises(ValueError):
            s.collect('worker',{'system:example.timer':{'name':'Example'},'system:example.service':{'name':'Duplicate'}},Mock(),task_base)


class Host:
    """Answers systemctl and journalctl like a host with one timer."""
    def __init__(self, service=SERVICE):
        self.service, self.journal, self.reads = service, {}, []
        self.log(ID, 2)

    def log(self, invocation, removed):
        data = dict(eligible=[], kept=[], removed=['x'] * removed, errors=[])
        self.journal[invocation] = json.dumps({'_SYSTEMD_INVOCATION_ID': invocation, 'MESSAGE': json.dumps(data)})

    def __call__(self, argv, env=None):
        if argv[0] == 'systemctl':
            return TIMER if argv[2].endswith('.timer') else self.service
        if argv[0] != 'journalctl':
            return ''
        self.reads.append(argv)
        invocation = next(word.split('=')[1] for word in argv if word.startswith('_SYSTEMD_INVOCATION_ID='))
        if isinstance(self.journal[invocation], Exception):
            raise self.journal[invocation]
        return self.journal[invocation]


class JournalCacheTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'state' / 'systemd-journal.json'

    def collect(self, host, selection=SELECTION):
        with patch('time.time', return_value=1_800_000_000.0):
            return s.collect('worker', selection, host, task_base, self.path)

    def test_finished_run_is_read_once_with_an_identical_snapshot(self):
        host = Host()
        first = self.collect(host)
        self.assertEqual(len(host.reads), 1)
        self.assertEqual(self.collect(host), first)
        self.assertEqual(len(host.reads), 1)
        with patch('time.time', return_value=1_800_000_000.0):
            self.assertEqual(s.collect('worker', SELECTION, host, task_base), first)
        self.assertEqual(len(host.reads), 2)
        self.assertIn('"removed": 2', first[1][0]['summary'])
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(os.listdir(self.path.parent), [self.path.name])

    def test_run_without_counters_is_read_once(self):
        host = Host()
        host.journal[ID] = ''
        first = self.collect(host)
        self.assertEqual(self.collect(host), first)
        self.assertEqual(len(host.reads), 1)
        self.assertIn('unavailable or empty', first[1][0]['summary'])

    def test_new_invocation_is_read_and_replaces_the_old_one(self):
        host, new = Host(), 'b' * 32
        self.collect(host)
        host.service = SERVICE.replace(ID, new)
        host.log(new, 5)
        _, runs = self.collect(host)
        self.assertEqual(len(host.reads), 2)
        self.assertIn('"removed": 5', runs[0]['summary'])
        self.assertEqual([entry['invocation'] for entry in json.loads(self.path.read_text()).values()], [new])

    def test_running_and_just_finished_runs_are_read_again(self):
        now = time.strftime('%a %Y-%m-%d %H:%M:%S', time.gmtime(1_800_000_000 - 5))
        states = {
            'running': SERVICE.replace('ActiveState=inactive', 'ActiveState=activating').replace('16:00:01', '15:00:01'),
            'post-stop step': SERVICE.replace('ActiveState=inactive', 'ActiveState=deactivating'),
            'just finished': SERVICE.replace('ExecMainExitTimestamp=Fri 2026-11-06 16:00:01',
                                             'ExecMainExitTimestamp=' + now),
            'just stopped after long stop steps': SERVICE + f'\nInactiveEnterTimestamp={now} UTC',
        }
        for name, service in states.items():
            with self.subTest(name):
                host = Host(service)
                self.collect(host)
                host.log(ID, 7)
                self.assertIn('"removed": 7', self.collect(host)[1][0]['summary'])
                self.assertEqual(len(host.reads), 2)
                self.assertFalse(self.path.exists())

    def test_failed_read_is_not_kept(self):
        host = Host()
        good, host.journal[ID] = host.journal[ID], RuntimeError('denied')
        self.assertIn('Journal unavailable', self.collect(host)[1][0]['summary'])
        host.journal[ID] = good
        self.assertIn('"removed": 2', self.collect(host)[1][0]['summary'])
        self.assertEqual(len(host.reads), 2)

    def test_unusable_file_counts_as_empty_and_is_replaced(self):
        key, counters = next(iter(SELECTION)), dict(eligible=1, kept=1, removed=1, errors=1)
        self.path.parent.mkdir()
        other = self.path.with_name('other.json')
        expected = self.collect(Host())
        kept = self.path.read_text()
        for content in ('', '{', '[]', 'null', '[' * 100_000, '\udcff', kept + ' ' * s.CACHE_LIMIT,
                        json.dumps({key: ID}), json.dumps({key: dict(invocation=ID)}),
                        *(json.dumps({key: dict(invocation=ID, counters=dict(counters, **bad))})
                          for bad in (dict(kept='private text'), dict(kept=True), dict(kept=-1), dict(extra=1)))):
            with self.subTest(content[:60]):
                self.path.write_bytes(content.encode(errors='surrogateescape'))
                host = Host()
                self.assertEqual(self.collect(host), expected)
                self.assertEqual(len(host.reads), 1)
                self.assertEqual(self.path.read_text(), kept)
        other.write_text(json.dumps({key: dict(invocation=ID, counters=counters)}))
        self.path.unlink()
        self.path.symlink_to(other)
        self.assertEqual(self.collect(Host()), expected)
        self.assertFalse(self.path.is_symlink())
        with patch('os.geteuid', return_value=os.geteuid() + 1):
            self.assertEqual(s.load_cache(self.path), {})
        self.assertNotEqual(s.load_cache(self.path), {})

    def test_unwritable_state_does_not_fail_the_collection(self):
        self.path.mkdir(parents=True)
        self.assertIn('"removed": 2', self.collect(Host())[1][0]['summary'])

    def test_file_keeps_only_selected_units(self):
        self.collect(Host(), dict(SELECTION, **{'user:other.service': {'name': 'Other'}}))
        self.assertEqual(len(json.loads(self.path.read_text())), 2)
        self.collect(Host())
        self.assertEqual(list(json.loads(self.path.read_text())), list(SELECTION))

    def test_query_names_the_run_and_starts_with_its_setup_steps(self):
        host = Host(SERVICE + '\nInactiveExitTimestamp=Fri 2026-11-06 15:59:50 UTC')
        self.collect(host)
        self.assertIn('_SYSTEMD_INVOCATION_ID=' + ID, host.reads[0])
        self.assertIn(f'--since=@{s.timestamp("Fri 2026-11-06 15:59:50 UTC") // 1000}', host.reads[0])
        self.assertFalse(any('days ago' in word for word in host.reads[0]))

    def test_only_a_publishing_collector_keeps_state(self):
        selection = self.path.parent.with_name('selection.json')
        selection.write_text(json.dumps(SELECTION))
        for flags, reads in ([], 2), (['--publish'], 1):
            host = Host()
            argv = ['catalog_collect.py', 'systemd', '--source-id', 'x', '--name', 'X', '--host', 'worker',
                    '--selection', str(selection), '--state-dir', str(self.path.parent), *flags]
            with patch.object(catalog_collect, 'command', host), patch('sys.argv', argv), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual([catalog_collect.main(), catalog_collect.main()], [0, 0])
            self.assertEqual(len(host.reads), reads)
            self.assertEqual(self.path.exists(), bool(flags))


if __name__ == '__main__':
    unittest.main()
