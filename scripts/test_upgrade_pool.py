import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest
import sys
import urllib.error
from unittest.mock import patch

UPDATER_DIR = Path(__file__).resolve().parents[1] / 'plugins/account-pool-balanced/scripts'
sys.path.insert(0, str(UPDATER_DIR))
import upgrade_pool as u


class UpgradeTests(unittest.TestCase):
    def test_transition_to_managed_cli_is_detected_without_open_fallback(self):
        with tempfile.TemporaryDirectory() as temp:
            key = Path(temp) / 'operator.env'
            with patch.object(u, 'MANAGEMENT_KEY_FILE', key), patch.object(u, 'run', return_value='{"legacy":true}') as old, patch.object(u, 'managed_pool', return_value={'managed': True}) as managed:
                self.assertEqual(u.bb('pool', 'status'), {'legacy': True})
                managed.assert_not_called()
                key.write_text('synthetic fixture')
                self.assertEqual(u.bb('pool', 'status'), {'managed': True})
                self.assertEqual(old.call_count, 1)
                managed.assert_called_once_with(('status',), key)

    def test_managed_commands_keep_credentials_in_stdin_and_revoke_afterwards(self):
        with tempfile.TemporaryDirectory() as temp:
            key = Path(temp) / 'operator.env'
            key.write_text('POOL_MANAGEMENT_KEY=' + 'K' * 43 + '\n')
            key.chmod(0o600)
            token = 'G' * 43
            with patch.object(u, 'management_rpc', side_effect=[{'token': token}, None]) as rpc, patch.object(u.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '{"inFlight":0}', '')) as process:
                self.assertEqual(u.managed_pool(('status',), key), {'inFlight': 0})
                command = process.call_args.args[0]
                self.assertNotIn(token, ' '.join(command))
                self.assertNotIn('K' * 43, ' '.join(command))
                self.assertEqual(json.loads(process.call_args.kwargs['input']), {'token': token, 'argv': ['status', '--json']})
                self.assertEqual(rpc.call_args_list[-1].args, ('management.lock', {'token': token}))

    def test_managed_command_failure_does_not_retry_or_revert_to_open_cli(self):
        with tempfile.TemporaryDirectory() as temp:
            key = Path(temp) / 'operator.env'
            key.write_text('POOL_MANAGEMENT_KEY=' + 'K' * 43 + '\n')
            key.chmod(0o600)
            with patch.object(u, 'management_rpc', side_effect=[{'token': 'G' * 43}, None]) as rpc, patch.object(u.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, '', 'sensitive-error')) as process:
                with self.assertRaises(u.UpgradeError) as error:
                    u.managed_pool(('maintenance', 'acquire'), key)
                self.assertNotIn('sensitive-error', str(error.exception))
                self.assertEqual(process.call_count, 1)
                self.assertEqual(rpc.call_args_list[-1].args[0], 'management.lock')

    def test_management_key_requires_private_permissions_and_refuses_symlinks(self):
        with tempfile.TemporaryDirectory() as temp:
            key = Path(temp) / 'operator.env'
            key.write_text('POOL_MANAGEMENT_KEY=' + 'K' * 43 + '\n')
            key.chmod(0o644)
            with patch.object(u, 'management_rpc') as rpc:
                with self.assertRaises(u.UpgradeError):
                    u.managed_pool(('status',), key)
                link = Path(temp) / 'link.env'
                link.symlink_to(key)
                with self.assertRaises(OSError):
                    u.managed_pool(('status',), link)
                rpc.assert_not_called()

    def test_management_rpc_refuses_remote_urls_before_sending_credentials(self):
        with patch.dict(os.environ, {'BB_SERVER_URL': 'https://remote.example'}), patch.object(u.urllib.request, 'build_opener') as opener:
            with self.assertRaises(u.UpgradeError):
                u.management_rpc('management.unlock', {'key': 'synthetic'})
            opener.assert_not_called()

    def test_wait_only_never_offers_forced_interruption(self):
        with patch.object(u, 'bb', return_value={'inFlight': 1}), patch.object(u, 'report_pool'), patch.object(u, 'confirm_interrupt') as confirm, patch.object(u.time, 'sleep'), patch.object(u.time, 'monotonic', side_effect=[0, 0, 301, 901]):
            with self.assertRaises(u.UpgradeError):
                u.wait_idle(lambda _: None, offer_interrupt=False)
            confirm.assert_not_called()

    def test_wait_only_main_never_mutates_plugins(self):
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp) / 'plugins' / u.PLUGIN
            data.mkdir(parents=True)
            (data / 'data.db').touch()
            with patch.object(u.sys, 'argv', ['upgrade', '--wait-idle']), patch.object(u, 'bb', return_value={'dataDir': temp}), patch.dict(os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}), patch.object(u, 'wait_idle') as idle, patch.object(u, 'perform') as perform, contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(u.main(), 0)
                idle.assert_called_once()
                self.assertFalse(idle.call_args.kwargs['offer_interrupt'])
                perform.assert_not_called()

    def test_inventory_detects_project_routing_changes(self):
        pool = {'accounts': [{'id': 'account-test', 'projects': {'onlySelected': True, 'rules': [{'projectId': 'project-a', 'role': 'primary'}]}}],
                'routing': {}, 'enabledAccountCount': 1}
        before = u.inventory(pool)
        pool['accounts'][0]['projects'] = {'onlySelected': True, 'rules': [{'projectId': 'project-b', 'role': 'reserve'}]}
        self.assertNotEqual(before, u.inventory(pool))

    def test_inventory_detects_a_changed_temporary_drain_admission(self):
        pool = {'accounts': [{'id': 'account-test', 'drainOnce': True, 'drainGeneration': 'synthetic', 'drainAllProjects': True}],
                'routing': {}, 'enabledAccountCount': 1}
        before = u.inventory(pool)
        del pool['accounts'][0]['drainAllProjects']
        self.assertNotEqual(before, u.inventory(pool))

    def test_bash_entrypoint_empty_and_explicit_arguments(self):
        script = Path(__file__).with_name('upgrade-pool.sh')
        for flags in (['--help'], ['--version', 'bad'], ['--unknown']):
            result = subprocess.run(['/bin/bash', str(script), *flags], capture_output=True, text=True)
            self.assertNotIn('unbound variable', result.stderr)
            self.assertEqual(result.returncode, 0 if flags == ['--help'] else (1 if flags[0] == '--version' else 2))

    def test_empty_arguments_are_forwarded_without_empty_array_expansion(self):
        with tempfile.TemporaryDirectory() as temp:
            stub = Path(temp) / 'python3'
            stub.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
            stub.chmod(0o700)
            env = {**os.environ, 'PATH': temp + os.pathsep + os.environ['PATH']}
            script = Path(__file__).with_name('upgrade-pool.sh').resolve()
            result = subprocess.run(['/bin/bash', str(script)], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout.splitlines(), [str(UPDATER_DIR / 'upgrade_pool.py')])

    def test_candidate_preflight_runs_from_checkout_and_packaged_entrypoints(self):
        entrypoints = (Path(__file__).with_name('upgrade-pool.sh').resolve(), UPDATER_DIR / 'upgrade-pool.sh')
        for script in entrypoints:
            with self.subTest(script=script), tempfile.TemporaryDirectory() as temp:
                manifest = Path(temp) / 'candidate.json'
                receipt = Path(temp) / 'receipt.json'
                # The wrong digest safely exercises preflight without running build or network commands.
                manifest.write_text(json.dumps({
                    'artifacts': {'plugins/account-pool-balanced/src/maintenance.ts': '0' * 64},
                    'tests': ['src/maintenance.test.ts'],
                }))
                result = subprocess.run(['/bin/bash', str(script), '--candidate-preflight', str(manifest),
                                         '--receipt-output', str(receipt)], cwd=temp, capture_output=True,
                                        text=True, timeout=10)
                self.assertEqual(result.returncode, 2, result.stderr)
                report = json.loads(receipt.read_text())
                self.assertEqual(json.loads(result.stdout), report)
                self.assertEqual(report['stages'][0]['status'], 'blocked')
                self.assertFalse(report['candidateChecksPassed'])

    def test_sandbox_runs_whole_workflow(self):
        from upgrade_pool_sandbox import sandbox
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(sandbox(u), 0)
        self.assertIn('SANDBOX PASS', output.getvalue())

    def test_sandbox_blocks_direct_subprocess_escape(self):
        from upgrade_pool_sandbox import sandbox
        def unsafe(*args):
            return u.subprocess.run(['bb', 'plugin', 'update', u.PLUGIN, '--yes'])
        with patch.object(u, 'perform', side_effect=unsafe), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(sandbox(u), 1)
        self.assertIn('forbids real subprocesses', output.getvalue())

    def test_no_terminal_never_approves_interruption(self):
        with patch('builtins.open', side_effect=OSError('no tty')):
            self.assertFalse(u.confirm_interrupt())

    def test_lock_refuses_second_upgrader(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / 'plugins' / u.PLUGIN
            data.mkdir(parents=True)
            (data/'data.db').touch()
            (root/'backups').mkdir()
            with (root/'backups'/(u.PLUGIN+'-upgrade.lock')).open('a') as lock:
                u.fcntl.flock(lock, u.fcntl.LOCK_EX | u.fcntl.LOCK_NB)
                with patch.object(u.sys,'argv',['upgrade']), patch.object(u,'bb',return_value={'dataDir':temp}), patch.dict(os.environ,{'BB_SERVER_URL':'http://127.0.0.1'}), patch.object(u,'perform') as perform, contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(u.main(),1)
                    perform.assert_not_called()

    def test_semver_and_annotated_tags(self):
        rows = '\n'.join(f'{sha * 40} refs/tags/{u.PREFIX}v{tag}' for sha, tag in [('a','0.4.9'),('b','0.4.10'),('c','0.4.10^{}'),('d','0.5.0')])
        self.assertEqual(u.parse_tags(rows, '^0.4.1'), ('0.4.10', 'c' * 40))
        self.assertFalse(u.compatible('0.0.2', '^0.0.1'))
        self.assertTrue(u.compatible('1.9.0', '^1.2.3'))
        self.assertFalse(u.compatible('1.3.0', '~1.2.3'))
        with self.assertRaises(u.UpgradeError):
            u.parse_tags(rows, 'latest')

    def test_release_must_be_immutable_and_expected_version_must_match(self):
        rows = 'a' * 40 + ' refs/tags/' + u.PREFIX + 'v0.4.7'
        release = {'tag_name':u.PREFIX+'v0.4.7', 'immutable':True, 'draft':False, 'prerelease':False}
        with patch.object(u, 'run', return_value=rows), patch.object(u.urllib.request, 'urlopen') as urlopen:
            urlopen.return_value.__enter__.return_value = io.StringIO(json.dumps(release))
            self.assertEqual(u.release_target({'range':'^0.4.1'}, '0.4.7'), ('0.4.7','a'*40))
            with self.assertRaises(u.UpgradeError):
                u.release_target({'range':'^0.4.1'}, '0.4.6')
            release['immutable'] = False
            urlopen.return_value.__enter__.return_value = io.StringIO(json.dumps(release))
            with self.assertRaises(u.UpgradeError):
                u.release_target({'range':'^0.4.1'})

    def test_source_rejects_similar_or_foreign_repository(self):
        source = {'range':'^0.4.1', 'tagPrefix':u.PREFIX, 'subdirectory':'plugins/'+u.PLUGIN,
                  'requested':'git:'+u.REPO+'@semver:'+u.PREFIX+':^0.4.1'}
        with patch.object(u, 'bb', return_value=source):
            self.assertEqual(u.source_info(), source)
            source['requested'] += '-other'
            with self.assertRaises(u.UpgradeError):
                u.source_info()

    def test_idle_with_real_host_contract_without_mocking_reporter(self):
        pool = {'inFlight': 0, 'hosts': [{'hostId': 'host-test', 'hostName': 'Test machine', 'mintedAt': 1, 'lastUsedAt': 2}], 'accounts': []}
        def command(*args):
            if args == ('pool', 'status'): return pool
            if args == ('thread', 'list', '--include-hidden'): return []
            raise AssertionError(args)
        output = []
        with patch.object(u, 'bb', side_effect=command), patch.object(u.time, 'sleep'):
            self.assertFalse(u.wait_idle(output.append))
        self.assertIn('Pool idle: three checks passed.', output)

    def test_busy_report_uses_host_name_from_contract(self):
        output = []
        pool = {'inFlight': 1, 'hosts': [{'hostId':'host-test', 'hostName':'Test machine'}],
                'accounts':[{'id':'account-test','provider':'codex','inFlight':1,'lastUsedHostId':'host-test'}]}
        with patch.object(u, 'bb', return_value=[]): u.report_pool(pool, output.append)
        self.assertTrue(any('Test machine' in line for line in output))

    def test_check_reports_live_status_even_when_already_current(self):
        source = {'history':[{'version':'b'*40}]}
        args = argparse.Namespace(check=True, version=None, interrupt_now=False)
        def command(*args):
            if args == ('pool','status'):
                return {'inFlight':0, 'hosts':[{'hostId':'host-test','hostName':'Test machine'}], 'accounts':[]}
            if args == ('thread','list','--include-hidden'): return []
            raise AssertionError(args)
        output = []
        with patch.object(u,'installed',return_value={'version':'1.0.1'}), patch.object(u,'source_info',return_value=source), patch.object(u,'release_target',return_value=('1.0.1','b'*40)), patch.object(u,'bb',side_effect=command) as api, patch.object(u,'wait_idle') as idle, patch.object(u,'backup_state') as backup, patch.object(u,'run') as update:
            self.assertEqual(u.perform(args, Path('/unused'), Path('/unused'), output.append), 'ALREADY_CURRENT')
            api.assert_any_call('pool','status')
            idle.assert_not_called(); backup.assert_not_called(); update.assert_not_called()
        self.assertIn('In-flight requests: 0', output)

    def test_idle_requires_three_consecutive_zero_counts(self):
        with patch.object(u, 'bb', side_effect=[{'inFlight': n} for n in [0,1,0,0,0]]), patch.object(u, 'report_pool'), patch.object(u.time,'sleep'), patch.object(u,'confirm_interrupt') as confirm:
            self.assertFalse(u.wait_idle(lambda _: None))
            confirm.assert_not_called()

    def test_second_idle_phase_uses_remaining_shared_drain_budget(self):
        clock = [98.0]

        def sleep(seconds):
            clock[0] += seconds

        with patch.object(u.time, 'monotonic', side_effect=lambda: clock[0]), \
             patch.object(u.time, 'sleep', side_effect=sleep), \
             patch.object(u, 'pool_status', return_value={'inFlight': 0}) as reads, \
             patch.object(u, 'report_pool'):
            with self.assertRaisesRegex(u.UpgradeError, 'Idle wait expired'):
                u.wait_idle(lambda _: None, deadline_seconds=90, deadline=100.0)
        self.assertEqual(clock[0], 100.0)
        reads.assert_called_once()

    def test_interruption_requires_explicit_answer_and_timeout_cancels(self):
        with patch.object(u, 'bb', return_value={'inFlight':1}), patch.object(u,'report_pool'), patch.object(u,'confirm_interrupt',return_value=True):
            self.assertTrue(u.wait_idle(lambda _: None, prompt_now=True))
        with patch.object(u, 'bb', return_value={'inFlight':1}), patch.object(u,'report_pool'), patch.object(u,'confirm_interrupt',return_value=False) as confirm, patch.object(u.time,'sleep'), patch.object(u.time,'monotonic', side_effect=[0,0,301,901]):
            with self.assertRaises(u.UpgradeError):
                u.wait_idle(lambda _: None)
            confirm.assert_called_once()

    def test_online_backup_includes_uncheckpointed_wal_and_private_files(self):
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp)/'plugin'; data.mkdir()
            database = sqlite3.connect(data/'data.db')
            self.addCleanup(database.close)
            database.execute('PRAGMA journal_mode=WAL')
            database.execute('CREATE TABLE sample (value INTEGER)')
            database.execute('INSERT INTO sample VALUES (42)'); database.commit()
            (data/'secrets').mkdir(); (data/'secrets'/'synthetic.txt').write_text('test fixture')
            target = Path(temp)/'backup'
            u.backup_state(data,target,{'accounts':[], 'routing':{},'enabledAccountCount':0},{},{},{})
            with contextlib.closing(sqlite3.connect(target/'data.db')) as copied:
                self.assertEqual(copied.execute('SELECT value FROM sample').fetchone()[0],42)
            self.assertEqual((target/'secrets'/'synthetic.txt').stat().st_mode & 0o777,0o600)

    def workflow(self, *, check=False, changed=False, fail=False, wrong_sha=False, wrong_accounts=False, wrong_drain=False, weekly_budget_after=(), routing_after=None, routing_before=None, routing_failure=False, drain=False, native_after_backup=None):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        data = Path(temp.name); db=sqlite3.connect(data/'data.db'); db.close()
        state = {'accepting':True,'inFlight':0,'accounts':[{'id':'synthetic','enabled':True,'policy':{'enabled':False}, 'drainOnce':True, 'drainGeneration':'synthetic-generation', 'weeklyBudget': {'enabled': True, 'floorPercent': 10}}], 'routing':{'codex':True},'enabledAccountCount':1}
        if routing_before is not None:
            state['routing'] = routing_before
        source = {'history':[{'version':'b'*40}], 'range':'^0.4.1'}
        updated_source = {**source,'history':[{'version':('c' if wrong_sha else 'a')*40}]}
        infos = [{'version':'0.4.6'}, {'version':'0.4.7'}]
        sources = [source, source, updated_source]
        targets = [('0.4.7','a'*40), ('0.4.8','c'*40) if changed else ('0.4.7','a'*40)]
        status_reads = 0
        owner = 'example-owner'
        phase = 'draining'

        def command(*args):
            nonlocal status_reads, phase
            if drain:
                expires = time.time() * 1000 + 1_800_000
                if args == ('pool', 'maintenance', 'seal-upgrade', '--owner', owner):
                    phase = 'sealed'
                if args[:2] == ('pool', 'maintenance'):
                    return {'schemaVersion': 1, 'scope': 'all-model-clients', 'transportInFlight': 0,
                            'lease': {'owner': owner, 'expiresAt': expires, 'upgrade': phase}}
                if args == ('pool-maintenance', 'status'):
                    return {'schemaVersion': 1, 'scope': 'all-hosts-all-projects',
                            'lease': {'owner': owner, 'expiresAt': expires}}
                if args == ('pool', 'native', 'status'):
                    native_state = native_after_backup if (data/'backup').exists() and native_after_backup else 'queued'
                    return {'leases': [{'state': native_state}]}
            if args[:2] == ('pool','status'):
                status_reads += 1
                if routing_after is not None and status_reads == 3:
                    return {**state, 'routing': routing_after}
                if weekly_budget_after != () and status_reads == 3:
                    account = dict(state['accounts'][0])
                    if weekly_budget_after is None:
                        del account['weeklyBudget']
                    else:
                        account['weeklyBudget'] = weekly_budget_after
                    return {**state, 'accounts': [account]}
                if wrong_drain and status_reads == 3:
                    return {**state, 'accounts': [{**state['accounts'][0], 'drainOnce': False, 'drainGeneration': None}]}
                return {**state, 'accounts': []} if wrong_accounts and status_reads == 3 else state
            if args[:2] == ('plugin','config'): return {'values':{'threshold':.98}}
            if args[:2] == ('thread','list'): return []
            raise AssertionError(args)
        args=argparse.Namespace(check=check, version=None, interrupt_now=False, drain_sessions=drain, maintenance_owner=owner)
        with patch.object(u,'installed',side_effect=infos), patch.object(u,'source_info',side_effect=sources), patch.object(u,'release_target',side_effect=targets), patch.object(u,'wait_idle',return_value=False) as idle, patch.object(u,'bb',side_effect=command), patch.object(u,'run',side_effect=u.UpgradeError('simulated update failure') if fail else None) as run:
            output = []
            if changed or fail or wrong_sha or wrong_accounts or wrong_drain or weekly_budget_after != () or routing_failure or native_after_backup:
                with self.assertRaises(u.UpgradeError): u.perform(args,data,data,output.append)
            else:
                self.assertEqual(u.perform(args,data,data,output.append),'PREFLIGHT_PASS' if check else 'PASS')
            if check:
                idle.assert_not_called(); run.assert_not_called(); self.assertFalse((data/'backup').exists())
            elif changed or native_after_backup:
                run.assert_not_called(); self.assertTrue((data/'backup'/'data.db').exists())
            else:
                run.assert_called_once_with('bb','plugin','update',u.PLUGIN,'--yes',timeout=600)
                self.assertTrue((data/'backup'/'RECOVERY.txt').exists())

            return output

    def test_drain_updates_with_a_sealed_hold_and_only_queued_leases(self):
        self.workflow(drain=True)

    def test_drain_refuses_an_unconfirmed_lease_after_backup(self):
        self.workflow(drain=True, native_after_backup='uncertain')

    def test_post_update_new_provider_key_is_reported(self):
        output = self.workflow(routing_after={'codex': True, 'grok': True})
        self.assertIn('Added routing keys: grok', output)

    def test_post_update_old_provider_modified_fails(self):
        self.workflow(routing_after={'codex': False, 'grok': True}, routing_failure=True)

    def test_post_update_old_provider_deleted_fails(self):
        self.workflow(routing_after={'grok': True}, routing_failure=True)

    def test_post_update_null_provider_deleted_fails(self):
        self.workflow(routing_before={'codex': None}, routing_after={}, routing_failure=True)

    def test_post_update_null_provider_modified_fails(self):
        self.workflow(routing_before={'codex': None}, routing_after={'codex': True}, routing_failure=True)

    def test_post_update_weekly_budget_loss_or_change_fails(self):
        for budget in (None, {'enabled': True, 'floorPercent': 20}):
            with self.subTest(budget=budget):
                self.workflow(weekly_budget_after=budget)

    def test_post_update_drain_state_loss_fails(self): self.workflow(wrong_drain=True)
    def test_post_update_sha_mismatch_fails(self): self.workflow(wrong_sha=True)
    def test_post_update_missing_account_fails(self): self.workflow(wrong_accounts=True)
    def test_check_never_updates(self): self.workflow(check=True)
    def test_successful_upgrade(self): self.workflow()
    def test_release_race_fails_before_update(self): self.workflow(changed=True)
    def test_update_failure_keeps_backup_without_destructive_rollback(self): self.workflow(fail=True)


