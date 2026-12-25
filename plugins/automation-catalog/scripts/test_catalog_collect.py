import contextlib
import io
import unittest
import json
import os
import plistlib
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch
import catalog_collect as c

class CollectorTests(unittest.TestCase):
    def test_bb_agent_model_projection_excludes_prompt_and_marks_inheritance(self):
        for inherited in [False, True]:
            execution = dict(mode='agent', environment={'hostId': 'host-example'}, providerId='example', model='example-model', reasoningLevel='high', serviceTier='fast', prompt='PRIVATE')
            if inherited: execution['targetThreadId'] = 'thread-example'
            overview = dict(automations=[dict(project=dict(id='project-example', name='Example'), automation=dict(id='job', name='Job', enabled=True, execution=execution))])
            with patch.object(c, 'command', side_effect=[json.dumps(overview), json.dumps([{'id': 'host-example', 'name': 'Example Mac'}]), *([json.dumps({'environment': {'hostId': 'host-example'}})] if inherited else []), json.dumps(dict(runs=[]))]):
                tasks, _ = c.bb_collect('http://source:1234', 'worker')
            self.assertEqual(tasks[0]['agent'], dict(targetThreadId='thread-example' if inherited else None, provider='example', model='example-model', reasoning='high', serviceTier='fast', modelSource='existing-thread' if inherited else 'automation'))
            self.assertEqual(tasks[0]['projectName'], 'Example')
            self.assertEqual(tasks[0]['host'], 'Example Mac')
            self.assertNotIn('PRIVATE', str(tasks))

    def test_bb_missing_thread_does_not_abort_inventory(self):
        overview = {'automations': [{'project': {'id': 'example', 'name': 'Example'}, 'automation': {'id': 'job', 'name': 'Job', 'enabled': True, 'execution': {'mode': 'agent', 'targetThreadId': 'gone', 'environment': {'hostId': 'stale'}}}}]}
        with patch.object(c, 'command', side_effect=[json.dumps(overview), '[]', RuntimeError('Unavailable'), '{"runs":[]}']) as read:
            tasks, _ = c.bb_collect('http://source:1234', 'worker')
        self.assertEqual(tasks[0]['host'], 'Хост не определён')
        self.assertIn('--all', read.call_args_list[1].args[0])

    def test_bb_host_inventory_failure_preserves_tasks(self):
        overview = {'automations': [{'project': {'id': 'example', 'name': 'Example'}, 'automation': {'id': 'job', 'name': 'Job', 'enabled': True, 'execution': {'mode': 'agent', 'environment': {'hostId': 'example'}}}}]}
        for failure in [RuntimeError('Unavailable'), '{"ok": false}']:
            with patch.object(c, 'command', side_effect=[json.dumps(overview), failure, '{"runs":[]}']):
                tasks, _ = c.bb_collect('http://source:1234', 'worker')
            self.assertEqual(tasks[0]['host'], 'Хост не определён')

    def test_bb_history_is_bounded_parallel_and_keeps_source_order(self):
        import threading
        barrier = threading.Barrier(4, timeout=2)
        active = peak = 0
        lock = threading.Lock()
        entries = [dict(project=dict(id='p', name='Example'), automation=dict(id=str(i), name=str(i), execution=dict(mode='script'))) for i in range(8)]
        def command(args, env=None):
            nonlocal active, peak
            if args[1] == 'plugin': return json.dumps(dict(automations=entries))
            if args[1] == 'host': return '[]'
            self.assertEqual(args[1:3], ['automation', 'runs'])
            with lock:
                active += 1
                peak = max(peak, active)
            try:
                barrier.wait()
                return json.dumps(dict(runs=[dict(id='run-' + args[3], status='succeeded')]))
            finally:
                with lock: active -= 1
        with patch.object(c, 'command', side_effect=command):
            tasks, runs = c.bb_collect('https://example.invalid', 'worker')
        self.assertEqual([t['id'] for t in tasks], [str(i) for i in range(8)])
        self.assertEqual([r['taskId'] for r in runs], [str(i) for i in range(8)])
        self.assertEqual(peak, 4)

    def test_bb_history_failure_still_fails_collection(self):
        entry = dict(project=dict(id='p', name='Example'), automation=dict(id='a', name='A', execution=dict(mode='script')))
        with patch.object(c, 'command', side_effect=[json.dumps(dict(automations=[entry])), '[]', RuntimeError('Unavailable')]):
            with self.assertRaises(RuntimeError):
                c.bb_collect('https://example.invalid', 'worker')

    def test_bb_single_history_failure_keeps_inventory_and_marks_task(self):
        entries = [
            dict(project=dict(id='p', name='Example'), automation=dict(id='ok-1', name='First', enabled=True, execution=dict(mode='script'))),
            dict(project=dict(id='p', name='Example'), automation=dict(id='bad-2', name='Second', enabled=True, execution=dict(mode='script'))),
            dict(project=dict(id='p', name='Example'), automation=dict(id='ok-3', name='Third', enabled=False, execution=dict(mode='script'))),
        ]
        def command(args, env=None):
            if args[1] == 'plugin':
                return json.dumps(dict(automations=entries))
            if args[1] == 'host':
                return '[]'
            if args[3] == 'bad-2':
                raise RuntimeError('Timeout reading runs')
            return json.dumps(dict(runs=[dict(id='run-' + args[3], status='succeeded')]))
        with patch.object(c, 'command', side_effect=command):
            tasks, runs = c.bb_collect('https://example.invalid', 'worker')
        self.assertEqual([t['id'] for t in tasks], ['ok-1', 'bad-2', 'ok-3'])
        by_id = {t['id']: t for t in tasks}
        self.assertEqual(by_id['ok-1']['history'], 'available')
        self.assertEqual(by_id['bad-2']['history'], 'not-connected')
        self.assertIn('Run history temporarily unavailable', by_id['bad-2']['description'])
        self.assertEqual(by_id['ok-3']['history'], 'available')
        self.assertEqual([r['taskId'] for r in runs], ['ok-1', 'ok-3'])

    def test_bb_all_history_failures_still_fail_collection(self):
        entries = [
            dict(project=dict(id='p', name='Example'), automation=dict(id='a', name='A', execution=dict(mode='script'))),
            dict(project=dict(id='p', name='Example'), automation=dict(id='b', name='B', execution=dict(mode='script'))),
        ]
        def command(args, env=None):
            if args[1] == 'plugin':
                return json.dumps(dict(automations=entries))
            if args[1] == 'host':
                return '[]'
            raise RuntimeError('API down')
        with patch.object(c, 'command', side_effect=command):
            with self.assertRaises(RuntimeError):
                c.bb_collect('https://example.invalid', 'worker')

    def test_bb_run_budget_caps_snapshot_and_preserves_latest_run_per_task(self):
        entries = [
            dict(project=dict(id='p', name='Example'), automation=dict(id=f't{i}', name=f'T{i}', execution=dict(mode='script')))
            for i in range(60)
        ]
        def command(args, env=None):
            if args[1] == 'plugin':
                return json.dumps(dict(automations=entries))
            if args[1] == 'host':
                return '[]'
            tid = args[3]
            return json.dumps(dict(runs=[
                dict(id=f'{tid}-r{j}', status='succeeded', startedAt=1000 - j, finishedAt=1000 - j)
                for j in range(100)
            ]))
        with patch.object(c, 'command', side_effect=command):
            tasks, runs = c.bb_collect('https://example.invalid', 'worker')
        self.assertEqual(len(tasks), 60)
        self.assertEqual(len(runs), c.MAX_SNAPSHOT_RUNS)
        by_task = {}
        for r in runs:
            by_task.setdefault(r['taskId'], []).append(r['id'])
        self.assertEqual(len(by_task), 60)
        for i in range(60):
            tid = f't{i}'
            self.assertEqual(by_task[tid][0], f'{tid}-r0')
            self.assertGreaterEqual(len(by_task[tid]), 83)

    def test_budget_runs_fair_round_robin_and_preserves_short_tasks(self):
        long_runs = [dict(taskId='long', id=f'l{i}') for i in range(10)]
        short_runs = [dict(taskId='short', id=f's{i}') for i in range(2)]
        selected = c.budget_runs([long_runs, short_runs], limit=5)
        self.assertEqual([r['id'] for r in selected], ['l0', 'l1', 'l2', 's0', 's1'])
        under = c.budget_runs([long_runs[:2], short_runs], limit=10)
        self.assertEqual([r['id'] for r in under], ['l0', 'l1', 's0', 's1'])

    def test_launchd_disabled_overrides_do_not_become_unknown_or_active(self):
        cases = [
            ('disabled', False, False, 'paused'),
            ('true', False, False, 'paused'),
            ('false', True, True, 'active'),
            ('disabled', False, True, 'paused'),
            ('enabled', True, True, 'active'),
            ('enabled', False, False, 'unknown'),
            ('absent', True, False, 'paused'),
            ('unavailable', True, False, 'unknown'),
        ]
        for override, plist_disabled, loaded, expected in cases:
            with self.subTest(override=override, loaded=loaded), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / 'org.example.report.plist'
                path.write_bytes(plistlib.dumps(dict(Label='org.example.report', StartInterval=300, Disabled=plist_disabled, ProgramArguments=['/bin/true'])))
                def command(args):
                    if args[1] == 'print-disabled':
                        if override == 'unavailable': raise RuntimeError('Not permitted')
                        return 'disabled services = {\n' + ('' if override == 'absent' else f'"org.example.report" => {override}\n') + '}'
                    if not loaded: raise RuntimeError('Not loaded')
                    return 'state = waiting\nlast exit code = 0'
                with patch.object(c.Path, 'glob', return_value=[path]), patch.object(c, 'command', side_effect=command), patch.object(c.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '', '')):
                    tasks = c.local_tasks('mac', selection={f'gui/{os.getuid()}:org.example.report': 'Report'})
                self.assertEqual(tasks[0]['state'], expected)

    def test_bb_import_reads_source_without_copying_execution_payloads(self):
        overview = {'automations': [{'project': {'id': 'proj_personal', 'name': 'Personal'}, 'automation': {
            'id': 'a1', 'name': 'Watch', 'enabled': True,
            'trigger': {'triggerType': 'schedule', 'cron': '0 * * * *', 'timezone': 'UTC'},
            'execution': {'mode': 'script', 'interpreter': 'python3', 'script': 'PRIVATE'},
        }}]}
        history = {'runs': [{'id': 'r1', 'status': 'skipped', 'skipReason': 'empty output', 'startedAt': 100, 'finishedAt': 200, 'exitCode': 0, 'output': 'PRIVATE'}]}
        with patch.object(c, 'command', side_effect=[json.dumps(overview), json.dumps([]), json.dumps(history)]) as read:
            tasks, runs = c.bb_collect('http://source:1234', 'Mac')
        self.assertEqual(tasks[0]['scheduler'], 'bb')
        self.assertEqual(tasks[0]['scope'], 'personal')
        self.assertEqual(runs[0]['status'], 'skipped')
        self.assertEqual(runs[0]['finishedAt'], 200)
        self.assertTrue(runs[0]['hasOutput'])
        self.assertNotIn('PRIVATE', str((tasks, runs)))
        self.assertTrue(all(call.kwargs['env']['BB_SERVER_URL'] == 'http://source:1234' for call in read.call_args_list))

    def test_local_registry_excludes_unselected_oxi_services_and_cron(self):
        with tempfile.TemporaryDirectory() as directory:
            paths = []
            for label in ['org.example.weekly-report', 'org.example.mem-guard', 'com.vendor.updater']:
                path = Path(directory) / (label + '.plist')
                path.write_bytes(plistlib.dumps(dict(Label=label, StartInterval=300, ProgramArguments=['/bin/true'])))
                paths.append(path)
            selection = {f'gui/{os.getuid()}:org.example.weekly-report': 'Weekly report'}
            cron = subprocess.CompletedProcess([], 0, '0 3 * * 0 docker prune\n', '')
            with patch.object(c.Path, 'glob', return_value=paths), patch.object(c, 'command', return_value='state = waiting'), patch.object(c.subprocess, 'run', return_value=cron):
                tasks = c.local_tasks('mac', selection=selection)
                self.assertEqual([task['name'] for task in tasks], ['Weekly report'])
                self.assertEqual(c.local_tasks('mac'), [])

    def test_cron_identity_survives_comment_and_order_changes(self):
        line = '0 3 * * 0 docker prune --secret NEVER_EXPORT'
        one = c.cron_tasks(line, 'mac', 'operator')[0]
        two = c.cron_tasks('# comment\n\n' + line, 'mac', 'operator')[0]
        self.assertEqual(one['id'], two['id'])
        self.assertNotIn('NEVER_EXPORT', str(one))
        self.assertEqual(one['history'], 'not-recorded')

    def test_cron_inline_environment_is_not_exported(self):
        row = c.cron_tasks('0 1 * * * API_TOKEN=NEVER_EXPORT /bin/job --password hidden', 'mac', 'operator')[0]
        self.assertEqual(row['executor'], 'job')
        self.assertNotIn('NEVER_EXPORT', str(row))
        self.assertNotIn('hidden', str(row))

    def test_cron_alias_and_environment_lines(self):
        rows = c.cron_tasks('MAILTO=user\n@reboot /usr/bin/job\n', 'mac', 'operator')
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['schedule'], '@reboot (host timezone)')

    def test_registry_scope_is_independent_of_host_and_excludes_restricted(self):
        tasks = c.registry_tasks({'automations': [
            {'id': 'one', 'title': 'One', 'scope': 'personal', 'visibility': 'team-metadata', 'runtime': {'host_id': 'team-server', 'scheduler': 'systemd'}, 'state': 'active'},
            {'id': 'private', 'scope': 'team', 'visibility': 'team-private', 'runtime': {'host_id': 'same'}},
        ]}, 'Example Team')
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]['scope'], 'personal')
        self.assertEqual(tasks[0]['state'], 'unknown')

    def test_private_registry_projection_requires_explicit_selection(self):
        registry = {'automations': [{'id': 'private', 'title': 'Private', 'scope': 'personal', 'visibility': 'private', 'runtime': {'host_id': 'mine'}}]}
        self.assertEqual(c.registry_tasks(registry, None), [])
        self.assertEqual(len(c.registry_tasks(registry, None, include_private=True)), 1)

    def test_run_mapping_does_not_invent_start_or_copy_results(self):
        run = c.aim_run({'id': 'r1', 'task_id': 't1', 'state': 'queued', 'created_at': '2026-09-21T00:00:00Z', 'result': 'PRIVATE'}, 'server', False)
        self.assertIsNone(run['startedAt'])
        self.assertIsNone(run['summary'])

