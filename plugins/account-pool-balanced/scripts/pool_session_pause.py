"""Durable stop/update/continue orchestration through supported BB commands."""
import http.client
import json
import math
import os
from pathlib import Path
import subprocess
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request


MAX_RESUME_ATTEMPTS = 2
RESUME_OBSERVATIONS = 4
RETRY_DELAYS = (1, 2, 4, 5)  # Five attempts; the waits alone outlast a 10-second stall.
RETRY_WINDOW = 30  # No new attempt this long after the first failure, however slow the calls are.
TRANSIENT_HTTP = (429, 502, 503, 504)


def transient_error(error):
    """True only for a lost or unavailable transport. Refusals and failed guards are final."""
    if isinstance(error, urllib.error.HTTPError):
        return error.code in TRANSIENT_HTTP
    if isinstance(error, urllib.error.URLError):
        error = error.reason
    return getattr(error, 'transient', False) is True or isinstance(error, (
        ConnectionError, TimeoutError, subprocess.TimeoutExpired,
        json.JSONDecodeError, http.client.IncompleteRead))


class RetryBudget:
    """Bounds consecutive transient failures of commands that are safe to repeat."""
    def __init__(self, clock):
        self.clock = clock
        self.reset()

    def reset(self):
        self.failures = 0
        self.since = None

    def delay(self, error):
        """Seconds to wait before another attempt, or None when the error is final."""
        self.failures += 1
        now = self.clock()
        if self.since is None:
            self.since = now
        if (not transient_error(error) or self.failures > len(RETRY_DELAYS)
                or now - self.since >= RETRY_WINDOW):
            return None
        return RETRY_DELAYS[self.failures - 1]


def local_threads(suffix):
    base = os.environ.get('BB_SERVER_URL', 'http://127.0.0.1:38886')
    parsed = urllib.parse.urlsplit(base)
    if (parsed.scheme != 'http' or parsed.hostname not in ('localhost', '127.0.0.1', '::1')
            or parsed.username or parsed.password or parsed.query or parsed.fragment
            or parsed.path not in ('', '/')):
        raise ValueError('Session maintenance requires a local BB server connection')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(base.rstrip('/') + '/api/v1/threads/' + suffix, timeout=30) as response:
        return json.load(response)


def thread_environment(thread_id):
    return local_threads(urllib.parse.quote(thread_id, safe='') + '?include=environment')


def running_threads():
    """Public SDK threads.listRunning endpoint: unpaginated, includes hidden work."""
    rows = local_threads('running')
    if (not isinstance(rows, list) or any(not isinstance(row, dict)
            or not isinstance(row.get('id'), str) or not row['id'] for row in rows)
            or len({row['id'] for row in rows}) != len(rows)):
        raise ValueError('Invalid complete running-session inventory')
    return rows