class FastIdleTests(unittest.TestCase):
    def run_pass(self, *, reads=None, transport=0, leases=None, count=0, phase='draining',
                 cli_seconds=4, error=None, operator=True, batch=True,
                 model_owner='upgrade-owner', dispatch_owner='upgrade-owner', outer_ok=True):
        calls = []
        clock = [0]
        maintenance = {'schemaVersion': 1, 'scope': 'all-model-clients', 'transportInFlight': 0,
                       'lease': {'owner': model_owner, 'expiresAt': 1_000_000, 'upgrade': phase}}
        dispatch = {'schemaVersion': 1, 'scope': 'all-hosts-all-projects',
                    'lease': {**maintenance['lease'], 'owner': dispatch_owner}}
        responses = {'maintenance.status': [maintenance, {'transportInFlight': transport}],
                     'status.get': [{'inFlight': count}]}
        overrides = iter(reads or ())
        token = 'fixture-token'

        def request(req, *, timeout):
            method = req.full_url.rsplit('/', 1)[-1]
            data = json.loads(req.data)
            if method == 'management.unlock':
                calls.append('unlock')
                self.assertEqual(data['scope'], 'manage')
                self.assertEqual(data['ttlSeconds'], 60)
                result = {'token': token}
            elif method == 'management.lock':
                calls.append('lock')
                self.assertEqual(data, {'token': token})
                result = None
            else:
                self.assertEqual(method, 'management.call')
                read = data['method']
                calls.append(read)
                self.assertEqual(data, {'token': token, 'method': read, 'input': None})
                result = next(overrides, {'ok': True, 'result': responses[read].pop(0)})
                return io.StringIO(json.dumps({'ok': outer_ok, 'result': result}))
            return io.StringIO(json.dumps({'ok': True, 'result': result}))

        def command(argv, **kwargs):
            clock[0] += cli_seconds
            if argv == ('bb', 'pool-maintenance', 'status', '--json'):
                calls.append('dispatch CLI')
                result = dispatch
            else:
                self.assertEqual(argv, ('bb', 'pool', 'management', 'execute', '--request-stdin'))
                payload = json.loads(kwargs['input'])
                self.assertEqual(payload['token'], token)
                self.assertNotIn(token, ' '.join(argv))
                command = tuple(payload['argv'])
                if command == ('native', 'status', '--json'):
                    calls.append('native CLI')
                    result = {'leases': [] if leases is None else leases}
                else:
                    read = {('maintenance', 'status', '--json'): 'maintenance.status',
                            ('status', '--json'): 'status.get'}[command]
                    calls.append(read + ' CLI')
                    result = responses[read].pop(0)
            return subprocess.CompletedProcess(argv, 0, json.dumps(result), '')

        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            key = Path(temp) / 'operator.env'
            key.write_text('POOL_MANAGEMENT_KEY=' + 'K' * 43)
            key.chmod(0o600)
            grant = Path(temp) / 'grant.json'
            grant.write_text(json.dumps({'token': token}))
            grant.chmod(0o600)
            stack.enter_context(patch.object(u, 'MANAGEMENT_KEY_FILE', key if operator else None))
            stack.enter_context(patch.object(u, 'MANAGEMENT_GRANT_FILE', None if operator else grant))
            stack.enter_context(patch.dict(os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}))
            opener = stack.enter_context(patch.object(u.urllib.request, 'build_opener'))
            opener.return_value.open.side_effect = request
            stack.enter_context(patch.object(u.subprocess, 'run', side_effect=command))
            stack.enter_context(patch.object(u.time, 'monotonic', side_effect=lambda: clock[0]))
            stack.enter_context(patch.object(u.time, 'time', return_value=0))
            stack.enter_context(patch.object(u.time, 'sleep', side_effect=AssertionError('unexpected retry')))
            if batch:
                stack.enter_context(u.grant_batch())
            args = argparse.Namespace(pause_sessions=True, prepared=True, maintenance_owner='upgrade-owner')
            if error is None:
                self.assertIs(u.fast_idle(args), False)
            else:
                with self.assertRaisesRegex((u.UpgradeError, RuntimeError), error) as refusal:
                    u.fast_idle(args)
                self.assertNotIn(token, str(refusal.exception))
        return calls

    def test_operator_idle_fits_deadline_with_only_two_cli_reads(self):
        self.assertEqual(self.run_pass(), ['unlock', 'maintenance.status', 'dispatch CLI',
                                         'status.get', 'native CLI', 'maintenance.status', 'lock'])

    def test_invalid_or_revoked_management_responses_fail_without_fallback(self):
        for reply in (None, [], {'result': {}}, {'ok': 1, 'result': {}}, {'ok': True},
                      {'ok': True, 'result': []}, {'ok': False, 'code': 'pool-management-locked'},
                      {'ok': False, 'result': {}}, {'ok': True, 'result': {}, 'code': 'failure'}):
            with self.subTest(reply=reply):
                self.assertEqual(self.run_pass(reads=[reply], error='management'),
                                 ['unlock', 'maintenance.status', 'lock'])
        self.assertEqual(self.run_pass(outer_ok=False, error='management'),
                         ['unlock', 'maintenance.status', 'lock'])

    def test_fast_reads_preserve_drain_guards(self):
        cases = [
            ({'phase': 'sealed'}, 'not sealed', ['unlock', 'maintenance.status', 'lock']),
            ({'model_owner': 'different-owner'}, 'foreign', ['unlock', 'maintenance.status', 'lock']),
            ({'dispatch_owner': 'different-owner'}, 'foreign',
             ['unlock', 'maintenance.status', 'dispatch CLI', 'lock']),
            ({'count': False}, 'Invalid in-flight count',
             ['unlock', 'maintenance.status', 'dispatch CLI', 'status.get', 'lock']),
            ({'leases': [{'state': 'uncertain'}]}, 'Native stop unconfirmed',
             ['unlock', 'maintenance.status', 'dispatch CLI', 'status.get', 'native CLI', 'lock']),
            ({'count': 1, 'cli_seconds': 8}, 'Short maintenance drain expired',
             ['unlock', 'maintenance.status', 'dispatch CLI', 'status.get', 'native CLI', 'lock']),
            ({'leases': [{'state': 'queued'}], 'cli_seconds': 8}, 'Short maintenance drain expired',
             ['unlock', 'maintenance.status', 'dispatch CLI', 'status.get', 'native CLI', 'lock']),
            ({'transport': False}, 'Model transport activity is unavailable', None),
            ({'transport': 1, 'cli_seconds': 8}, 'Short maintenance drain expired', None),
            ({'cli_seconds': 7.5}, 'Short maintenance drain expired', None),
        ]
        for inputs, error, calls in cases:
            with self.subTest(inputs=inputs):
                self.assertEqual(self.run_pass(**inputs, error=error), calls or [
                    'unlock', 'maintenance.status', 'dispatch CLI', 'status.get', 'native CLI',
                    'maintenance.status', 'lock'])

    def test_grant_file_and_unbatched_operator_keep_the_cli_path(self):
        reads = ['maintenance.status CLI', 'dispatch CLI', 'status.get CLI', 'native CLI',
                 'maintenance.status CLI']
        self.assertEqual(self.run_pass(operator=False, cli_seconds=1), reads)
        self.assertEqual(self.run_pass(batch=False, cli_seconds=1), [
            'unlock', reads[0], 'lock', reads[1], 'unlock', reads[2], 'lock',
            'unlock', reads[3], 'lock', 'unlock', reads[4], 'lock'])