class SafeCommandErrorTests(unittest.TestCase):
    PRIVATE = ['auto_private', '--project', 'proj_private']

    def failure(self, argv, **result):
        with patch.object(c.subprocess, 'run', **result):
            with self.assertRaises((RuntimeError, subprocess.TimeoutExpired)) as caught:
                c.command(argv)
        return caught.exception

    def test_error_names_the_subcommand_and_failure_class_only(self):
        done = lambda code, out='': dict(return_value=subprocess.CompletedProcess([], code, out, 'PRIVATE STDERR'))
        for argv, result, expected in (
                (['bb', 'automation', 'runs', *self.PRIVATE], done(3, 'PRIVATE'), 'bb automation runs: exit 3'),
                (['bb', 'automation', 'runs', *self.PRIVATE], done(-9), 'bb automation runs: signal 9'),
                (['bb', 'automation', 'runs', *self.PRIVATE], done(0, 'x' * 8_000_001), 'bb automation runs: response too large'),
                (['/opt/tools/bb', 'automation', 'runs', *self.PRIVATE],
                 dict(side_effect=subprocess.TimeoutExpired(['bb', *self.PRIVATE], 30, output='PRIVATE')), 'bb automation runs: timeout'),
                (['systemctl', '--user', 'show', 'private.timer'], done(1), 'systemctl show: exit 1'),
                (['bb', 'private-words'], done(1), 'bb: exit 1'),
                (['/opt/private-tool', 'x'], done(1), 'external command: exit 1')):
            with self.subTest(expected=expected):
                self.assertEqual(str(self.failure(argv, **result)), 'Source command failed: ' + expected)

    def test_timeout_keeps_its_type_for_existing_handlers(self):
        error = self.failure(['bb', 'thread', 'show', 'thr_private'], side_effect=subprocess.TimeoutExpired('bb', 30))
        self.assertIsInstance(error, subprocess.TimeoutExpired)

    def test_total_history_failure_names_the_command(self):
        entries = [dict(project=dict(id='p', name='N'), automation=dict(id='a', name='A', execution=dict(mode='script')))]
        def command(args, env=None):
            if args[1] == 'plugin':
                return json.dumps(dict(automations=entries))
            if args[1] == 'host':
                return '[]'
            raise c.SourceCommandError('bb automation runs', 'exit 1')
        with patch.object(c, 'command', side_effect=command):
            with self.assertRaisesRegex(RuntimeError, 'bb automation runs: exit 1'):
                c.bb_collect('https://example.invalid', 'worker')

    def test_published_source_error_carries_the_name(self):
        out = io.StringIO()
        with patch.object(c, 'aim_collect', side_effect=c.SourceCommandError('aim-auto tasks', 'timeout')), \
                patch.object(c.sys, 'argv', ['collect', 'aim', '--source-id', 's', '--name', 'n', '--host', 'h']), \
                contextlib.redirect_stdout(out):
            self.assertEqual(c.main(), 1)
        self.assertEqual(json.loads(out.getvalue())['error'], 'Source unavailable (aim-auto tasks: timeout)')


if __name__ == '__main__':
    unittest.main()