class SessionPause:
    def __init__(self, path, bb, say, *, clock=time.monotonic, sleep=None, running=None):
        self.path = Path(path)
        self.bb = bb
        self.say = say
        self.clock = clock
        self.sleep = sleep or time.sleep
        # Callers may make self.sleep cancellable. Rollback runs after a cancel
        # and must still wait out a stall, so its backoff never uses that hook.
        self.cleanup_sleep = self.sleep
        self.running = running or running_threads
        self.state = {'schemaVersion': 1, 'operationId': str(uuid.uuid4()),
                      'phase': 'snapshot', 'sessions': []}

    def save(self):
        temporary = self.path.with_suffix('.tmp')
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as stream:
            json.dump(self.state, stream, indent=2)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, self.path)
        directory = os.open(self.path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    @staticmethod
    def identity(thread):
        keys = ('id', 'projectId', 'environmentId', 'providerId', 'updatedAt', 'status')
        if any(key not in thread for key in keys):
            raise ValueError('Incomplete session metadata; nothing stopped')
        result = {key: thread[key] for key in keys}
        result['queuedMessageCount'] = thread.get('queuedMessageCount', 0)
        return result

    def show(self, thread_id):
        return self.identity(self.bb('thread', 'show', thread_id)['thread'])

    def acquire_hold(self, *, drain_timeout=0):
        self.state['admission'] = 'acquire-intent'
        self.save()
        command = 'acquire-drain' if drain_timeout > 600 else 'acquire'
        value = self.bb('pool-maintenance', command, '--owner', self.state['operationId'])
        verify_hold(value, self.state['operationId'], minimum_ms=(drain_timeout + 900) * 1000)
        self.state['admission'] = 'held'
        self.save()

    def release_hold(self):
        self.release_owned('admission', ('pool-maintenance',), 'all-hosts-all-projects')

    def release_owned(self, key, command, scope):
        """Release only this operation's hold. Status and an owner-scoped release are repeatable."""
        if key not in self.state:
            return
        owner = self.state['operationId']
        budget = RetryBudget(self.clock)
        while True:
            try:
                lease = maintenance_lease(self.bb(*command, 'status'), scope)
                # An unanswered acquire may still be in the server's write queue, where
                # status cannot see it. A release is ordered after it in that queue.
                pending = lease is None and self.state[key] == 'acquire-intent'
                if pending or (lease is not None and lease['owner'] == owner):
                    result = self.bb(*command, 'release', '--owner', owner)
                    if maintenance_lease(result, scope) is not None:
                        raise RuntimeError('Maintenance release unconfirmed')
                break
            except Exception as error:
                delay = budget.delay(error)
                if delay is None:
                    self.state.setdefault('releaseFailures', {})[key] = {
                        'attempts': budget.failures, 'error': f'{type(error).__name__}: {error}'}
                    self.save()
                    self.say(f'{" ".join(command)}: hold release failed after {budget.failures} attempt(s). '
                             f'Recover with --resume-sessions {self.path}')
                    raise
            self.cleanup_sleep(delay)
        # Confirmed by the server: this operation no longer holds anything here.
        self.state[key] = 'released'
        failures = self.state.get('releaseFailures', {})
        failures.pop(key, None)
        if not failures:
            self.state.pop('releaseFailures', None)
        self.save()

    def acquire_model_hold(self, action='acquire'):
        self.state['modelAdmission'] = 'acquire-intent'
        self.save()
        value = self.bb('pool', 'maintenance', action, '--owner', self.state['operationId'])
        verify_model_hold(value, self.state['operationId'])
        self.state['modelAdmission'] = 'held'
        self.save()
        if action == 'acquire-upgrade' and value['lease'].get('upgrade') != 'draining':
            raise RuntimeError('Upgrade model admission unavailable; update refused')
        self.say('New model clients paused, including external automation workers.')

    def interrupt_model_requests(self):
        value = self.bb('pool', 'maintenance', 'interrupt', '--owner', self.state['operationId'])
        verify_model_hold(value, self.state['operationId'])

    def release_model_hold(self):
        self.release_owned('modelAdmission', ('pool', 'maintenance'), 'all-model-clients')

    def drain(self, idle, deadline_seconds=600, *, deadline=None):
        """Hold dispatch, wait for natural completion; never stop or continue turns."""
        self.state['mode'] = 'graceful'
        self.state['phase'] = 'draining'
        self.save()
        if deadline is None:
            deadline = self.clock() + deadline_seconds
        next_report = self.clock()
        stable = 0
        budget = RetryBudget(self.clock)
        failure = None
        while self.clock() < deadline:
            try:
                # Reads only, so a failed poll can be repeated. Every repeat checks the hold again.
                verify_hold(self.bb('pool-maintenance', 'status'), self.state['operationId'])
                rows = self.running()
                native_idle = idle(rows)  # uncertain stops must surface even during a BB turn
            except Exception as error:
                delay = budget.delay(error)
                if delay is None:
                    raise
                failure = error
                stable = 0
                self.say(f'BB did not answer a drain check ({type(error).__name__}); retrying.')
                self.sleep(max(0, min(delay, deadline - self.clock())))
                continue
            budget.reset()
            failure = None
            stable = stable + 1 if not rows and native_idle else 0
            now = self.clock()
            if now >= deadline:
                break
            if stable == 3:
                self.state['phase'] = 'drained'
                self.save()
                return
            if now >= next_report:
                self.say(f'Waiting for existing work and warm runtimes to finish ({len(rows)} running BB sessions).')
                next_report = now + 60
            self.sleep(min(3, deadline - now))
        raise RuntimeError('Natural session drain expired; no sessions interrupted, nothing updated') from failure

    def warm_status(self, legacy):
        if not legacy:
            return self.bb('pool', 'native', 'warm-status', self.state['operationId'])
        # The previous CLI exposes execution and caller identities separately.
        # Its event log lacks lease IDs, so only a single isolated task can
        # provide unambiguous release evidence under continuous admission holds.
        status = self.bb('pool', 'native', 'status')
        summary = self.bb('pool', 'native', 'leases')
        leases = status['leases']
        rows = [(a['accountId'], row) for a in summary['accounts'] for row in a.get('leases', [])]
        if len(leases) != len(rows) or len(rows) > 1:
            raise RuntimeError('Legacy native binding unavailable or ambiguous')
        events = status['events']
        if not isinstance(events, list):
            raise RuntimeError('Native event history unavailable')
        if not rows:
            verified = []
            if self.legacy_snapshot:
                before, identity, lease_id = self.legacy_snapshot
                # The ring may drop its oldest row on append. Demand one
                # new release and exact overlap with the original history.
                if (before and events and events != before and events[:-1] == before[-255:] and
                        events[-1].get('event') == 'released' and
                        all(events[-1].get(k) == v for k, v in identity.items())):
                    verified.append(lease_id)
            return {'leases': [], 'verified': verified}
        account, row = rows[0]
        lease = leases[0]
        identity = {k: lease[k] for k in ('accountId', 'projectId', 'executorId', 'hostId')}
        if (lease['state'] != 'active' or row['phase'] != 'active' or
                lease['kind'] != 'task' or row['kind'] != 'task' or account != identity['accountId'] or
                row['leaseId'] != lease['id'] or row['hostId'] != identity['hostId'] or
                row['executorId'] != identity['executorId'] or not events or len(events) > 256):
            raise RuntimeError('Legacy native identity mismatch')
        matching = [e for e in events if all(e.get(k) == v for k,v in identity.items())]
        if not matching or matching[-1].get('event') != 'active':
            raise RuntimeError('No matching activation in native history')
        snapshot = (events, identity, lease['id'])
        if self.legacy_snapshot and self.legacy_snapshot != snapshot:
            raise RuntimeError('Legacy execution changed')
        self.legacy_snapshot = snapshot
        thread = thread_environment(row['threadId'])
        if (thread['id'] != row['threadId'] or thread['environment']['hostId'] != row['hostId'] or
                thread['environment']['id'] != thread['environmentId']):
            raise RuntimeError('Native host changed')
        return {'leases': [dict(identity, id=lease['id'], threadId=row['threadId'],
                                sessionId=row['sessionId'], state='active',
                                environmentId=thread['environmentId'])], 'verified': []}

    def warm_thread(self, row):
        if (row.get('state') != 'active' or not all(isinstance(row.get(k), str) and row[k]
                for k in ('id', 'hostId', 'executorId', 'threadId', 'projectId', 'environmentId', 'sessionId'))):
            raise RuntimeError('Incomplete native binding')
        tasks = self.bb('thread', 'background-tasks', 'list', row['threadId'])
        if tasks.get('backgroundTasks') != []:
            raise RuntimeError('Native background activity present or unavailable')
        thread = self.bb('thread', 'show', row['threadId'])['thread']
        if (thread['id'] != row['threadId'] or thread['providerId'] != 'acp-agy' or
                thread['projectId'] != row['projectId'] or thread['environmentId'] != row['environmentId'] or
                thread['archivedAt'] is not None or thread['deletedAt'] is not None or
                thread['status'] != 'idle' or thread['runtime']['displayStatus'] != 'idle' or
                type(thread['updatedAt']) not in (int, float) or not math.isfinite(thread['updatedAt']) or
                any(type(thread[k]) is not int or thread[k] != 0
                    for k in ('queuedMessageCount', 'activeBackgroundAgentCount')) or
                ('activeBackgroundCommandCount' in thread and thread['activeBackgroundCommandCount'] != 0)):
            raise RuntimeError('Native thread busy or changed')
        return self.identity(thread)

    def verify_warm_holds(self):
        owner = self.state['operationId']
        model = self.bb('pool', 'maintenance', 'status')
        verify_model_hold(model, owner)
        if model['lease'].get('upgrade') != 'draining':
            raise RuntimeError('Native admission changed')
        verify_hold(self.bb('pool-maintenance', 'status'), owner)

    def stop_warm(self, *, legacy=False):
        self.legacy_snapshot = None
        self.verify_warm_holds()
        if self.running():
            raise RuntimeError('Active work prevents idle-only maintenance')
        initial = self.warm_status(legacy)['leases']
        if not isinstance(initial, list) or len(initial)>128:
            raise RuntimeError('Missing warm session inventory')
        stopped = {entry['before']['id'] for entry in self.state['sessions']}
        if any(row.get('threadId') in stopped for row in initial):
            raise RuntimeError('Active session binding still present after stop')
        snapshots = [self.warm_thread(row) for row in initial]
        if len({r['threadId'] for r in initial}) != len(initial):
            raise RuntimeError('Ambiguous native session')
        self.state['warmStops'] = []
        self.save()
        deadline = self.clock() + 30
        for index, row in enumerate(initial):
            status = self.warm_status(legacy)
            if status['leases'] != initial[index:] or self.running():
                raise RuntimeError('Native inventory changed')
            entry = {'leaseId': row['id'], 'threadId': row['threadId'], 'action': 'stop-intent'}
            self.state['warmStops'].append(entry)
            self.save()
            self.verify_warm_holds()
            if self.warm_thread(row) != snapshots[index] or self.clock() >= deadline:
                raise RuntimeError('Warm stop no longer safe')
            self.bb('thread', 'stop', row['threadId'])
            while True:
                status = self.warm_status(legacy)
                if self.clock() >= deadline or self.running():
                    raise RuntimeError('Native release not confirmed')
                verified = status['verified']
                if not isinstance(verified, list):
                    raise RuntimeError('Missing native stop proof')
                if status['leases'] == initial[index+1:] and row['id'] in verified:
                    self.warm_thread(row)
                    self.verify_warm_holds()
                    entry['action'] = 'released'
                    self.save()
                    break
                if status['leases'] not in (initial[index:], initial[index+1:]):
                    raise RuntimeError('Native release identity changed')
                self.sleep(0.25)

    def stop(self):
        # The CLI thread list is paginated; never use it as a complete inventory.
        rows = self.running()
        threads = [self.show(row['id']) for row in rows]
        for thread in threads:
            if thread.get('status') in ('active', 'starting') and not thread.get('archivedAt'):
                snapshot = self.identity(thread)
                if not all(snapshot.get(key) is not None for key in
                           ('id', 'projectId', 'providerId', 'updatedAt')):
                    raise ValueError('Incomplete active session metadata; nothing stopped')
                self.state['sessions'].append({'before': snapshot, 'action': 'pending'})
        self.save()
        self.say(f"Stopping {len(self.state['sessions'])} active sessions across all hosts; history retained.")
        self.state['phase'] = 'stopping'
        self.save()
        for entry in self.state['sessions']:
            thread_id = entry['before']['id']
            current = self.show(thread_id)
            ignored = {'queuedMessageCount'}
            if self.state.get('admission') == 'held':
                verify_hold(self.bb('pool-maintenance', 'status'), self.state['operationId'])
                # Held messages may touch bookkeeping, but cannot admit a new turn.
                # Actual execution identity/status must still match the snapshot.
                ignored.add('updatedAt')
            execution = lambda value: {k: v for k, v in value.items() if k not in ignored}
            if execution(current) != execution(entry['before']):
                entry['action'] = 'changed-before-stop'
                self.save()
                continue
            entry['action'] = 'stop-intent'
            self.save()
            self.bb('thread', 'stop', thread_id)
            entry['action'] = 'stop-returned'
            self.save()
            deadline = self.clock() + 60
            while True:
                stopped = self.show(thread_id)
                if any(stopped[key] != entry['before'][key] for key in
                       ('id', 'projectId', 'environmentId', 'providerId')):
                    entry['action'] = 'changed-during-stop'
                    self.save()
                    break
                if stopped['status'] == 'idle':
                    entry['stopped'] = stopped
                    entry['action'] = 'stopped'
                    self.save()
                    break
                if stopped['status'] not in ('active', 'starting', 'stopping') or self.clock() >= deadline:
                    raise RuntimeError('Session stop did not settle; inspect operation receipt')
                self.sleep(1)
        self.state['phase'] = 'stopped'
        self.save()

    def observe_resume(self, stopped, *, settle=False, accept_running=False):
        for observation in range(RESUME_OBSERVATIONS if settle else 1):
            if observation:
                self.sleep(1)
            current = self.show(stopped['id'])
            if any(current[key] != stopped[key] for key in ('id', 'projectId', 'environmentId', 'providerId')):
                return 'changed-after-stop'
            if (settle or accept_running) and (current['status'] in ('starting', 'active') or current['queuedMessageCount']):
                return 'resumed'
            if current != stopped:
                return 'changed-after-stop'
        return 'unchanged'

    def resume_session(self, entry, *, admission_released=False):
        stopped = self.identity(entry['stopped'])
        attempts = entry.get('resumeAttempts', int(entry['action'] == 'resume-intent'))
        outcome = self.observe_resume(stopped, settle=attempts > 0, accept_running=admission_released)
        if outcome != 'unchanged':
            return outcome
        if stopped['queuedMessageCount']:
            return 'queued-work-preserved'

        while attempts < MAX_RESUME_ATTEMPTS:
            attempts += 1
            entry.update(action='resume-intent', resumeAttempts=attempts)
            self.save()
            try:
                self.bb('thread', 'tell', stopped['id'],
                        'Please continue the interrupted task.', '--mode', 'auto')
            except Exception:
                # The command may have reached BB despite a missing response.
                # Observe before deciding whether another send is safe.
                pass
            outcome = self.observe_resume(stopped, settle=True)
            if outcome != 'unchanged':
                return outcome
        return 'resume-unconfirmed'

    def resume(self, *, admission_released=False):
        self.state['phase'] = 'resuming'
        self.save()
        uncertain = {'stop-intent', 'stop-returned', 'resume-intent', 'resume-unconfirmed'}
        skipped = {'changed-after-stop', 'changed-during-stop'}
        for entry in self.state['sessions']:
            if entry['action'] not in ('stopped', 'resume-intent'):
                continue
            try:
                entry['action'] = self.resume_session(entry, admission_released=admission_released)
            except Exception:
                # Could not verify the current thread. Keep the intent for recovery.
                pass
            self.save()
        unresolved = [
            {'id': entry['before']['id'], 'reason': entry['action']}
            for entry in self.state['sessions'] if entry['action'] in uncertain | skipped | {'stopped'}
        ]
        self.state['uncontinuedThreads'] = unresolved
        failures = any(item['reason'] not in skipped for item in unresolved)
        self.state['phase'] = 'needs-inspection' if failures else 'finished'
        self.save()
        self.say(f'Session continuation: {self.state["phase"]}. Receipt: {self.path}')
        self.say('Uncontinued threads: ' + json.dumps(unresolved))
        if failures:
            raise RuntimeError('Some session command outcomes are uncertain; inspect receipt')

    def recover(self):
        self.state = json.loads(self.path.read_text())
        if self.state.get('schemaVersion') != 1 or not isinstance(self.state.get('sessions'), list):
            raise ValueError('Unsupported session operation receipt')
        try:
            self.release_model_hold()
        finally:
            try:
                self.resume()
            finally:
                self.release_hold()


def maintenance_lease(value, scope):
    """The current lease or None. Anything but a well-formed answer proves nothing."""
    lease = value.get('lease', False) if isinstance(value, dict) else False
    if (lease is False or value.get('schemaVersion') != 1 or value.get('scope') != scope
            or (lease is not None and not (isinstance(lease, dict) and isinstance(lease.get('owner'), str)))):
        raise RuntimeError('Invalid maintenance status; hold release unconfirmed')
    return lease


def verify_hold(value, owner, now=None, *, minimum_ms=900_000):
    now = time.time() * 1000 if now is None else now
    lease = value.get('lease') if isinstance(value, dict) else None
    if (not isinstance(value, dict) or value.get('schemaVersion') != 1 or value.get('scope') != 'all-hosts-all-projects'
            or not isinstance(lease, dict) or lease.get('owner') != owner
            or type(lease.get('expiresAt')) not in (int, float)
            or not math.isfinite(lease['expiresAt'])
            or lease['expiresAt'] - now < minimum_ms):
        raise RuntimeError('Maintenance dispatch pause is missing, foreign or expiring; update refused')


def verify_model_hold(value, owner, now=None):
    # Reuse the strict owner and remaining-time validation with a distinct scope.
    if (not isinstance(value, dict) or value.get('scope') != 'all-model-clients'
            or type(value.get('transportInFlight')) is not int or value['transportInFlight'] < 0):
        raise RuntimeError('All-client model pause is unavailable; nothing updated')
    verify_hold({**value, 'scope': 'all-hosts-all-projects'}, owner, now=now)