class DurableManagementTests(unittest.TestCase):
    def test_explicit_operator_key_reissues_after_reload_invalidates_grants(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);data=root/'plugins'/u.PLUGIN
            data.mkdir(parents=True);(data/'data.db').touch()
            key=root/'operator.env';key.write_text('POOL_MANAGEMENT_KEY='+'K'*43+'\n');key.chmod(0o600)
            generation=[0]; issued=[]; revoked=[]
            def rpc(method,payload):
                if method=='management.unlock':
                    token='generation-'+str(generation[0]);issued.append(token);return {'token':token}
                revoked.append(payload['token']);return None
            def process(argv,**kwargs):
                request=json.loads(kwargs['input'])
                self.assertEqual(request['token'],'generation-'+str(generation[0]))
                self.assertNotIn(request['token'],' '.join(argv))
                return subprocess.CompletedProcess(argv,0,json.dumps({'generation':generation[0]}),'')
            def bb_run(*argv,**kwargs):
                self.assertEqual(argv,('bb','status','--json'))
                return json.dumps({'dataDir':temp})
            def perform(*args):
                self.assertEqual(u.bb('pool','status')['generation'],0)
                generation[0]=1 # ManagementAccess.close/initialize invalidates old grants.
                self.assertEqual(u.bb('pool','status')['generation'],1)
                return 'PASS'
            with patch.object(u.sys,'argv',['upgrade','--operator-key-file',str(key)]),patch.object(u,'run',side_effect=bb_run),patch.object(u,'management_rpc',side_effect=rpc),patch.object(u.subprocess,'run',side_effect=process),patch.object(u,'perform',side_effect=perform),patch.dict(u.os.environ,{'BB_SERVER_URL':'http://127.0.0.1'}),contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(u.main(),0)
            self.assertEqual(issued,['generation-0','generation-1'])
            self.assertEqual(revoked,issued)

    def test_check_and_wait_idle_refuse_locked_pool_status_with_clear_error(self):
        source = {'history': [{'version': 'b' * 40}]}
        args = argparse.Namespace(check=True, version=None, interrupt_now=False)
        with patch.object(u, 'installed', return_value={'version': '1.0.1'}), patch.object(u, 'source_info', return_value=source), patch.object(u, 'release_target', return_value=('1.0.1', 'b' * 40)), patch.object(u, 'bb', return_value={'management': 'locked'}):
            with self.assertRaises(u.UpgradeError) as check_error:
                u.perform(args, Path('/unused'), Path('/unused'), lambda _: None)
            self.assertIn('--operator-key-file', str(check_error.exception))
            self.assertIn('--grant-file', str(check_error.exception))
            with self.assertRaises(u.UpgradeError) as idle_error:
                u.wait_idle(lambda _: None, offer_interrupt=False)
            self.assertIn('locked', str(idle_error.exception).lower())

    def test_missing_or_symlink_explicit_management_files_fail_closed_in_main(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            data = root / 'plugins' / u.PLUGIN
            data.mkdir(parents=True)
            (data / 'data.db').touch()
            real_key = root / 'operator.env'
            real_key.write_text('POOL_MANAGEMENT_KEY=' + 'K' * 43 + '\n')
            real_key.chmod(0o600)
            key_link = root / 'operator-link.env'
            key_link.symlink_to(real_key)
            real_grant = root / 'grant.json'
            real_grant.write_text(json.dumps({'token': 'G' * 43}))
            real_grant.chmod(0o600)
            grant_link = root / 'grant-link.json'
            grant_link.symlink_to(real_grant)
            cases = [
                (['upgrade', '--check', '--operator-key-file', str(root / 'missing.env')], 'not found'),
                (['upgrade', '--check', '--operator-key-file', str(key_link)], 'Unsafe'),
                (['upgrade', '--check', '--grant-file', str(root / 'missing.json')], 'not found'),
                (['upgrade', '--check', '--grant-file', str(grant_link)], 'Unsafe'),
            ]
            for argv, expected in cases:
                with self.subTest(argv=argv):
                    stderr = io.StringIO()
                    with patch.object(u.sys, 'argv', argv), patch.object(u, 'bb', return_value={'dataDir': temp}), patch.object(u, 'perform') as perform, patch.dict(u.os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}), contextlib.redirect_stderr(stderr):
                        self.assertEqual(u.main(), 1)
                    perform.assert_not_called()
                    self.assertIn(expected, stderr.getvalue())


