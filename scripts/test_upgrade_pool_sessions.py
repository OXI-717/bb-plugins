import copy
import contextlib
import http.client
import io
import time
from unittest.mock import patch
import json
from pathlib import Path
import tempfile
import unittest
import sys
import urllib.error

UPDATER_DIR = Path(__file__).resolve().parents[1] / 'plugins/account-pool-balanced/scripts'
sys.path.insert(0, str(UPDATER_DIR))
import upgrade_pool as upgrade
from pool_session_pause import SessionPause


class FakeBB:
    def __init__(self):
        self.threads = {
            'thread-a': dict(id='thread-a', projectId='project-a', environmentId='env-a',
                             providerId='provider-a', updatedAt=1, status='active', title='PRIVATE'),
            'thread-b': dict(id='thread-b', projectId='project-b', environmentId='env-b',
                             providerId='provider-b', updatedAt=1, status='idle'),
        }
        self.calls = []
        self.lease = None
        self.model_lease = None
        self.fail_stop = False
        self.ambiguous_send = False

    def running(self):
        return [{"id": t["id"], "hostId": None} for t in self.threads.values()
                if t["status"] in ("active", "starting")]

    def __call__(self, *args):
        self.calls.append(args)
        if args == ('pool', 'status'):
            return {'inFlight': 0}
        if args == ('pool', 'native', 'status'):
            return {'leases': []}
        if args[:2] == ('pool', 'maintenance'):
            if args[2] in ('acquire', 'acquire-upgrade'):
                self.model_lease = {'owner': args[4], 'expiresAt': time.time()*1000+1_800_000}
                if args[2] == 'acquire-upgrade':
                    self.model_lease['upgrade'] = 'draining'
            elif args[2] == 'release':
                if self.model_lease and self.model_lease['owner'] != args[4]:
                    raise RuntimeError('foreign pause')
                self.model_lease = None
            elif args[2] == 'interrupt':
                if not self.model_lease or self.model_lease['owner'] != args[4]:
                    raise RuntimeError('foreign pause')
            return {'schemaVersion': 1, 'scope': 'all-model-clients', 'transportInFlight': 0, 'lease': self.model_lease, 'nativeDrain': True}
        if args[0] == 'pool-maintenance':
            if args[1] in ('acquire', 'acquire-drain'):
                duration = 3_600_000 if args[1] == 'acquire-drain' else 1_800_000
                self.lease = {'owner': args[3], 'expiresAt': time.time()*1000+duration}
            if args[1] == 'release':
                self.lease = None
                for t in self.threads.values():
                    if t.get('queuedMessageCount', 0):
                        t.update(status='active', queuedMessageCount=0)
            return {'schemaVersion': 1, 'scope': 'all-hosts-all-projects', 'lease': self.lease}
        if args[:2] == ('thread', 'list'):
            return copy.deepcopy(list(self.threads.values()))
        if args[:3] == ('thread', 'background-tasks', 'list'):
            return {'backgroundTasks':[]}
        thread = self.threads[args[2]]
        if args[1] == 'show':
            return {'thread': copy.deepcopy(thread)}
        if args[1] == 'stop':
            if self.fail_stop:
                raise RuntimeError('command failed')
            thread.update(status='idle', updatedAt=2)
        elif args[1] == 'tell':
            if self.lease:
                thread['queuedMessageCount'] = thread.get('queuedMessageCount', 0) + 1
            else:
                thread.update(status='active', updatedAt=3)
            if self.ambiguous_send:
                raise TimeoutError()
        else:
            raise AssertionError(args)
        return {}


class SessionPauseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'sessions.json'
        self.bb = FakeBB()
        self.pause = SessionPause(self.path, self.bb, lambda _: None, running=self.bb.running)

    def test_only_active_sessions_resume_with_sticky_provider_and_private_metadata(self):
        self.pause.stop()
        self.pause.resume()
        self.assertEqual(self.bb.threads['thread-a']['status'], 'active')
        self.assertEqual(self.bb.threads['thread-b']['status'], 'idle')
        sends = [c for c in self.bb.calls if c[1] == 'tell']
        self.assertEqual(len(sends), 1)
        self.assertEqual(sends[0][2], 'thread-a')
        self.assertEqual(sends[0][-2:], ('--mode', 'auto'))
        self.assertNotIn('PRIVATE', self.path.read_text())
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_all_hosts_and_projects_included(self):
        other = self.bb.threads['thread-b']
        other['status'] = 'starting'
        self.pause.stop()
        self.pause.resume()
        self.assertEqual(len([c for c in self.bb.calls if c[1] == 'tell']), 2)

    def test_owner_change_after_stop_prevents_resume(self):
        self.pause.stop()
        self.bb.threads['thread-a']['updatedAt'] += 1
        self.pause.resume()
        self.assertFalse(any(c[1] == 'tell' for c in self.bb.calls))
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'changed-after-stop')

    def test_crash_after_stop_recovers_once(self):
        self.pause.stop()
        recovered = SessionPause(self.path, self.bb, lambda _: None, running=self.bb.running)
        recovered.recover()
        recovered.recover()
        self.assertEqual(len([c for c in self.bb.calls if c[1] == 'tell']), 1)

    def test_ambiguous_send_is_never_duplicated(self):
        self.pause.stop()
        self.bb.ambiguous_send = True
        self.pause.resume()
        SessionPause(self.path, self.bb, lambda _: None, running=self.bb.running).recover()
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'resumed')
        self.assertEqual(len([c for c in self.bb.calls if c[1] == 'tell']), 1)

    def test_lost_continuation_is_retried_and_confirmed(self):
        self.pause.stop()
        sends = []
        def lose_first(*args):
            if args[:2] == ('thread', 'tell'):
                sends.append(args)
                if len(sends) == 1:
                    return {'delivery': 'sent'}
            return self.bb(*args)
        self.pause.bb = lose_first
        self.pause.sleep = lambda _: None
        self.pause.resume()
        self.assertEqual(len(sends), 2)
        self.assertEqual(sends[-1][-2:], ('--mode', 'auto'))
        self.assertEqual(self.bb.threads['thread-a']['status'], 'active')
        self.assertEqual(self.pause.state['uncontinuedThreads'], [])

    def test_failed_stop_never_blindly_continues(self):
        self.bb.fail_stop = True
        with self.assertRaises(RuntimeError):
            self.pause.stop()
        with self.assertRaises(RuntimeError):
            self.pause.resume()
        self.assertFalse(any(c[1] == 'tell' for c in self.bb.calls))

    def test_completed_session_before_stop_is_not_interrupted(self):
        original = self.pause.show
        def changed(thread_id):
            self.bb.threads[thread_id].update(status='idle', updatedAt=2)
            return original(thread_id)
        self.pause.show = changed
        self.pause.stop()
        self.pause.resume()
        self.assertFalse(any(c[1] in ('stop', 'tell') for c in self.bb.calls))

    def test_resume_attempts_other_sessions_after_one_send_failure(self):
        self.bb.threads['thread-b']['status'] = 'active'
        self.pause.stop()
        def no_delivery(*args):
            if args[:3] == ('thread', 'tell', 'thread-a'):
                self.bb.calls.append(args)
                raise TimeoutError()
            return self.bb(*args)
        self.pause.bb = no_delivery
        self.pause.sleep = lambda _: None
        with self.assertRaises(RuntimeError):
            self.pause.resume()
        self.assertEqual(len([c for c in self.bb.calls if c[1] == 'tell']), 3)
        self.assertEqual(self.pause.state['uncontinuedThreads'], [
            {'id': 'thread-a', 'reason': 'resume-unconfirmed'}
        ])
        self.assertEqual(self.bb.threads['thread-b']['status'], 'active')

    def test_missing_metadata_refuses_before_stopping(self):
        self.bb.threads['thread-a'].pop('updatedAt')
        with self.assertRaises(ValueError):
            self.pause.stop()
        self.assertFalse(any(c[1] == 'stop' for c in self.bb.calls))

    def test_changed_execution_identity_during_stop_never_continues(self):
        original = self.pause.bb
        def mutate(*args):
            result = original(*args)
            if args[1] == 'stop':
                self.bb.threads[args[2]].update(environmentId='env-owner', providerId='provider-owner')
            return result
        self.pause.bb = mutate
        self.pause.stop()
        self.pause.resume()
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'changed-during-stop')
        self.assertFalse(any(c[1] == 'tell' for c in self.bb.calls))

    def test_bounded_cli_listing_cannot_omit_hidden_running_session(self):
        self.bb.threads['thread-b'].update(status='active', visibility='hidden')
        original = self.pause.bb
        def truncated_list(*args):
            if args[:2] == ('thread', 'list'):
                return [self.bb.threads['thread-a']]
            return original(*args)
        self.pause.bb = truncated_list
        self.pause.stop()
        self.pause.resume()
        self.assertEqual(len([c for c in self.bb.calls if c[1] == 'stop']), 2)

    def test_complete_inventory_failure_stops_nothing(self):
        def unavailable():
            raise RuntimeError('running API unavailable')
        self.pause.running = unavailable
        with self.assertRaises(RuntimeError):
            self.pause.stop()
        self.assertFalse(any(c[1] == 'stop' for c in self.bb.calls))

    def test_explicit_null_environment_is_valid_and_preserved(self):
        self.bb.threads['thread-a']['environmentId'] = None
        self.pause.stop()
        self.pause.resume()
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'resumed')
        self.assertIsNone(self.pause.state['sessions'][0]['stopped']['environmentId'])

    def test_missing_environment_field_refuses_before_any_stop(self):
        self.bb.threads['thread-a'].pop('environmentId')
        with self.assertRaises(ValueError):
            self.pause.stop()
        self.assertFalse(any(c[1] == 'stop' for c in self.bb.calls))

    def test_new_messages_stay_queued_until_owned_hold_is_released(self):
        self.pause.acquire_hold()
        self.pause.stop()
        self.bb('thread', 'tell', 'thread-b', 'synthetic queued user message')
        self.pause.resume()
        self.assertTrue(all(t['status'] == 'idle' for t in self.bb.threads.values()))
        self.pause.release_hold()
        self.assertTrue(all(t['status'] == 'active' for t in self.bb.threads.values()))

    def test_previous_receipt_without_queue_field_resumes_unchanged_session(self):
        self.pause.stop()
        entry = self.pause.state['sessions'][0]
        entry['before'].pop('queuedMessageCount')
        entry['stopped'].pop('queuedMessageCount')
        self.pause.save()
        self.pause.recover()
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'resumed')

    def test_previous_receipt_still_detects_new_queue_after_stop(self):
        self.pause.stop()
        entry = self.pause.state['sessions'][0]
        entry['stopped'].pop('queuedMessageCount')
        self.bb.threads['thread-a']['queuedMessageCount'] = 1
        self.pause.save()
        self.pause.recover()
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'changed-after-stop')
        self.assertFalse(any(c[1] == 'tell' for c in self.bb.calls))

    def test_preexisting_queued_work_gets_no_redundant_continuation(self):
        self.bb.threads['thread-a']['queuedMessageCount'] = 1
        self.pause.stop()
        self.pause.resume()
        self.assertFalse(any(c[1] == 'tell' for c in self.bb.calls))

    def test_foreign_or_short_hold_refuses_update(self):
        from pool_session_pause import verify_hold
        good = {'schemaVersion':1,'scope':'all-hosts-all-projects','lease':{'owner':'owner-a','expiresAt':1_800_000}}
        verify_hold(good,'owner-a',now=0)
        for owner, expires in [('owner-b',1_800_000),('owner-a',100),('owner-a',float('nan'))]:
            bad = {**good,'lease':{'owner':owner,'expiresAt':expires}}
            with self.assertRaises(RuntimeError):
                verify_hold(bad,'owner-a',now=0)

    def test_queue_arriving_between_snapshot_and_stop_does_not_skip_active_turn(self):
        self.pause.acquire_hold()
        original = self.pause.show
        calls = 0
        def queue_before_stop(thread_id):
            nonlocal calls
            calls += 1
            if calls == 2:
                self.bb('thread', 'tell', thread_id, 'synthetic new user work')
            return original(thread_id)
        self.pause.show = queue_before_stop
        self.pause.stop()
        self.assertEqual(self.bb.threads['thread-a']['status'], 'idle')
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'stopped')
        self.assertEqual(self.bb.threads['thread-a']['queuedMessageCount'], 1)
        self.pause.resume()
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'queued-work-preserved')
        self.assertEqual(len([c for c in self.bb.calls if c[1] == 'tell']), 1)
        self.pause.release_hold()
        self.assertEqual(self.bb.threads['thread-a']['status'], 'active')

    def test_held_queue_timestamp_change_still_stops_same_execution(self):
        self.pause.acquire_hold()
        original = self.pause.show
        calls = 0
        def queue_before_stop(thread_id):
            nonlocal calls
            calls += 1
            if calls == 2:
                self.bb('thread', 'tell', thread_id, 'synthetic new user work')
                self.bb.threads[thread_id]['updatedAt'] += 1
            return original(thread_id)
        self.pause.show = queue_before_stop
        self.pause.stop()
        self.assertEqual(self.bb.threads['thread-a']['status'], 'idle')
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'stopped')
        self.pause.resume()
        self.assertEqual(self.pause.state['sessions'][0]['action'], 'queued-work-preserved')
        self.pause.release_hold()
        self.assertEqual(self.bb.threads['thread-a']['status'], 'active')