class UpdateWaitTests(unittest.TestCase):
    def test_cancel_and_seal_are_mutually_exclusive(self):
        for cancel_first in (True, False):
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                gate = u.UpdateWait(root, lambda _: None)
                gate.report('models', [], [], 1)
                if cancel_first:
                    (root/'waiting').rename(root/'cancel')
                    with self.assertRaises(u.WaitCancelled):
                        gate.seal()
                else:
                    gate.seal()
                    with self.assertRaises(FileNotFoundError):
                        (root/'waiting').rename(root/'cancel')

    def test_seal_consumes_cancel_marker_before_rpc(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            gate = u.UpdateWait(root, lambda _: None)
            gate.report('models', [], [], 0)
            args = argparse.Namespace(check=False, version=None, drain_sessions=True,
                                      interrupt_now=False, maintenance_owner='test', progress=gate,
                                      drain_deadline=time.monotonic()+60)
            def seal(*command):
                self.assertEqual(command[:3], ('pool','maintenance','seal-upgrade'))
                self.assertTrue((root/'sealed').exists())
                self.assertFalse((root/'waiting').exists())
                raise InterruptedError
            with contextlib.ExitStack() as stack:
                for name, result in {'installed':{'version':'1.0.0'}, 'source_info':{},
                                     'release_target':('1.0.1','a'*40), 'verify_pause':None,
                                     'wait_idle':False}.items():
                    stack.enter_context(patch.object(u,name,return_value=result))
                stack.enter_context(patch.object(u,'bb',side_effect=seal))
                with self.assertRaises(InterruptedError):
                    u.perform(args,root,root,lambda _:None)

    def test_uncertain_during_active_turn_is_immediate_and_private(self):
        messages = []
        gate = u.UpdateWait(None, messages.append)
        with self.assertRaisesRegex(u.UpgradeError, 'unconfirmed'):
            gate.report('sessions', [{'id':'private'}], [{'state':'uncertain'}], 2)
        self.assertNotIn('private', str(messages))
        self.assertEqual(json.loads(messages[0])['uncertainAGY'], 1)

    def test_transport_alone_is_visible_and_resets_three_idle_samples(self):
        messages = []
        gate = u.UpdateWait(None, messages.append)
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(u, 'pool_status', return_value={'inFlight': 0}))
            stack.enter_context(patch.object(u, 'native_blockers', return_value=[]))
            stack.enter_context(patch('pool_session_pause.running_threads', return_value=[]))
            stack.enter_context(patch.object(u, 'model_activity', side_effect=[0, 0, 1, 0, 0, 0]))
            stack.enter_context(patch.object(u.time, 'sleep'))
            self.assertFalse(u.wait_idle(messages.append, include_native=True, progress=gate))
        reports = [json.loads(line) for line in messages if line.startswith('{')]
        self.assertEqual([row['transportBusy'] for row in reports], [False, False, True, False, False, False])
        self.assertEqual({row['phase'] for row in reports}, {'models'})
        for key in ('activeBB', 'modelRequests', 'warmAGY', 'uncertainAGY', 'backgroundAGY'):
            self.assertEqual({row[key] for row in reports}, {0})

    def test_frozen_operator_file_loss_never_falls_back_to_public_cli(self):
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            stack.enter_context(patch.dict(os.environ, {'BB_POOL_UPDATE_ID':'11111111-1111-4111-8111-111111111111'}))
            stack.enter_context(patch.object(u, 'MANAGEMENT_KEY_FILE', Path(temp)/'missing'))
            public = stack.enter_context(patch.object(u, 'run', return_value='{}'))
            with self.assertRaises(FileNotFoundError):
                u.bb('pool', 'status')
            public.assert_not_called()

    def test_activity_breakdown_never_sums_transport_into_requests(self):
        messages = []
        gate = u.UpdateWait(None, messages.append)
        leases = [{'kind': kind, 'state': 'active'} for kind in ('catalog', 'diagnostic')]
        leases += [{'kind':'task','state':'active','threadId': name} for name in ('busy','idle')]
        gate.report('sessions', [{'id':'busy'}], leases, 1)
        self.assertEqual(gate.progress['backgroundAGY'], 2)
        self.assertEqual(gate.progress['warmAGY'], 1)
        with patch.object(u, 'pool_status', return_value={'inFlight': 1}), \
                patch.object(u, 'native_blockers', return_value=[]), \
                patch('pool_session_pause.running_threads', return_value=[]), \
                patch.object(u, 'model_activity', return_value=3), \
                patch.object(u.time, 'sleep', side_effect=InterruptedError):
            with self.assertRaises(InterruptedError):
                u.wait_idle(messages.append, include_native=True, progress=gate)
        self.assertEqual(gate.progress['transportBusy'], True)
        self.assertEqual(gate.progress['modelRequests'], 1)