class MaintenanceIntegrationTests(unittest.TestCase):
    def test_uncertain_pause_before_stop_and_race_after_stop(self):
        for initially_uncertain in (True, False):
            with self.subTest(initial=initially_uncertain), tempfile.TemporaryDirectory() as directory:
                data = Path(directory) / 'plugins' / upgrade.PLUGIN
                data.mkdir(parents=True)
                (data / 'data.db').touch()
                fake = FakeBB()
                def bb(*args):
                    if args == ('status',):
                        return {'dataDir':directory}
                    if args == ('pool','native','status'):
                        self.assertEqual(fake.lease['owner'], fake.model_lease['owner'])
                        blocked = initially_uncertain or not fake.running()
                        return {'leases':[{'state':'uncertain'}] if blocked else []}
                    return fake(*args)

                with contextlib.ExitStack() as stack:
                    stack.enter_context(patch.object(upgrade,'bb',side_effect=bb))
                    install = stack.enter_context(patch.object(upgrade,'perform',return_value='PREFLIGHT_PASS'))
                    stack.enter_context(patch.object(upgrade.sys,'argv',['upgrade','--pause-sessions']))
                    stack.enter_context(patch.dict(upgrade.os.environ,{'BB_SERVER_URL':'http://127.0.0.1'}))
                    stack.enter_context(patch('pool_session_pause.running_threads',fake.running))
                    stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
                    stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
                    self.assertEqual(upgrade.main(),1)
                    self.assertEqual(install.call_count,1)
                self.assertIsNone(fake.lease)
                self.assertIsNone(fake.model_lease)
                actions = [c[1] for c in fake.calls if c[:2] in [('thread','stop'),('thread','tell')]]
                self.assertEqual(actions, [] if initially_uncertain else ['stop','tell'])
                self.assertIn('"uncertainAGY":1',next((Path(directory)/'backups').glob('*/update.log')).read_text())

    def test_update_failure_still_continues_stopped_sessions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = root / 'plugins' / upgrade.PLUGIN
            data.mkdir(parents=True)
            (data / 'data.db').touch()
            fake = FakeBB()
            def bb(*args):
                return {'dataDir': directory} if args == ('status',) else fake(*args)
            calls = []
            def perform(args, *rest):
                calls.append(args.check)
                if args.check:
                    return 'PREFLIGHT_PASS'
                self.assertEqual(fake.threads['thread-a']['status'], 'idle')
                self.assertIsNotNone(fake.lease)
                self.assertEqual(fake.model_lease.get('upgrade'), 'draining')
                fake.threads['thread-b']['queuedMessageCount'] = 2
                raise upgrade.UpgradeError('Idle wait expired; nothing updated')
            with patch('pool_session_pause.running_threads', fake.running), patch.object(upgrade, 'bb', side_effect=bb), patch.object(upgrade, 'perform', side_effect=perform), patch.object(upgrade.sys, 'argv', ['upgrade', '--pause-sessions']), patch.dict(upgrade.os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(upgrade.main(), 1)
            self.assertEqual(calls, [True, False])
            self.assertIsNone(fake.model_lease)
            self.assertIsNone(fake.lease)
            self.assertEqual(fake.threads['thread-a']['status'], 'active')
            self.assertEqual(fake.threads['thread-b']['status'], 'active')
            self.assertEqual(fake.threads['thread-b']['queuedMessageCount'], 0)
            self.assertFalse(any(c[:3] == ('pool','maintenance','interrupt') for c in fake.calls))
            actions = [c[:3] for c in fake.calls]
            model_release = actions.index(('pool', 'maintenance', 'release'))
            dispatch_release = next(i for i, c in enumerate(actions) if c[:2] == ('pool-maintenance', 'release'))
            continue_turn = actions.index(('thread', 'tell', 'thread-a'))
            self.assertLess(model_release, dispatch_release)
            self.assertLess(dispatch_release, continue_turn)

    def test_missing_model_pause_api_never_holds_queue_or_stops_sessions(self):
        for response in (None, {}, {'schemaVersion': 1, 'scope': 'all-hosts-all-projects'}):
            with self.subTest(response=response), tempfile.TemporaryDirectory() as directory:
                data = Path(directory) / 'plugins' / upgrade.PLUGIN
                data.mkdir(parents=True)
                (data / 'data.db').touch()
                fake = FakeBB()
                def bb(*args):
                    if args == ('status',):
                        return {'dataDir': directory}
                    if args == ('pool', 'maintenance', 'status'):
                        if response is None:
                            raise RuntimeError('Unknown legacy command')
                        return response
                    return fake(*args)
                with patch.object(upgrade, 'bb', side_effect=bb), patch.object(upgrade, 'perform', return_value='PREFLIGHT_PASS') as perform, patch.object(upgrade.sys, 'argv', ['upgrade', '--pause-sessions']), patch.dict(upgrade.os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(upgrade.main(), 1)
                self.assertEqual(perform.call_count, 1)
                self.assertEqual(fake.calls, [])
                self.assertIsNone(fake.lease)

    def test_model_pause_precedes_stop_and_release_failure_still_cleans_queue(self):
        for fail_release in (False, True):
            with self.subTest(fail_release=fail_release), tempfile.TemporaryDirectory() as directory:
                data = Path(directory) / 'plugins' / upgrade.PLUGIN
                data.mkdir(parents=True)
                (data / 'data.db').touch()
                fake = FakeBB()
                def bb(*args):
                    if args == ('status',):
                        return {'dataDir': directory}
                    if args[:3] == ('pool', 'maintenance', 'acquire-upgrade'):
                        self.assertEqual(fake.threads['thread-a']['status'], 'active')
                        receipt = next((Path(directory) / 'backups').glob('*/sessions.json'))
                        self.assertEqual(json.loads(receipt.read_text())['sessions'], [])
                    if fail_release and args[:3] == ('pool', 'maintenance', 'release'):
                        raise RuntimeError('synthetic model release failure')
                    return fake(*args)
                with patch('pool_session_pause.running_threads', fake.running), patch.object(upgrade, 'bb', side_effect=bb), patch.object(upgrade, 'perform', side_effect=lambda args, *rest: 'PREFLIGHT_PASS' if args.check else 'UPGRADED'), patch.object(upgrade.sys, 'argv', ['upgrade', '--pause-sessions']), patch.dict(upgrade.os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(upgrade.main(), int(fail_release))
                self.assertIsNone(fake.lease)
                self.assertEqual(fake.threads['thread-a']['status'], 'active')
                self.assertEqual(len([c for c in fake.calls if c[:2] == ('thread', 'tell')]), 1)

    def test_preflight_failure_never_stops_sessions(self):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory) / 'plugins' / upgrade.PLUGIN
            data.mkdir(parents=True)
            (data / 'data.db').touch()
            fake = FakeBB()
            def bb(*args):
                return {'dataDir': directory} if args == ('status',) else fake(*args)
            with patch('pool_session_pause.running_threads', fake.running), patch.object(upgrade, 'bb', side_effect=bb), patch.object(upgrade, 'perform', side_effect=RuntimeError('preflight failed')), patch.object(upgrade.sys, 'argv', ['upgrade', '--pause-sessions']), patch.dict(upgrade.os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(upgrade.main(), 1)
            self.assertFalse(any(c[1] == 'stop' for c in fake.calls))


class ModelMaintenanceTests(unittest.TestCase):
    setUp = SessionPauseTests.setUp
    def test_recovery_model_release_failure_still_attempts_continuation_and_queue_release(self):
        self.pause.acquire_hold()
        self.pause.stop()
        self.pause.acquire_model_hold()
        original = self.bb
        def failed(*args):
            if args[:3] == ('pool', 'maintenance', 'status'):
                raise RuntimeError('synthetic unavailable pool')
            return original(*args)
        recovered = SessionPause(self.path, failed, lambda _: None, running=self.bb.running)
        with self.assertRaisesRegex(RuntimeError, 'unavailable pool'):
            recovered.recover()
        self.assertIsNone(self.bb.lease)
        self.assertEqual(self.bb.threads['thread-a']['status'], 'active')

    def test_both_barriers_restore_in_order_and_preserve_foreign_pauses(self):
        self.pause.acquire_hold()
        self.pause.acquire_model_hold()
        self.pause.stop()
        self.pause.interrupt_model_requests()
        self.assertEqual(self.bb.threads['thread-a']['status'], 'idle')
        self.assertIsNotNone(self.bb.model_lease)
        self.pause.release_model_hold()
        self.pause.resume()
        self.pause.release_hold()
        self.assertIsNone(self.bb.model_lease)
        self.assertIsNone(self.bb.lease)
        release = next(i for i, c in enumerate(self.bb.calls) if c[:3] == ('pool', 'maintenance', 'release'))
        send = next(i for i, c in enumerate(self.bb.calls) if c[:2] == ('thread', 'tell'))
        self.assertLess(release, send)
        self.assertEqual(self.bb.threads['thread-a']['status'], 'active')

    def test_recovery_releases_only_its_model_pause_before_continuing(self):
        self.pause.acquire_hold()
        self.pause.acquire_model_hold()
        self.pause.stop()
        self.bb.model_lease['owner'] = 'foreign-operation'
        self.pause.recover()
        self.assertEqual(self.bb.model_lease['owner'], 'foreign-operation')
        self.assertFalse(any(c[:3] == ('pool', 'maintenance', 'release') for c in self.bb.calls))

    def test_crash_after_model_pause_receipt_recovers_without_duplicate_send(self):
        self.pause.acquire_hold()
        self.pause.acquire_model_hold()
        self.pause.stop()
        recovered = SessionPause(self.path, self.bb, lambda _: None, running=self.bb.running)
        recovered.recover()
        recovered.recover()
        self.assertIsNone(self.bb.model_lease)
        self.assertEqual(len([c for c in self.bb.calls if c[:2] == ('thread', 'tell')]), 1)

    def test_missing_or_expiring_model_barrier_refuses_update(self):
        from pool_session_pause import verify_model_hold
        good = {'schemaVersion': 1, 'scope': 'all-model-clients', 'transportInFlight': 0, 'lease': {'owner': 'owner-a', 'expiresAt': 1_800_000}}
        verify_model_hold(good, 'owner-a', now=0)
        for bad in [None, {}, {**good, 'scope': 'all-hosts-all-projects'}, {**good, 'lease': None}, {**good, 'lease': {'owner':'owner-a','expiresAt':899_999}}]:
            with self.assertRaises(RuntimeError):
                verify_model_hold(bad, 'owner-a', now=0)

    def test_idle_refusal_names_uncertain_native_lease_without_releasing_it(self):
        times = iter([0, 0, 0, 1, 2, 3])
        lease_id = '11111111-1111-4111-8111-111111111111'
        lease = {'state': 'uncertain', 'executorId': 'example-executor', 'kind': 'catalog',
                 'id': lease_id, 'createdAt': 175_000}
        def bb(*args):
            if args == ('pool', 'native', 'status'):
                return {'leases': [lease]}
            self.assertEqual(args, ('pool', 'status'))
            return {'inFlight': 0, 'accounts': []}
        with patch.object(upgrade, 'bb', side_effect=bb), patch.object(upgrade, 'model_activity', return_value=0), patch.object(upgrade.time, 'sleep'), patch.object(upgrade, 'report_pool'), patch.object(upgrade.time, 'monotonic', side_effect=lambda:next(times)), patch.object(upgrade.time, 'time', return_value=300):
            with self.assertRaises(upgrade.UpgradeError) as error:
                upgrade.wait_idle(lambda _: None, offer_interrupt=False, deadline_seconds=2, include_native=True)
            self.assertIn('example-executor (catalog), age 125 s', str(error.exception))
            self.assertIn(f'bb pool native attest-stopped {lease_id} --confirmed', str(error.exception))


class GracefulDrainTests(unittest.TestCase):
    setUp = SessionPauseTests.setUp

    def test_natural_completion_never_stops_or_sends_continuations(self):
        self.pause.acquire_hold()
        ticks = [0]
        def sleep(_):
            ticks[0] += 1
            self.bb.threads['thread-a']['status'] = 'idle'
        self.pause.sleep = sleep
        self.pause.clock = lambda: ticks[0]
        self.pause.drain(lambda rows: True, 10)
        self.pause.release_hold()
        self.assertFalse(any(c[:2] in [('thread', 'stop'), ('thread', 'tell')] for c in self.bb.calls))
        self.assertEqual(self.pause.state['sessions'], [])

    def test_busy_or_unknown_drain_refuses_without_model_hold(self):
        self.pause.acquire_hold()
        ticks = [0]
        self.pause.sleep = lambda _: ticks.__setitem__(0, ticks[0]+1)
        self.pause.clock = lambda: ticks[0]
        with self.assertRaisesRegex(RuntimeError, 'drain expired'):
            self.pause.drain(lambda rows: True, 4)
        self.assertFalse(any(c[:2] == ('thread', 'stop') or c[:3] == ('pool', 'maintenance', 'acquire') for c in self.bb.calls))
        self.pause.release_hold()

    def test_model_drain_has_no_interrupt_fallback(self):
        def unsupported(*args):
            if args[:3] == ('pool', 'maintenance', 'acquire-upgrade'):
                raise RuntimeError('unsupported')
            return self.bb(*args)
        self.pause.bb = unsupported
        with self.assertRaisesRegex(RuntimeError, 'unsupported'):
            self.pause.acquire_model_hold('acquire-upgrade')
        self.assertEqual(self.pause.state['modelAdmission'], 'acquire-intent')
        self.assertFalse(any(c[:3] in [('pool', 'maintenance', 'acquire'), ('pool', 'maintenance', 'interrupt')] for c in self.bb.calls))


class GracefulMainTests(unittest.TestCase):
    def test_frozen_wait_cleanup_and_uncertain_refusal(self):
        for phase in ('sessions', 'models', 'uncertain', 'cleanup-error'):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as directory:
                data = Path(directory) / 'plugins' / upgrade.PLUGIN
                operation = '11111111-1111-4111-8111-111111111111'
                control = data / 'updates' / operation
                control.mkdir(parents=True, mode=0o700)
                (data / 'data.db').touch()
                fake = FakeBB()
                second = phase in ('models', 'cleanup-error')
                if second:
                    fake.threads['thread-a']['status'] = 'idle'

                def bb(*args):
                    if args == ('status',):
                        return {'dataDir':directory}
                    if args == ('pool','native','drain-status'):
                        return {'leases':[{'state':'uncertain'}] if phase=='uncertain' else []}
                    if args[:3] == ('pool','maintenance','release') and phase=='cleanup-error':
                        raise RuntimeError('release failed')
                    if args == ('pool','status'):
                        return {'inFlight':0, 'accounts':[]}
                    return fake(*args)

                def tick(_):
                    self.assertNotEqual(phase, 'uncertain')
                    progress = json.loads((control/'progress.json').read_text())
                    if progress['phase'] == ('models' if second else 'sessions'):
                        (control/'waiting').rename(control/'cancel')

                with contextlib.ExitStack() as stack:
                    for name, value in {
                        '__file__':str(control/'upgrade_pool.py'), 'bb':bb,
                        'installed':lambda:{'version':'1.0.0'}, 'source_info':lambda:{},
                        'release_target':lambda *_:('1.0.1','a'*40),
                    }.items():
                        stack.enter_context(patch.object(upgrade,name,value))
                    run = stack.enter_context(patch.object(upgrade,'run',side_effect=AssertionError))
                    stack.enter_context(patch.object(upgrade.sys,'argv',['upgrade','--drain-sessions']))
                    stack.enter_context(patch.dict(upgrade.os.environ,{'BB_SERVER_URL':'http://127.0.0.1',
                                                                       'BB_POOL_UPDATE_ID':operation}))
                    stack.enter_context(patch('pool_session_pause.running_threads',fake.running))
                    stack.enter_context(patch.object(upgrade.time,'sleep',side_effect=tick))
                    stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
                    stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
                    self.assertEqual(upgrade.main(),1 if phase in ('uncertain','cleanup-error') else 20)
                    run.assert_not_called()
                self.assertIsNone(fake.lease)
                if phase != 'cleanup-error':
                    self.assertIsNone(fake.model_lease)
                self.assertEqual(any(c[:3]==('pool','maintenance','acquire-upgrade') for c in fake.calls),second)
                self.assertFalse(any('seal-upgrade' in c or 'stop' in c or 'attest-stopped' in c for c in fake.calls))
                receipt = json.loads((control/'progress.json').read_text())
                self.assertEqual(receipt['phase'], {'uncertain':'uncertain','cleanup-error':'models'}.get(phase,'cancelled'))
                log = next((Path(directory)/'backups').glob('*/update.log')).read_text()
                self.assertIn('"activeBB":' + str(int(not second)), log)
                self.assertFalse((control/'waiting').exists())

    def run_drain(self, *, legacy=False):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory) / 'plugins' / upgrade.PLUGIN
            data.mkdir(parents=True)
            (data / 'data.db').touch()
            fake = FakeBB()
            fake.threads['thread-a']['status'] = 'idle'
            native_checks = 0

            def bb(*args):
                nonlocal native_checks
                if args == ('status',):
                    return {'dataDir': directory}
                if args == ('pool', 'maintenance', 'status') and legacy:
                    return {'schemaVersion': 1, 'scope': 'all-model-clients', 'transportInFlight': 0, 'lease': None}
                if args == ('pool', 'native', 'status'):
                    native_checks += 1
                    state = 'active' if native_checks == 1 else 'queued'
                    return {'leases': [{'state': state}]}
                if args[:3] == ('pool', 'maintenance', 'acquire-upgrade'):
                    self.assertEqual(native_checks, 4)
                    self.assertIsNotNone(fake.lease)
                return fake(*args)

            def perform(args, *_rest):
                if args.check:
                    return 'PREFLIGHT_PASS'
                self.assertEqual(fake.model_lease.get('upgrade'), 'draining')
                return 'PASS'

            with patch.object(upgrade, 'bb', side_effect=bb), \
                 patch.object(upgrade, 'perform', side_effect=perform) as install, \
                 patch('pool_session_pause.running_threads', fake.running), \
                 patch('pool_session_pause.time.sleep'), \
                 patch.object(upgrade.sys, 'argv', ['upgrade', '--drain-sessions', '--drain-timeout', '2400']), \
                 patch.dict(upgrade.os.environ, {'BB_SERVER_URL': 'http://127.0.0.1'}), \
                 contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(upgrade.main(), int(legacy))
                self.assertEqual(install.call_count, 1 if legacy else 2)
            self.assertIsNone(fake.lease)
            self.assertIsNone(fake.model_lease)
            return fake.calls

    def test_drain_waits_for_warm_native_cleanup_without_stopping_or_replaying(self):
        calls = self.run_drain()
        self.assertTrue(any(c[:2] == ('pool-maintenance', 'acquire-drain') for c in calls))
        self.assertTrue(any(c[:3] == ('pool', 'maintenance', 'acquire-upgrade') for c in calls))
        self.assertFalse(any(c[:2] in [('thread', 'stop'), ('thread', 'tell')] for c in calls))

    def test_legacy_pool_is_refused_before_taking_a_hold(self):
        self.assertEqual(self.run_drain(legacy=True), [])



class WarmUpdateTests(unittest.TestCase):
    def simulate(self, fault=None, repeats=1, mixed=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = root / 'plugins' / upgrade.PLUGIN
            data.mkdir(parents=True)
            with contextlib.closing(upgrade.sqlite3.connect(data / 'data.db')) as db:
                db.execute('create table fixture(value text)')
            fake = FakeBB()
            fake.threads['thread-a'].update(status='idle', providerId='acp-agy',
                queuedMessageCount=0, activeBackgroundAgentCount=0, archivedAt=None, deletedAt=None,
                runtime={'displayStatus':'idle'})
            if mixed:
                fake.threads['thread-b'].update(status='active',providerId='acp-agy')
            calls = []
            target = ('1.0.1','b'*40)
            state = dict(accepting=True, inFlight=0, accounts=[], routing={}, enabledAccountCount=0)
            warm = dict(id='lease',sessionId='session',hostId='host',threadId='thread-a',
                        projectId='project-a',environmentId='env-a',executorId='executor',state='active')
            def bb(*args):
                nonlocal reads, released
                calls.append(args)
                if args == ('status',):
                    return {'dataDir':directory}
                if args == ('pool','status'):
                    return state
                if args[:2] == ('plugin','config'):
                    return {'values':{}}
                if args == ('pool','native','status'):
                    return {'leases':[] if released else [dict(id='lease',state='active')]}
                if args[:3] == ('pool','native','warm-status'):
                    self.assertEqual(fake.lease['owner'],fake.model_lease['owner'])
                    self.assertEqual(args[3],fake.lease['owner'])
                    reads += 1
                    if released:
                        return {'leases':[], 'verified':[] if fault=='no-proof' else ['lease']}
                    row = warm.copy()
                    if reads==2:
                        if fault=='foreign': fake.lease['owner']='foreign'
                        if fault=='model': fake.model_lease['owner']='foreign'
                        if fault=='binding': row['sessionId']='other'
                        if fault=='uncertain': row['state']='uncertain'
                        if fault=='active': fake.threads['thread-a']['status']='active'
                        if fault=='queued': fake.threads['thread-a']['queuedMessageCount']=1
                        if fault=='background': fake.threads['thread-a']['activeBackgroundAgentCount']=1
                    return {'leases':[row],'verified':[]}
                if args[:3] == ('thread','background-tasks','list') and reads==2:
                    if fault=='unknown-background': return {}
                    if fault=='command': return {'backgroundTasks':[{}]}
                if args[:3] == ('thread','stop','thread-a'):
                    self.assertEqual(fake.lease['owner'],fake.model_lease['owner'])
                    released=True
                if args[:3] == ('pool','maintenance','seal-upgrade'):
                    self.assertTrue(released)
                    fake.model_lease['upgrade']='sealed'
                return fake(*args)
            def run(*args, **kwargs):
                nonlocal updated
                self.assertEqual(args,('bb','plugin','update',upgrade.PLUGIN,'--yes'))
                self.assertEqual(fake.model_lease['upgrade'],'sealed')
                self.assertEqual(fake.lease['owner'],fake.model_lease['owner'])
                self.assertTrue(released)
                updated=True
            def backup(*args):
                if args[1].name=='preliminary':
                    self.assertIsNone(fake.lease)
                else:
                    self.assertEqual(fake.model_lease['upgrade'],'sealed')
                original(*args)
            original=upgrade.backup_state
            with contextlib.ExitStack() as stack:
                def mock(obj,key,**kwargs):
                    return stack.enter_context(patch.object(obj,key,**kwargs))
                mock(upgrade,'bb',side_effect=bb)
                mock(upgrade,'run',side_effect=run)
                mock(upgrade,'installed',side_effect=lambda:{'version':'1.0.1' if updated else '1.0.0'})
                mock(upgrade,'source_info',side_effect=lambda:{'history':[{'version':target[1] if updated else 'a'*40}]})
                release=mock(upgrade,'release_target',return_value=target)
                ci=mock(upgrade,'verify_ci')
                mock(upgrade,'verify_selection',side_effect=upgrade.UpgradeError('selection changed') if fault=='selection' else None)
                mock(upgrade,'backup_state',side_effect=backup)
                mock(upgrade.sys,'argv',new=['upgrade','--pause-sessions']+([] if mixed else ['--stop-warm-native']))
                mock(upgrade.time,'sleep',side_effect=AssertionError('unexpected wait'))
                stack.enter_context(patch('pool_session_pause.running_threads',fake.running))
                stack.enter_context(patch.dict(upgrade.os.environ,{'BB_SERVER_URL':'http://127.0.0.1'}))
                stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
                stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
                for _ in range(repeats):
                    reads=0
                    released=updated=False
                    self.assertEqual(upgrade.main(), int(bool(fault)))
                    self.assertEqual(updated, not fault)
                self.assertEqual(release.call_count,repeats)
                self.assertEqual(ci.call_count,repeats)
            runs=list((root/'backups').glob('*-upgrade-*/started'))
            self.assertEqual(len(runs),repeats)
            for marker in runs:
                folder=marker.parent
                self.assertEqual(folder.stat().st_mode & 0o777,0o700)
                self.assertTrue((folder/'inventory-before.json').exists())
                self.assertTrue((folder/'preliminary'/'data.db').exists())
                log=(folder/'update.log').read_text()
                self.assertRegex(log,r'critical window [0-9]+\.[0-9]s')
                if not fault:
                    self.assertRegex(log,r'bb plugin update [0-9]+\.[0-9]s')
            if fault not in ('selection','no-proof',None):
                self.assertFalse(any(c[:2]==('thread','stop') for c in calls))
            if mixed:
                self.assertEqual([c[2] for c in calls if c[:2]==('thread','stop')],['thread-b','thread-a'])
                self.assertEqual([c[2] for c in calls if c[:2]==('thread','tell')],['thread-b'])
            else:
                self.assertFalse(any(c[:2]==('thread','tell') for c in calls))
            self.assertEqual(calls.count(('pool-maintenance','status'))>=1,True)

    def test_previous_cli_requires_one_matched_release_with_stable_identity(self):
        for fault in (None, 'silent', 'attested', 'host', 'session', 'busy', 'other-event'):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as directory:
                fake = FakeBB()
                thread = fake.threads['thread-a']
                thread.update(status='idle', providerId='acp-agy', queuedMessageCount=0,
                              activeBackgroundAgentCount=0, archivedAt=None, deletedAt=None,
                              runtime={'displayStatus':'idle'}, environment={'hostId':'host','id':'env-a'})
                identity = dict(hostId='host', projectId='project-a', executorId='executor', accountId='account')
                lease = dict(identity, id='lease', kind='task', state='active')
                row = dict(hostId='host', leaseId='lease', executorId='executor', threadId=thread['id'],
                           sessionId='session', kind='task', phase='active')
                events = [dict(identity, event='active', at=i) for i in range(256)]
                stopped = False
                reads = 0

                def bb(*args):
                    nonlocal stopped, reads
                    if args == ('pool','native','status'):
                        reads += 1
                        if reads == 2:
                            if fault=='session': row['sessionId']='changed'
                            if fault=='host': thread['environment']['hostId']='other'
                            if fault=='busy': thread['queuedMessageCount']=1
                        return dict(leases=[] if stopped else [lease], events=events.copy())
                    if args == ('pool','native','leases'):
                        return {'accounts':[dict(accountId='account', leases=[] if stopped else [row])]}
                    if args[:2]==('thread','stop'):
                        stopped=True
                        if fault!='silent':
                            events.pop(0)
                            events.append(dict(identity, event='attested-stopped' if fault=='attested' else 'released'))
                            if fault=='other-event': events[-1]['projectId']='other'
                    return fake(*args)

                pause=SessionPause(Path(directory)/'sessions.json', bb, lambda _:None, running=fake.running,
                                   sleep=lambda _: (_ for _ in ()).throw(RuntimeError('unconfirmed')))
                pause.acquire_hold()
                pause.acquire_model_hold('acquire-upgrade')
                with patch('pool_session_pause.thread_environment',return_value=thread):
                    if fault:
                        with self.assertRaises(RuntimeError):
                            pause.stop_warm(legacy=True)
                    else:
                        pause.stop_warm(legacy=True)
                        self.assertEqual(pause.state['warmStops'][0]['action'],'released')
                self.assertEqual(stopped, fault not in ('host','session','busy'))
                self.assertFalse(any(c[:3]==('pool','native','warm-status') for c in fake.calls))
                self.assertEqual(pause.state['sessions'],[])

    def test_release_ci_is_the_tag_push_and_never_a_main_run(self):
        target = '1.0.1'
        sha = 'a'*40
        main = dict(head_branch='main',head_sha=sha,event='push',conclusion='success')
        tag = dict(main,head_branch=upgrade.PREFIX+'v'+target)
        for runs in ([main], [main,dict(tag,conclusion='failure'),tag], [dict(tag,event='pull_request')], [main,tag]):
            with patch.object(upgrade.urllib.request,'urlopen',return_value=io.StringIO(json.dumps({'workflow_runs':runs}))):
                if runs == [main,tag]:
                    upgrade.verify_ci(target,sha)
                else:
                    with self.assertRaises(upgrade.UpgradeError):
                        upgrade.verify_ci(target,sha)

    def test_management_batch_renews_after_update(self):
        with tempfile.TemporaryDirectory() as directory:
            key=Path(directory)/'fixture'
            key.write_text('POOL_MANAGEMENT_KEY='+'x'*43)
            key.chmod(0o600)
            def rpc(method,payload):
                return {'token':'temporary'} if method=='management.unlock' else None
            with patch.object(upgrade,'management_rpc',side_effect=rpc) as grants, \
                    patch.object(upgrade.subprocess,'run',return_value=upgrade.subprocess.CompletedProcess([],0,'{}')), \
                    upgrade.grant_batch():
                for _ in range(5):
                    upgrade.managed_pool(['status'],key)
                upgrade.revoke_batch()
                upgrade.managed_pool(['status'],key)
            self.assertEqual([c.args[0] for c in grants.call_args_list],['management.unlock','management.lock']*2)

    def test_active_then_separate_warm_session(self):
        self.simulate(mixed=True)

    def test_three_unique_warm_updates(self):
        self.simulate(repeats=3)

    def test_warm_races_and_missing_proof_fail_closed(self):
        for fault in ('foreign','model','binding','uncertain','active','queued','background','command','unknown-background','no-proof','selection'):
            with self.subTest(fault=fault):
                self.simulate(fault)


BB_STALLED = ('bb did not respond at http://127.0.0.1:38886 after 3 attempts (last window 4000ms) \u2014 '
              'it may be busy or temporarily unreachable.\n')


def cli_failure(stderr=BB_STALLED):
    """Build the error through the real CLI wrapper, so classification is tested too."""
    failed = upgrade.subprocess.CompletedProcess([], 1, '', stderr)
    with patch.object(upgrade.subprocess, 'run', return_value=failed):
        try:
            upgrade.run('bb', 'pool-maintenance')
        except upgrade.UpgradeError as error:
            return error


class StalledBB:
    """Virtual clock plus a BB server that answers nothing inside [start, end)."""
    def __init__(self, fake, match=lambda args: True, error=cli_failure):
        self.fake, self.match, self.error = fake, match, error
        self.now = 0
        self.start = self.end = 0
        self.failed = []
        self.sleeps = []

    def stall(self, seconds):
        self.start, self.end = self.now, self.now + seconds

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds

    def __call__(self, *args):
        if self.start <= self.now < self.end and self.match(args):
            self.failed.append(args)
            raise self.error()
        return self.fake(*args)


def http_error(code):
    error = urllib.error.HTTPError('http://127.0.0.1', code, 'synthetic', {}, None)
    error.close()
    return error


def is_dispatch(args):
    return args[0] == 'pool-maintenance'


def is_model(args):
    return args[:2] == ('pool', 'maintenance')


class TransientStallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'sessions.json'
        self.fake = FakeBB()
        self.fake.threads['thread-a']['status'] = 'idle'
        self.messages = []

    def make(self, **stall):
        server = StalledBB(self.fake, **stall)
        pause = SessionPause(self.path, server, self.messages.append, clock=lambda: server.now,
                             sleep=server.sleep, running=self.fake.running)
        return server, pause

    def receipt(self):
        return json.loads(self.path.read_text())

    def releases(self, match):
        return [c for c in self.fake.calls if match(c) and 'release' in c]

    def test_four_second_stall_does_not_abort_the_drain(self):
        server, pause = self.make()
        pause.acquire_hold()
        server.stall(4)
        pause.drain(lambda rows: True, 60)
        self.assertGreaterEqual(len(server.failed), 2)
        self.assertEqual(self.receipt()['phase'], 'drained')

    def test_every_drain_read_tolerates_a_transport_failure(self):
        for source in ('running', 'idle'):
            for error in (TimeoutError('timed out'), ConnectionRefusedError(), ConnectionResetError(),
                          urllib.error.URLError(TimeoutError('timed out')),
                          http_error(503),
                          upgrade.subprocess.TimeoutExpired('bb', 60),
                          json.JSONDecodeError('truncated', '{', 1), http.client.IncompleteRead(b'{')):
                with self.subTest(source=source, error=type(error).__name__):
                    server, pause = self.make()
                    pause.acquire_hold()
                    pending = [error]
                    def flaky(value):
                        if pending:
                            raise pending.pop()
                        return value
                    if source == 'running':
                        pause.running = lambda: flaky([])
                    pause.drain((lambda rows: flaky(True)) if source == 'idle' else (lambda rows: True), 60)
                    self.assertEqual(pause.state['phase'], 'drained')

    def test_stall_restarts_the_three_consecutive_idle_checks(self):
        server, pause = self.make()
        pause.acquire_hold()
        polls = []
        def idle(rows):
            polls.append(server.now)
            if len(polls) == 3:
                raise cli_failure()
            return True
        pause.drain(idle, 60)
        self.assertEqual(len(polls), 6)

    def test_separate_short_stalls_do_not_share_one_retry_budget(self):
        server, pause = self.make()
        pause.acquire_hold()
        polls = []
        def idle(rows):
            polls.append(1)
            if len(polls) < 20 and len(polls) % 2:
                raise cli_failure()
            return len(polls) >= 20
        pause.drain(idle, 600)
        self.assertEqual(pause.state['phase'], 'drained')

    def test_persistent_outage_ends_the_drain_after_a_finite_budget(self):
        server, pause = self.make()
        pause.acquire_hold()
        server.stall(10_000)
        with self.assertRaises(upgrade.UpgradeError):
            pause.drain(lambda rows: True, 2400)
        self.assertEqual(len(server.failed), 5)
        self.assertLessEqual(server.now, 15)

    def test_slow_timeouts_cannot_multiply_the_retry_window(self):
        for operation in ('drain', 'release'):
            with self.subTest(operation=operation):
                server, pause = self.make()
                pause.acquire_hold()
                attempts = []
                def slow(*args):
                    attempts.append(args)
                    server.now += 60
                    raise upgrade.subprocess.TimeoutExpired('bb', 60)
                pause.bb = slow
                with self.assertRaises(upgrade.subprocess.TimeoutExpired):
                    pause.drain(lambda rows: True, 2400) if operation == 'drain' else pause.release_hold()
                self.assertEqual(len(attempts), 2)

    def test_drain_deadline_still_wins_over_the_retry_budget(self):
        server, pause = self.make()
        pause.acquire_hold()
        server.stall(10_000)
        with self.assertRaisesRegex(RuntimeError, 'drain expired'):
            pause.drain(lambda rows: True, 2)
        self.assertEqual(server.now, 2)

    def test_guard_failures_and_refusals_abort_the_drain_without_a_retry(self):
        now = time.time() * 1000
        def lease(value):
            return lambda server: setattr(self.fake, 'lease', value)
        cases = {
            'missing': lease(None),
            'foreign': lease({'owner': 'foreign', 'expiresAt': now + 3_600_000}),
            'expiring': 'expiring',
            'uncertain': upgrade.UpgradeError('Native stop unconfirmed; update refused'),
            'refused': cli_failure('Management authorization required\n'),
            'http-403': cli_failure('Unexpected response from the plugin CLI endpoint (HTTP 403)\n'),
            'http-error-401': http_error(401),
            'key-file-lost': FileNotFoundError(),
            'schema': ValueError('Invalid complete running-session inventory'),
            'cancelled': upgrade.WaitCancelled(),
            'interrupt': KeyboardInterrupt(),
        }
        for name, fault in cases.items():
            with self.subTest(fault=name):
                server, pause = self.make()
                pause.acquire_hold()
                self.fake.calls.clear()
                if fault == 'expiring':
                    self.fake.lease['expiresAt'] = now + 60_000
                elif callable(fault):
                    fault(server)
                polls = []
                def idle(rows):
                    polls.append(1)
                    if isinstance(fault, BaseException):
                        raise fault
                    return True
                expected = type(fault) if isinstance(fault, BaseException) else RuntimeError
                with self.assertRaises(expected):
                    pause.drain(idle, 60)
                self.assertEqual(self.fake.calls, [('pool-maintenance', 'status')])
                self.assertEqual(len(polls), int(isinstance(fault, BaseException)))
                self.assertEqual(server.sleeps, [])

    def test_cancel_during_retry_backoff_stops_polling(self):
        server, pause = self.make()
        pause.acquire_hold()
        server.stall(4)
        def cancelled(_):
            raise upgrade.WaitCancelled()
        pause.sleep = cancelled
        with self.assertRaises(upgrade.WaitCancelled):
            pause.drain(lambda rows: True, 60)
        self.assertEqual(len(server.failed), 1)
        # Rollback backoff is not cancellable: the hold must not outlive the cancel.
        pause.release_hold()
        self.assertIsNone(self.fake.lease)
        self.assertEqual(self.receipt()['admission'], 'released')

    def test_release_survives_a_four_second_stall(self):
        for stalled in ('status', 'release'):
            for hold in ('dispatch', 'model'):
                with self.subTest(stalled=stalled, hold=hold):
                    match = is_dispatch if hold == 'dispatch' else is_model
                    server, pause = self.make(match=lambda args: match(args) and stalled in args)
                    pause.acquire_hold()
                    pause.acquire_model_hold('acquire-upgrade')
                    server.stall(4)
                    pause.release_model_hold()
                    pause.release_hold()
                    self.assertGreaterEqual(len(server.failed), 2)
                    self.assertIsNone(self.fake.lease)
                    self.assertIsNone(self.fake.model_lease)
                    receipt = self.receipt()
                    self.assertEqual((receipt['admission'], receipt['modelAdmission']), ('released', 'released'))
                    self.assertNotIn('releaseFailures', receipt)

    def test_release_applied_before_a_lost_response_is_confirmed_not_repeated(self):
        for hold, match in (('admission', is_dispatch), ('modelAdmission', is_model)):
            with self.subTest(hold=hold):
                server, pause = self.make()
                pause.acquire_hold()
                pause.acquire_model_hold()
                self.fake.calls.clear()
                lost = []
                def lossy(*args):
                    value = self.fake(*args)
                    if match(args) and 'release' in args and not lost:
                        lost.append(args)
                        raise cli_failure()
                    return value
                pause.bb = lossy
                pause.release_model_hold()
                pause.release_hold()
                self.assertEqual(len(self.releases(match)), 1)
                self.assertEqual(self.receipt()[hold], 'released')

    def test_ambiguous_acquire_is_rolled_back_by_operation_id(self):
        for hold, match in (('admission', is_dispatch), ('modelAdmission', is_model)):
            with self.subTest(hold=hold):
                server, pause = self.make()
                acquires = []
                def lossy(*args):
                    value = self.fake(*args)
                    if match(args) and any(a.startswith('acquire') for a in args):
                        acquires.append(args)
                        server.stall(4)
                        raise upgrade.subprocess.TimeoutExpired('bb', 60)
                    return value if not match(args) else server(*args)
                pause.bb = lossy
                with self.assertRaises(upgrade.subprocess.TimeoutExpired):
                    pause.acquire_hold() if hold == 'admission' else pause.acquire_model_hold()
                self.assertEqual(len(acquires), 1)
                lease = self.fake.lease if hold == 'admission' else self.fake.model_lease
                self.assertEqual(lease['owner'], self.receipt()['operationId'])
                self.assertEqual(self.receipt()[hold], 'acquire-intent')
                pause.release_model_hold()
                pause.release_hold()
                self.assertIsNone(self.fake.lease)
                self.assertIsNone(self.fake.model_lease)
                self.assertEqual(self.receipt()[hold], 'released')

    def test_acquire_still_being_persisted_cannot_outlive_the_rollback(self):
        # Status reads memory at once, while acquire and release share one writer
        # queue. Only a release is ordered after an acquire that is in progress.
        for hold, match in (('admission', is_dispatch), ('modelAdmission', is_model)):
            with self.subTest(hold=hold):
                server, pause = self.make()
                late = []
                def racing(*args):
                    if match(args) and any(a.startswith('acquire') for a in args):
                        late.append(args)
                        raise upgrade.subprocess.TimeoutExpired('bb', 60)
                    if match(args) and 'release' in args and late:
                        self.fake(*late.pop())
                    return self.fake(*args)
                pause.bb = racing
                with self.assertRaises(upgrade.subprocess.TimeoutExpired):
                    pause.acquire_hold() if hold == 'admission' else pause.acquire_model_hold()
                pause.release_hold()
                pause.release_model_hold()
                self.assertEqual(late, [])
                self.assertIsNone(self.fake.lease)
                self.assertIsNone(self.fake.model_lease)
                self.assertEqual(self.receipt()[hold], 'released')

    def test_foreign_lease_is_never_released_whatever_our_state(self):
        for state in ('acquire-intent', 'held'):
            with self.subTest(state=state):
                server, pause = self.make()
                pause.acquire_hold()
                pause.acquire_model_hold()
                pause.state.update(admission=state, modelAdmission=state)
                self.fake.lease['owner'] = self.fake.model_lease['owner'] = 'foreign'
                self.fake.calls.clear()
                pause.release_model_hold()
                pause.release_hold()
                self.assertEqual(self.releases(lambda args: True), [])
                self.assertEqual(self.fake.lease['owner'], 'foreign')
                self.assertEqual(self.fake.model_lease['owner'], 'foreign')
                self.assertEqual(self.receipt()['admission'], 'released')

    def test_malformed_or_unconfirmed_answers_never_count_as_released(self):
        good = {'schemaVersion': 1, 'scope': 'all-hosts-all-projects', 'lease': None}
        no_lease = {k: v for k, v in good.items() if k != 'lease'}
        answers = [None, [], {}, no_lease, {**good, 'schemaVersion': 2}, {**good, 'scope': 'all-model-clients'},
                   {**good, 'lease': {}}, {**good, 'lease': False}, {**good, 'lease': {'owner': 7}}]
        for stage in ('status', 'release'):
            for answer in answers + (['still-held'] if stage == 'release' else []):
                with self.subTest(stage=stage, answer=answer):
                    server, pause = self.make()
                    pause.acquire_hold()
                    def odd(*args):
                        if args[1] != stage:
                            return self.fake(*args)
                        return {**good, 'lease': self.fake.lease} if answer == 'still-held' else answer
                    pause.bb = odd
                    with self.assertRaises(RuntimeError):
                        pause.release_hold()
                    self.assertEqual(self.receipt()['admission'], 'held')
                    self.assertEqual(server.sleeps, [])

    def test_refused_release_is_not_repeated(self):
        server, pause = self.make(match=lambda args: 'release' in args,
                                  error=lambda: cli_failure('Cannot release another operation pause\n'))
        pause.acquire_hold()
        server.stall(10_000)
        with self.assertRaises(upgrade.UpgradeError):
            pause.release_hold()
        self.assertEqual(len(server.failed), 1)
        self.assertEqual(server.sleeps, [])

    def test_exhausted_release_keeps_a_recoverable_receipt(self):
        server, pause = self.make()
        pause.acquire_hold()
        pause.acquire_model_hold()
        owner = pause.state['operationId']
        server.stall(10_000)
        for release in (pause.release_model_hold, pause.release_hold):
            with self.assertRaises(upgrade.UpgradeError):
                release()
        self.assertEqual(len(server.failed), 10)
        self.assertLessEqual(server.now, 30)
        receipt = self.receipt()
        self.assertEqual(receipt['operationId'], owner)
        self.assertEqual((receipt['admission'], receipt['modelAdmission']), ('held', 'held'))
        for hold in ('admission', 'modelAdmission'):
            self.assertEqual(receipt['releaseFailures'][hold]['attempts'], 5)
            self.assertIn('UpgradeError', receipt['releaseFailures'][hold]['error'])
        self.assertEqual(len([m for m in self.messages if '--resume-sessions' in m]), 2)

        # The next stall is short: recovery rides it out and clears the diagnostics.
        server.stall(4)
        recovered = SessionPause(self.path, server, self.messages.append, clock=lambda: server.now,
                                 sleep=server.sleep, running=self.fake.running)
        recovered.recover()
        self.assertIsNone(self.fake.lease)
        self.assertIsNone(self.fake.model_lease)
        receipt = self.receipt()
        self.assertEqual((receipt['admission'], receipt['modelAdmission']), ('released', 'released'))
        self.assertNotIn('releaseFailures', receipt)

    def test_recovery_with_a_dead_pool_still_releases_the_dispatch_hold(self):
        server, pause = self.make(match=is_model)
        pause.acquire_hold()
        pause.acquire_model_hold()
        server.stall(10_000)
        with self.assertRaises(upgrade.UpgradeError):
            pause.recover()
        self.assertIsNone(self.fake.lease)
        self.assertIsNotNone(self.fake.model_lease)
        self.assertEqual(self.receipt()['admission'], 'released')
        self.assertEqual(self.receipt()['modelAdmission'], 'held')


class TransientMainTests(unittest.TestCase):
    """The drain operation from main(), with BB failing at chosen commands."""
    operation = '11111111-1111-4111-8111-111111111111'

    def drain(self, directory, fake, broken, *, cancel=False, argv=('--drain-sessions',)):
        data = Path(directory) / 'plugins' / upgrade.PLUGIN
        control = data / 'updates' / self.operation
        control.mkdir(parents=True, mode=0o700, exist_ok=True)
        (data / 'data.db').touch()

        def bb(*args):
            if args == ('status',):
                return {'dataDir': directory}
            if args == ('pool', 'native', 'drain-status'):
                return {'leases': []}
            broken(args)
            return fake(*args)

        def tick(_):
            if cancel and (control / 'waiting').exists():
                (control / 'waiting').rename(control / 'cancel')

        output = io.StringIO()
        with contextlib.ExitStack() as stack:
            for name, value in {'__file__': str(control / 'upgrade_pool.py'), 'bb': bb,
                                'perform': lambda args, *_: 'PREFLIGHT_PASS' if args.check else 'PASS'}.items():
                stack.enter_context(patch.object(upgrade, name, value))
            stack.enter_context(patch.object(upgrade.sys, 'argv', ['upgrade', *argv]))
            stack.enter_context(patch.dict(upgrade.os.environ, {
                'BB_SERVER_URL': 'http://127.0.0.1', 'BB_POOL_UPDATE_ID': self.operation}))
            stack.enter_context(patch('pool_session_pause.running_threads', fake.running))
            stack.enter_context(patch.object(upgrade.time, 'sleep', side_effect=tick))
            stack.enter_context(contextlib.redirect_stdout(output))
            stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
            code = upgrade.main()
        runs = [json.loads(p.read_text()) for p in (Path(directory) / 'backups').glob('*/sessions.json')]
        return code, runs, output.getvalue()

    def fail_first(self, count, match):
        failures = []
        def broken(args):
            if match(args) and len(failures) < count:
                failures.append(args)
                raise cli_failure()
        return failures, broken

    def test_cancelled_drain_rides_out_a_stall_while_releasing(self):
        # Cancellation makes the operation's own sleep raise. Cleanup must not use it.
        fake = FakeBB()
        cancelled = []
        failures = []
        def broken(args):
            if is_dispatch(args) and 'status' in args and cancelled and len(failures) < 3:
                failures.append(args)
                raise cli_failure()
        with tempfile.TemporaryDirectory() as directory:
            original = upgrade.UpdateWait.close
            def close(progress):
                cancelled.append(1)
                original(progress)
            with patch.object(upgrade.UpdateWait, 'close', close):
                code, runs, _ = self.drain(directory, fake, broken, cancel=True)
        self.assertEqual(code, upgrade.CANCELLED_EXIT)
        self.assertEqual(len(failures), 3)
        self.assertIsNone(fake.lease)
        self.assertEqual(runs[0]['admission'], 'released')

    def test_failed_cleanup_is_never_reported_as_cancelled(self):
        fake = FakeBB()
        with tempfile.TemporaryDirectory() as directory:
            _, broken = self.fail_first(10_000, lambda args: 'release' in args)
            code, runs, _ = self.drain(directory, fake, broken, cancel=True)
        self.assertEqual(code, 1)
        self.assertEqual(runs[0]['admission'], 'held')

    def test_cancelled_requires_a_confirmed_release_of_each_hold(self):
        for hold in ('admission', 'modelAdmission'):
            with self.subTest(hold=hold), tempfile.TemporaryDirectory() as directory:
                def unconfirmed(pause):
                    pause.state.update(admission='released', modelAdmission='released')
                    pause.state[hold] = 'held'
                with patch.object(SessionPause, 'release_hold', unconfirmed):
                    code, _, _ = self.drain(directory, FakeBB(), lambda args: None, cancel=True)
                self.assertEqual(code, 1)

    def test_stall_inside_the_drain_still_reaches_the_update(self):
        fake = FakeBB()
        fake.threads['thread-a']['status'] = 'idle'
        with tempfile.TemporaryDirectory() as directory:
            failures, broken = self.fail_first(3, lambda args: is_dispatch(args) and 'status' in args)
            code, runs, _ = self.drain(directory, fake, broken)
        self.assertEqual(code, 0)
        self.assertEqual(len(failures), 3)
        self.assertEqual((runs[0]['admission'], runs[0]['modelAdmission']), ('released', 'released'))
        self.assertIsNone(fake.lease)

    def test_outage_attempts_both_releases_and_the_receipt_recovers_them(self):
        fake = FakeBB()
        fake.threads['thread-a']['status'] = 'idle'
        attempts = []
        def broken(args):
            # BB dies as soon as the model hold has been taken.
            if fake.model_lease and not healthy:
                attempts.append(args)
                raise cli_failure()
        healthy = []
        with tempfile.TemporaryDirectory() as directory:
            code, runs, output = self.drain(directory, fake, broken)
            self.assertEqual(code, 1)
            self.assertEqual(len([a for a in attempts if is_model(a)]), 5)
            self.assertEqual(len([a for a in attempts if is_dispatch(a)]), 5)
            self.assertEqual(set(runs[0]['releaseFailures']), {'admission', 'modelAdmission'})
            self.assertEqual(runs[0]['operationId'], fake.lease['owner'])
            healthy.append(1)
            receipt = next((Path(directory) / 'backups').glob('*/sessions.json'))
            code, runs, _ = self.drain(directory, fake, broken, argv=('--resume-sessions', str(receipt)))
            self.assertEqual(code, 0)
        self.assertIsNone(fake.lease)
        self.assertIsNone(fake.model_lease)

    def test_first_failure_is_logged_even_when_the_release_fails_too(self):
        fake = FakeBB()
        with tempfile.TemporaryDirectory() as directory:
            def broken(args):
                if args == ('pool', 'status'):
                    raise upgrade.UpgradeError('synthetic primary refusal')
                if 'release' in args:
                    raise cli_failure()
            code, _, output = self.drain(directory, fake, broken)
        self.assertEqual(code, 1)
        self.assertIn('Update failed before recovery: synthetic primary refusal', output)
        self.assertIn('hold release failed', output)


if __name__ == '__main__':
    unittest.main()