class TransientClassificationTests(unittest.TestCase):
    """Texts printed by the BB CLI against a synthetic failing server."""
    transport = [
        'bb did not respond at http://127.0.0.1:38886 after 3 attempts (last window 4000ms) \u2014 it may be busy.\n',
        'bb is not running at http://127.0.0.1:38886 \u2014 open the bb app, then re-run this command.\n',
        'fetch failed\n', 'Error: fetch failed\n', 'Error: BB request timed out after 30 seconds.\n',
        'Error: Cannot connect to BB server. Ensure it is running and BB_SERVER_URL is correct.\n',
    ] + [f'Unexpected response from the plugin CLI endpoint (HTTP {code})\n' for code in (429, 502, 503, 504)]
    refusals = [
        '', 'Cannot release another operation pause\n', 'Another maintenance operation owns the pause\n',
        "error: unknown command 'pool-maintenance'\n", 'Management authorization required\n',
        'Cannot reach bb at http://127.0.0.1:38886: EPERM \u2014 the connection was blocked.\n',
        'Release refused: an earlier fetch failed\n', 'Refused while bb is not running at full capacity\n',
    ] + [f'Unexpected response from the plugin CLI endpoint (HTTP {code})\n' for code in (200, 400, 401, 403, 404, 500)]

    def failures(self, stderr):
        """The same CLI failure through all three ways a pool command can run."""
        failed = subprocess.CompletedProcess([], 1, '', stderr)
        with tempfile.TemporaryDirectory() as temp, patch.object(u.subprocess, 'run', return_value=failed):
            grant = Path(temp) / 'grant.json'
            grant.write_text('{"token":"fixture-token"}')
            grant.chmod(0o600)
            def granted():
                with patch.object(u, 'MANAGEMENT_GRANT_FILE', grant):
                    u.bb('pool', 'maintenance', 'status')
            for call in (lambda: u.run('bb', 'pool'), lambda: u.execute_pool(('status',), 'fixture-token'), granted):
                with self.assertRaises(u.UpgradeError) as error:
                    call()
                yield error.exception

    def test_only_transport_failures_are_transient_on_every_command_path(self):
        from pool_session_pause import transient_error
        for expected, texts in ((True, self.transport), (False, self.refusals)):
            for text in texts:
                with self.subTest(text=text):
                    self.assertEqual([transient_error(e) for e in self.failures(text)], [expected] * 3)

    def test_private_failures_expose_no_provider_output(self):
        for index, error in enumerate(self.failures('fetch failed\nsensitive-error')):
            self.assertNotIn('sensitive-error', str(error))
            if index:
                self.assertIsNone(error.detail)

    def test_management_rpc_separates_transport_from_refusal(self):
        from pool_session_pause import transient_error
        def http(code):
            error = urllib.error.HTTPError('http://127.0.0.1', code, 'synthetic', {}, None)
            error.close()
            return error
        cases = [(urllib.error.URLError(ConnectionRefusedError()), True), (TimeoutError(), True),
                 (http(503), True), (http(429), True), (http(401), False), (http(403), False), (http(500), False),
                 (io.StringIO('{"ok":true,'), True), (io.StringIO('{"ok":false}'), False),
                 (io.StringIO('[]'), False)]
        for outcome, expected in cases:
            with self.subTest(outcome=str(outcome)), patch.dict(os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}), \
                    patch.object(u.urllib.request, 'build_opener') as opener:
                opener.return_value.open.side_effect = [outcome]
                with self.assertRaises(u.UpgradeError) as error:
                    u.management_rpc('management.unlock', {})
                self.assertEqual(transient_error(error.exception), expected)

    def test_operator_key_release_recovers_with_a_fresh_grant(self):
        from pool_session_pause import SessionPause
        with tempfile.TemporaryDirectory() as temp, contextlib.ExitStack() as stack:
            key = Path(temp) / 'operator.env'
            key.write_text('POOL_MANAGEMENT_KEY=' + 'K' * 43)
            key.chmod(0o600)
            pause = SessionPause(Path(temp) / 'sessions.json', u.bb, lambda _: None, sleep=lambda _: None)
            pause.state['modelAdmission'] = 'held'
            held = {'schemaVersion': 1, 'scope': 'all-model-clients', 'transportInFlight': 0,
                    'lease': {'owner': pause.state['operationId']}}
            replies = [(1, 'fetch failed\n'), (0, held), (1, 'bb did not respond at x'), (0, held),
                       (0, {**held, 'lease': None})]
            commands = []
            def command(argv, **kwargs):
                commands.append(json.loads(kwargs['input'])['argv'][1])
                code, value = replies.pop(0)
                return subprocess.CompletedProcess(argv, code, json.dumps(value), value if code else '')
            stack.enter_context(patch.object(u, 'MANAGEMENT_KEY_FILE', key))
            stack.enter_context(patch.object(u.subprocess, 'run', side_effect=command))
            rpc = stack.enter_context(patch.object(u, 'management_rpc', return_value={'token': 'fixture-token'}))
            with u.grant_batch():
                pause.release_model_hold()
            self.assertEqual(commands, ['status', 'status', 'release', 'status', 'release'])
            self.assertEqual([c.args[0] for c in rpc.call_args_list], ['management.unlock', 'management.lock'] * 3)
            self.assertEqual(pause.state['modelAdmission'], 'released')


if __name__ == '__main__':
    unittest.main()
