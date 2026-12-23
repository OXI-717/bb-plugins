#!/usr/bin/env python3
"""Safely update an installed local BB account pool via supported management interfaces."""
import argparse
import contextlib
import datetime
import fcntl
import json
import math
import os
from pathlib import Path
import re
import select
import shutil
import sqlite3
import subprocess
import sys
import time
import tempfile
import traceback
import urllib.parse
import urllib.request

PLUGIN = 'account-pool-balanced'
REPO = 'https://github.com/OXI-717/bb-plugins.git'
PREFIX = PLUGIN + '/'
VERSION = re.compile(r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)')
MANAGEMENT_KEY_FILE = None
MANAGEMENT_GRANT_FILE = None
GRANT_BATCH = None


class UpgradeError(Exception):
    def __init__(self, message, detail=None, *, transient=False):
        super().__init__(message)
        self.detail = detail
        self.transient = transient


# Only the BB CLI's own transport reports, never the text of a command's refusal.
CLI_TRANSPORT_FAILURE = re.compile(
    r'^(?:Error: )?(?:bb did not respond at |bb is not running at |fetch failed$'
    r'|BB request timed out after |Cannot connect to BB server\.'
    r'|Unexpected response from the plugin CLI endpoint \(HTTP (?:429|502|503|504)\)$)', re.MULTILINE)


def cli_unavailable(stderr):
    return bool(CLI_TRANSPORT_FAILURE.search(stderr or ''))


def version(value):
    if not VERSION.fullmatch(value):
        raise UpgradeError('Expected a stable X.Y.Z version')
    return tuple(map(int, value.split('.')))


def compatible(candidate, requested):
    mode = requested[:1] if requested[:1] in ('^', '~') else ''
    base = version(requested[1:] if mode else requested)
    value = version(candidate)
    if not mode:
        return value == base
    if mode == '~':
        ceiling = (base[0], base[1] + 1, 0)
    elif base[0]:
        ceiling = (base[0] + 1, 0, 0)
    elif base[1]:
        ceiling = (0, base[1] + 1, 0)
    else:
        ceiling = (0, 0, base[2] + 1)
    return base <= value < ceiling


def parse_tags(text, requested):
    tags = {}
    peeled = {}
    for line in text.splitlines():
        sha, ref = line.split()
        if not re.fullmatch(r'[a-f0-9]{40}', sha):
            raise UpgradeError('Invalid release commit')
        match = re.fullmatch(r'refs/tags/' + re.escape(PREFIX) + r'v(\d+\.\d+\.\d+)(\^\{\})?', ref)
        if match and compatible(match[1], requested):
            (peeled if match[2] else tags)[match[1]] = sha
    if not tags:
        raise UpgradeError('No stable release matches the installed source range')
    target = max(tags, key=version)
    return target, peeled.get(target, tags[target])


def run(*args, timeout=60):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        # Never echo provider output or account data into a shared terminal.
        raise UpgradeError(f'{args[0]} {args[1]} failed (exit {result.returncode})', result.stderr[-16000:],
                           transient=cli_unavailable(result.stderr))
    return result.stdout


def bb(*args):
    if args and args[0] == 'pool' and MANAGEMENT_GRANT_FILE is not None:
        fd = os.open(MANAGEMENT_GRANT_FILE, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd) as stream:
            stat = os.fstat(stream.fileno())
            if stat.st_mode & 0o077 or stat.st_size > 4096:
                raise UpgradeError('Unsafe management grant file')
            grant = json.load(stream)
        token = grant.get('token')
        if not isinstance(token, str) or not token:
            raise UpgradeError('Invalid operator-issued grant')
        result = subprocess.run(('bb', 'pool', 'management', 'execute', '--request-stdin'),
                                input=json.dumps({'token': token, 'argv': [*args[1:], '--json']}),
                                capture_output=True, text=True, timeout=60)
        if result.returncode:
            raise UpgradeError('Operator-authorized pool command failed; no fallback',
                               transient=cli_unavailable(result.stderr))
        return json.loads(result.stdout)
    if args and args[0] == 'pool' and MANAGEMENT_KEY_FILE is not None and (
            os.environ.get('BB_POOL_UPDATE_ID') or MANAGEMENT_KEY_FILE.exists()):
        return managed_pool(args[1:], MANAGEMENT_KEY_FILE)
    return json.loads(run('bb', *args, '--json'))


def management_rpc(method, payload):
    base = os.environ.get('BB_SERVER_URL', 'http://127.0.0.1:38886')
    parsed = urllib.parse.urlsplit(base)
    if (parsed.scheme != 'http' or parsed.hostname not in ('localhost', '127.0.0.1', '::1')
            or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ('', '/')):
        raise UpgradeError('Management requires a local BB server connection')
    request = urllib.request.Request(base.rstrip('/') + '/api/v1/plugins/' + PLUGIN + '/rpc/' + method,
                                    data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=30) as response:
            result = json.load(response)
        if result.get('ok') is not True:
            raise UpgradeError('Private management request refused')
        return result['result']
    except Exception as error:
        from pool_session_pause import transient_error
        raise UpgradeError('Private management request unavailable', transient=transient_error(error)) from None


def revoke_batch():
    if GRANT_BATCH:
        token = GRANT_BATCH.pop('token')
        GRANT_BATCH.clear()
        try:
            management_rpc('management.lock', {'token':token})
        except UpgradeError:
            pass  # Also expires server-side after 60 seconds.


@contextlib.contextmanager
def grant_batch():
    global GRANT_BATCH
    GRANT_BATCH = {}
    try:
        yield
    finally:
        revoke_batch()
        GRANT_BATCH = None


def managed_pool(args, key_file, *, read_method=None):
    if GRANT_BATCH is not None:
        if not GRANT_BATCH or time.monotonic() >= GRANT_BATCH['renew']:
            revoke_batch()
            renew = time.monotonic()+45
            GRANT_BATCH.update(token=issue_grant(key_file), renew=renew)
        try:
            token = GRANT_BATCH['token']
            if read_method is None:
                return execute_pool(args, token)
            reply = management_rpc('management.call', {'token': token, 'method': read_method, 'input': None})
            if (not isinstance(reply, dict) or reply.keys() != {'ok', 'result'}
                    or reply['ok'] is not True or not isinstance(reply['result'], dict)):
                raise UpgradeError('Invalid or refused private management read')
            return reply['result']
        except Exception:
            revoke_batch()
            raise  # Never repeat a possibly accepted mutation.
    with grant_batch():
        return managed_pool(args, key_file, read_method=read_method)


def issue_grant(key_file):
    descriptor = os.open(key_file, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor) as stream:
        stat = os.fstat(stream.fileno())
        if stat.st_mode & 0o077 or stat.st_size > 256:
            raise UpgradeError('Unsafe private management key file')
        value = stream.read(257)
    match = re.fullmatch(r'POOL_MANAGEMENT_KEY=([A-Za-z0-9_-]{43})\n?', value)
    if not match:
        raise UpgradeError('Invalid private management key file')
    return management_rpc('management.unlock', {'key': match[1], 'scope': 'manage', 'ttlSeconds': 60})['token']


def execute_pool(args, token):
    result = subprocess.run(('bb', 'pool', 'management', 'execute', '--request-stdin'),
                            input=json.dumps({'token': token, 'argv': [*args, '--json']}),
                            capture_output=True, text=True, timeout=60)
    if result.returncode:
        raise UpgradeError('Authorized pool command failed', transient=cli_unavailable(result.stderr))
    return json.loads(result.stdout)


def installed():
    matches = [p for p in bb('plugin', 'list')['plugins'] if p['id'] == PLUGIN]
    if len(matches) != 1 or not matches[0]['enabled']:
        raise UpgradeError('An enabled account-pool-balanced installation is required')
    return matches[0]


def source_info():
    source = bb('plugin', 'source', PLUGIN)
    expected = 'git:' + REPO + '@semver:' + PREFIX + ':' + str(source.get('range'))
    if (source.get('requested') != expected or source.get('tagPrefix') != PREFIX
            or source.get('subdirectory') != 'plugins/' + PLUGIN):
        raise UpgradeError('Unsupported source: expected this repository and a per-plugin semver range')
    compatible('0.0.0', source['range'])  # Validate the supported range syntax.
    return source


def release_target(source, expected=None):
    target, sha = parse_tags(run('git', 'ls-remote', '--tags', REPO, 'refs/tags/' + PREFIX + 'v*'), source['range'])
    if expected is not None and target != expected:
        raise UpgradeError(f'BB would select {target}, not requested {expected}; nothing updated')
    url = 'https://api.github.com/repos/OXI-717/bb-plugins/releases/tags/' + urllib.parse.quote(PREFIX + 'v' + target, safe='')
    request = urllib.request.Request(url, headers={'Accept': 'application/vnd.github+json', 'User-Agent': 'bb-pool-upgrade'})
    with urllib.request.urlopen(request, timeout=30) as response:
        release = json.load(response)
    if (release.get('tag_name') != PREFIX + 'v' + target or release.get('draft')
            or release.get('prerelease') or release.get('immutable') is not True):
        raise UpgradeError('BB would select a tag without a published immutable stable release; cannot safely fall back because BB update has no version selector')
    return target, sha


def validate_pool_status(pool, required=()):
    if not isinstance(pool, dict):
        raise UpgradeError('Invalid pool status response')
    if pool.get('management') == 'locked':
        raise UpgradeError('Pool management is locked; pass --operator-key-file or --grant-file')
    missing = [key for key in required if key not in pool]
    if missing:
        raise UpgradeError('Pool status is missing required fields: ' + ', '.join(missing))
    return pool


def pool_status(required=(), *, read_pool=None):
    return validate_pool_status((read_pool or bb)('pool', 'status'), required)


def explicit_private_file(raw_path, label):
    candidate = Path(os.path.abspath(raw_path))
    if candidate.is_symlink():
        raise UpgradeError(f'Unsafe {label}')
    if not candidate.is_file():
        raise UpgradeError(f'{label.capitalize()} not found')
    return candidate


def inventory(pool, routing_keys=None):
    validate_pool_status(pool, ('accounts', 'routing', 'enabledAccountCount'))
    # Restrict only post-update verification; pre-update races remain strict.
    fields = ('id', 'provider', 'kind', 'enabled', 'priority', 'role', 'cap', 'policy', 'weeklyBudget', 'projects', 'modelRules', 'autopilotAllowed', 'drainOnce', 'drainGeneration', 'drainAllProjects')
    return {
        'accounts': sorted(({k: a.get(k) for k in fields} for a in pool['accounts']), key=lambda a: a['id']),
        'routing': {k: v for k, v in pool['routing'].items() if routing_keys is None or k in routing_keys},
        'enabledAccountCount': pool['enabledAccountCount'],
    }


def save_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    path.chmod(0o600)


def report_pool(pool, say):
    validate_pool_status(pool, ('inFlight', 'accounts'))
    say(f"In-flight requests: {pool['inFlight']}")
    names = {h['hostId']: h.get('hostName') or h['hostId'] for h in pool.get('hosts', [])}
    for account in pool['accounts']:
        if account.get('inFlight', 0):
            host = account.get('lastUsedHostId')
            say(f"  {account['provider']} · account {account['id']} · requests {account['inFlight']} · last host: {names.get(host, host or 'unknown')} (not an exact request owner)")
    try:
        active = [t for t in bb('thread', 'list', '--include-hidden') if t.get('status') == 'active']
        say('Active BB threads (not exact request attribution): ' + (', '.join(t['id'] for t in active) or 'none'))
    except (UpgradeError, ValueError, KeyError, subprocess.TimeoutExpired):
        say('Thread list unavailable; pool request count remains authoritative.')


def confirm_interrupt():
    try:
        with open('/dev/tty', 'r') as terminal, open('/dev/tty', 'w') as terminal_out:
            terminal_out.write('Interrupt ALL remaining pool requests during update? Type yes within 60 seconds: ')
            terminal_out.flush()
            if select.select([terminal], [], [], 60)[0]:
                return terminal.readline().strip().lower() in ('yes', 'да')
    except OSError:
        pass
    return False


# Distinct terminal outcome even if the private progress file becomes unavailable.
CANCELLED_EXIT = 20


class WaitCancelled(Exception):
    pass


def frozen_root(data):
    operation = os.environ.get('BB_POOL_UPDATE_ID')
    if operation is None:
        return None
    if not re.fullmatch(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', operation):
        raise UpgradeError('Invalid update identity')
    root = data / 'updates' / operation
    if (root != Path(__file__).resolve().parent or root.stat().st_mode & 0o077
            or root.stat().st_uid != os.getuid()):
        raise UpgradeError('Unsafe update directory')
    return root


class UpdateWait:
    """Only the frozen UI operation has a control directory. Never reuse its marker."""
    def __init__(self, root, say):
        self.root, self.say = root, say
        self.start = time.monotonic()
        self.opened = False
        self.progress = {}

    def publish(self, phase):
        self.progress.update(phase=phase, seconds=int(time.monotonic() - self.start))
        text = json.dumps(self.progress, separators=(',', ':'))
        self.say(text)
        if self.root:
            with tempfile.NamedTemporaryFile(mode='w', dir=self.root, delete=False) as stream:
                stream.write(text)
            os.replace(stream.name, self.root / 'progress.json')

    def check(self):
        if self.root and self.opened and not (self.root / 'waiting').exists():
            if (self.root / 'cancel').is_file():
                raise WaitCancelled()
            raise UpgradeError('Update wait marker lost')

    def sleep(self, seconds):
        if not self.root:
            return time.sleep(seconds)
        while seconds > 0:
            self.check()
            delay = min(seconds, 0.25)
            time.sleep(delay)
            seconds -= delay
        self.check()

    def report(self, phase, rows, leases, requests, transport=0):
        self.check()
        running = {row['id'] for row in rows}
        uncertain = sum(row['state'] == 'uncertain' for row in leases)
        warm = sum(row['state'] == 'active' and row.get('kind', 'task') == 'task'
                   and row.get('threadId') not in running for row in leases)
        background = sum(row['state'] == 'active' and row.get('kind', 'task') != 'task'
                         for row in leases)
        self.progress = dict(activeBB=len(rows), warmAGY=warm, uncertainAGY=uncertain,
                             backgroundAGY=background, modelRequests=requests, transportBusy=transport > 0)
        if uncertain:
            self.close()
            self.publish('uncertain')
            raise UpgradeError('Native stop unconfirmed; update refused' + uncertain_lease_details(leases))
        self.publish(phase)
        if self.root and not self.opened and phase in ('sessions', 'models'):
            (self.root / 'waiting').touch(mode=0o600, exist_ok=False)
            self.opened = True

    def close(self):
        if self.root and self.opened:
            try:
                (self.root / 'waiting').rename(self.root / 'closed')
            except FileNotFoundError:
                pass

    def seal(self):
        if self.root:
            # Competes with update.cancel on one source inode, before the BB seal RPC.
            try:
                (self.root / 'waiting').rename(self.root / 'sealed')
            except FileNotFoundError:
                self.check()
                raise
        self.publish('sealed')

    def pause_inventory(self, pause):
        leases = native_blockers()
        if any(row['state'] == 'uncertain' for row in leases):
            self.report('pause', pause.running(), leases, pool_status(('inFlight',))['inFlight'])
        return leases

    def sessions(self, rows):
        self.check()
        leases = native_blockers(drain=self.root is not None)
        self.check()
        requests = pool_status(('inFlight',))['inFlight']
        if type(requests) is not int or requests < 0:
            raise UpgradeError('Invalid in-flight request count')
        self.report('sessions', rows, leases, requests)
        return not leases


def wait_idle(say, prompt_now=False, *, offer_interrupt=True, deadline_seconds=900, include_native=False, deadline=None, progress=None):
    start = time.monotonic()
    until = start + deadline_seconds if deadline is None else min(start + deadline_seconds, deadline)
    next_report = start
    stable = 0
    asked = False
    native_leases_waiting = []
    while time.monotonic() < until:
        if progress:
            progress.check()
        pool = pool_status(('inFlight',))
        count = pool['inFlight']
        if not isinstance(count, int) or isinstance(count, bool) or count < 0:
            raise UpgradeError('Invalid in-flight request count')
        native_leases_waiting = native_blockers(drain=bool(progress and progress.root)) if include_native else []
        uncertain = any(row['state'] == 'uncertain' for row in native_leases_waiting)
        if uncertain and not progress:
            raise UpgradeError('Native stop unconfirmed' + uncertain_lease_details(native_leases_waiting))
        native_count = len(native_leases_waiting)
        if progress:
            progress.check()
        transport_count = model_activity() if include_native and not uncertain else 0
        if progress:
            from pool_session_pause import running_threads
            progress.check()
            rows = running_threads()
            progress.report('models', rows, native_leases_waiting, count, transport_count)
            count += len(rows)
        # Transport includes native and HTTP activity. It is a barrier, not a request count.
        if progress:
            progress.check()
        count = count or native_count or transport_count
        stable = stable + 1 if count == 0 else 0
        now = time.monotonic()
        if now >= until:
            break
        if stable == 3:
            say('Pool idle: three checks passed.')
            return False
        if now >= next_report:
            say(f'Idle wait: {int(now - start)} / {int(until - start)} seconds')
            if not progress:
                report_pool(pool, say)
            if native_count:
                say(f'Native processes awaiting confirmed stop: {native_count}')
            next_report = now + 60
        if offer_interrupt and count and not asked and (prompt_now or now - start >= 300):
            asked = True
            if confirm_interrupt():
                say('Explicit interruption confirmed; remaining pool requests may be aborted by BB.')
                return True
            say('No interruption approved; continuing to wait up to 15 minutes.')
        (progress.sleep if progress else time.sleep)(min(3, until - now))
    raise UpgradeError('Idle wait expired; nothing updated' + uncertain_lease_details(native_leases_waiting))


def backup_state(data, destination, pool, source, info, config):
    destination.mkdir(mode=0o700)
    database = data / 'data.db'
    with contextlib.closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as src:
        with contextlib.closing(sqlite3.connect(destination / 'data.db')) as dst:
            src.backup(dst)
            if dst.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise UpgradeError('Backup database integrity check failed')
    if (data / 'secrets').exists():
        shutil.copytree(data / 'secrets', destination / 'secrets')
    for path in destination.rglob('*'):
        path.chmod(0o700 if path.is_dir() else 0o600)
    save_json(destination / 'state.json', inventory(pool))
    save_json(destination / 'source.json', source)
    save_json(destination / 'installed.json', info)
    save_json(destination / 'config.json', config)
    (destination / 'RECOVERY.txt').write_text(
        'Do not remove the plugin: BB removal deletes state.\n'
        'Do not copy data.db over a running BB server.\n'
        'This directory contains an online SQLite backup, secrets, configuration and previous source metadata.\n'
        'For recovery: stop BB using its normal host service controls; preserve the failed plugin directory; '
        'restore this data.db and secrets directory to the original plugin data directory; '
        'restore a compatible previous plugin build using supported BB recovery tooling before restarting.\n'
        'BB CLI currently has no arbitrary-version downgrade command; if a migration is incompatible, '
        'keep BB stopped and use the saved source metadata with BB support. No destructive reinstall is automated.\n')


def model_activity(*, read_pool=None):
    value = (read_pool or bb)('pool', 'maintenance', 'status')
    activity = value.get('transportInFlight')
    if type(activity) is not int or activity < 0:
        raise UpgradeError('Model transport activity is unavailable; update refused')
    return activity


def native_leases(*, read_pool=None):
    value = (read_pool or bb)('pool', 'native', 'status')
    leases = value.get('leases')
    if not isinstance(leases, list):
        raise UpgradeError('Native executor inventory is unavailable; update refused')
    return leases


def native_blockers(*, drain=False):
    leases = bb('pool', 'native', 'drain-status').get('leases') if drain else native_leases()
    if not isinstance(leases, list):
        raise UpgradeError('Invalid native inventory')
    if any(not isinstance(lease, dict) or lease.get('state') not in ('queued', 'active', 'uncertain')
           for lease in leases):
        raise UpgradeError('Invalid native executor state; update refused')
    return [lease for lease in leases if lease['state'] != 'queued']


def uncertain_lease_details(leases):
    now = int(time.time() * 1000)
    details = []
    for lease in leases:
        if not isinstance(lease, dict) or lease.get('state') != 'uncertain':
            continue
        executor, kind, lease_id, created_at = (lease.get(key) for key in ('executorId', 'kind', 'id', 'createdAt'))
        if (not isinstance(executor, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', executor)
                or kind not in ('task', 'catalog', 'diagnostic')
                or not isinstance(lease_id, str) or not re.fullmatch(r'[0-9a-fA-F-]{36}', lease_id)
                or type(created_at) not in (int, float) or not math.isfinite(created_at)):
            continue
        age = max(0, int((now - created_at) / 1000))
        details.append(f'Unconfirmed native stop: {executor} ({kind}), age {age} s. '
                       f'After confirming stopped: bb pool native attest-stopped {lease_id} --confirmed')
    return '\n' + '\n'.join(details) if details else ''


def verify_pause(args, *, sealed=False, read_pool=None):
    if getattr(args, 'pause_sessions', False) or getattr(args, 'drain_sessions', False):
        from pool_session_pause import verify_hold, verify_model_hold
        model = (read_pool or bb)('pool', 'maintenance', 'status')
        verify_model_hold(model, args.maintenance_owner)
        if (sealed and model['lease'].get('upgrade') != 'sealed') or (getattr(args,'prepared',None) and not sealed and model['lease'].get('upgrade') != 'draining'):
            raise UpgradeError('Model admission is not sealed; update refused')
        verify_hold(bb('pool-maintenance', 'status'), args.maintenance_owner)


@contextlib.contextmanager
def timed(say, phase):
    start = time.monotonic()
    try:
        yield
    finally:
        say(f'{phase} {time.monotonic()-start:.1f}s')


def verify_ci(target, sha):
    url = 'https://api.github.com/repos/OXI-717/bb-plugins/actions/workflows/ci.yml/runs?head_sha=' + sha + '&event=push'
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent':'bb-pool-upgrade'}), timeout=30) as response:
        runs = json.load(response)['workflow_runs']
    tag = PREFIX + 'v' + target
    latest = next((r for r in runs if r['head_branch'] == tag and r['event'] == 'push'), None)
    if not latest or latest['head_sha'] != sha or latest['conclusion'] != 'success':
        raise UpgradeError('No successful release CI for the selected commit')


def verify_selection(source, target, sha):
    # BB update resolves semver again. Recheck just the mutable selector,
    # never repeat the immutable release or workflow requests under hold.
    refs = run('git', 'ls-remote', '--tags', REPO, 'refs/tags/' + PREFIX + 'v*', timeout=10)
    if parse_tags(refs, source['range']) != (target, sha):
        raise UpgradeError('Release selection changed before update')


def fast_idle(args):
    def read_pool(*command):
        if GRANT_BATCH is None or MANAGEMENT_KEY_FILE is None or MANAGEMENT_GRANT_FILE is not None:
            return bb(*command)
        pool_args = command[1:]
        method = {('maintenance', 'status'): 'maintenance.status', ('status',): 'status.get'}.get(pool_args)
        return managed_pool(pool_args, MANAGEMENT_KEY_FILE, read_method=method)

    deadline = time.monotonic() + 15
    while True:
        verify_pause(args, read_pool=read_pool)
        count = pool_status(('inFlight',), read_pool=read_pool)['inFlight']
        if type(count) is not int or count < 0:
            raise UpgradeError('Invalid in-flight count')
        leases = native_leases(read_pool=read_pool)
        if any(row['state'] not in ('active','queued') for row in leases):
            if getattr(args, 'progress', None):
                args.progress.report('pause', [], leases, count)
            raise UpgradeError('Native stop unconfirmed')
        idle = not count and not leases and not model_activity(read_pool=read_pool)
        if time.monotonic() >= deadline:
            raise UpgradeError('Short maintenance drain expired')
        if idle:
            return False
        time.sleep(0.25)


def perform(args, data, output, say):
    prepared = getattr(args, 'prepared', None)
    if prepared:
        info, source, target, sha, baseline, original_config = prepared
    else:
        info = installed()
        source = source_info()
        target, sha = release_target(source, args.version)
    say(f"Installed {info['version']}; selected {target}; commit {sha}")
    if version(target) < version(info['version']):
        raise UpgradeError('Downgrades are not supported')
    if args.check and not getattr(args, 'pause_sessions', False):
        report_pool(pool_status(('inFlight', 'accounts')), say)
    if target == info['version']:
        if not source.get('history') or source['history'][0]['version'] != sha:
            raise UpgradeError('Installed version matches but resolved commit differs')
        say('Already up to date.')
        return 'ALREADY_CURRENT'
    if args.check:
        if getattr(args, 'pause_sessions', False):
            verify_ci(target, sha)
            pool = pool_status(('accepting', 'inFlight', 'accounts', 'routing', 'enabledAccountCount'))
            config = bb('plugin', 'config', PLUGIN)['values']
            if not pool['accepting']:
                raise UpgradeError('Pool is unavailable')
            baseline = inventory(pool)
            with (output / 'inventory-before.json').open('x') as stream:
                json.dump(baseline, stream)
            with timed(say, 'online backup'):
                backup_state(data, output / 'preliminary', pool, source, info, config)
            args.prepared = (info, source, target, sha, baseline, config)
        say('Preflight passed; no update performed.')
        return 'PREFLIGHT_PASS'
    verify_pause(args)
    paused = getattr(args, 'pause_sessions', False) or getattr(args, 'drain_sessions', False)
    drain_deadline = getattr(args, 'drain_deadline', None)
    with timed(say, 'drain'):
        forced = fast_idle(args) if prepared else wait_idle(
            say, args.interrupt_now, offer_interrupt=not paused,
            deadline_seconds=90 if paused else 900, include_native=paused, deadline=drain_deadline,
            progress=getattr(args, 'progress', None))
    if drain_deadline is not None and time.monotonic() >= drain_deadline:
        raise UpgradeError('Natural session drain expired; nothing updated')
    if paused:
        from pool_session_pause import verify_model_hold
        if drain_deadline is not None:
            args.progress.seal()
        with timed(say, 'seal'):
            sealed = bb('pool', 'maintenance', 'seal-upgrade', '--owner', args.maintenance_owner)
        verify_model_hold(sealed, args.maintenance_owner)
        if sealed['lease'].get('upgrade') != 'sealed':
            raise UpgradeError('Model admission was not sealed; update refused')
    before = pool_status(('accepting', 'inFlight', 'accounts', 'routing', 'enabledAccountCount'))
    config = bb('plugin', 'config', PLUGIN)['values']
    if not before['accepting'] or (before['inFlight'] and not forced):
        raise UpgradeError('Pool state changed; retry after requests finish')
    verify_pause(args, sealed=True)
    if paused:
        leases = native_leases() if prepared else native_blockers()
        if leases or model_activity():
            raise UpgradeError('Native processes or auxiliary work have not stopped; update refused'
                               + uncertain_lease_details(leases))
    if prepared and (inventory(before) != baseline or config != original_config or
                     installed()['version'] != info['version']):
        raise UpgradeError('Installation or inventory changed during preparation')
    with timed(say, 'final backup'):
        backup_state(data, output / 'backup', before, source, info, config)
    say('Verified backup created.')
    # Fail closed if a new release or a source/settings change appeared while waiting.
    if source_info() != source or (not prepared and release_target(source, target) != (target, sha)):
        raise UpgradeError('Source or release changed while waiting; nothing updated')
    if prepared:
        with timed(say, 'selection check'):
            verify_selection(source, target, sha)
    latest = pool_status(('inFlight', 'accounts', 'routing', 'enabledAccountCount'))
    if inventory(latest) != inventory(before) or bb('plugin', 'config', PLUGIN)['values'] != config:
        raise UpgradeError('Account settings changed during backup; retry')
    if latest['inFlight'] and not forced:
        raise UpgradeError('New requests arrived during backup; retry')
    verify_pause(args, sealed=True)
    if paused:
        leases = native_leases() if prepared else native_blockers()
        if leases or model_activity():
            raise UpgradeError('Native processes or auxiliary work appeared during backup; update refused'
                               + uncertain_lease_details(leases))
    say(f'Updating to {target} using BB plugin update.')
    revoke_batch()  # A plugin reload invalidates all grants.
    with timed(say, 'bb plugin update'):
        run('bb', 'plugin', 'update', PLUGIN, '--yes', timeout=600)
    with timed(say, 'post-update verification'):
        after_info = installed()
        after_source = source_info()
        after = pool_status(('accepting', 'accounts', 'routing', 'enabledAccountCount'))
        verify_pause(args, sealed=True)
        if prepared and (native_leases() or model_activity()):
            raise UpgradeError('Post-update native or transport activity detected')
        if (after_info['version'] != target or not after_source.get('history')
                or after_source['history'][0]['version'] != sha):
            raise UpgradeError('Updated version or commit differs from verified release; inspect backup/RECOVERY.txt')
        if not after['accepting'] or inventory(after, routing_keys=before['routing']) != inventory(before):
            raise UpgradeError('Post-update account or routing verification failed; inspect backup/RECOVERY.txt')
        after_config = bb('plugin', 'config', PLUGIN)['values']
        if any(after_config.get(key) != value for key, value in config.items()):
            raise UpgradeError('Pool configuration changed unexpectedly; inspect backup/RECOVERY.txt')
        with contextlib.closing(sqlite3.connect((data / 'data.db').as_uri() + '?mode=ro', uri=True)) as db:
            if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                raise UpgradeError('Post-update database integrity check failed')
        added_routing = sorted(after['routing'].keys() - before['routing'].keys())
        if added_routing:
            say('Added routing keys: ' + ', '.join(added_routing))
    say('PASS: version, commit, accounts, routing, configuration and database verified.')
    return 'PASS'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate-preflight', help='Candidate manifest: artifact hashes, focused tests, network checks; no installation')
    parser.add_argument('--receipt-output', help='Private candidate receipt output path')
    parser.add_argument('--check', action='store_true', help='Validate release without waiting or updating')
    parser.add_argument('--wait-idle', action='store_true', help='Wait for three idle checks without updating anything')
    parser.add_argument('--version', help='Require this to be the latest compatible release; not a downgrade selector')
    parser.add_argument('--interrupt-now', action='store_true', help='Offer the interactive interruption prompt immediately')
    parser.add_argument('--drain-sessions', action='store_true', help='Hold dispatch and await natural session completion; never cancel active work')
    parser.add_argument('--drain-timeout', type=int, default=600, help='Natural drain deadline in seconds (1..2400)')
    parser.add_argument('--operator-key-file', help='Explicit private operator key for durable per-command grants across reload; no autodiscovery')
    parser.add_argument('--grant-file', help='Explicit private operator-issued management grant JSON; no automatic root-key access')
    parser.add_argument('--stop-warm-native', action='store_true',
                        help='With --pause-sessions, require idle work and verify warm AGY shutdown')
    parser.add_argument('--pause-sessions', action='store_true', help='Stop active sessions on ALL hosts, update, then continue the same sessions; history retained, current turns interrupted')
    parser.add_argument('--resume-sessions', help='Recover session continuation from a previous private operation receipt; never updates the pool')
    parser.add_argument('--sandbox', action='store_true', help='Exercise the full workflow on temporary synthetic state; no live BB or network')
    args = parser.parse_args()
    if args.stop_warm_native and not args.pause_sessions:
        parser.error('--stop-warm-native requires --pause-sessions')
    if args.operator_key_file and args.grant_file:
        parser.error('Choose operator key or one short-lived grant')
    if args.candidate_preflight:
        if not args.receipt_output or any((args.check,args.wait_idle,args.version,args.pause_sessions,args.drain_sessions,args.resume_sessions,args.sandbox,args.interrupt_now)):
            parser.error('Candidate preflight requires receipt output and no live-operation flags')
        os.umask(0o077)
        from pool_candidate_preflight import preflight
        result = preflight(args.candidate_preflight, args.receipt_output)
        print(json.dumps(result))
        return 0 if result['status'] == 'pass' else 2
    if not 1 <= args.drain_timeout <= 2400:
        parser.error('--drain-timeout must be 1..2400')
    if args.drain_sessions and (args.pause_sessions or args.check or args.wait_idle or args.interrupt_now or args.resume_sessions or args.sandbox):
        parser.error('--drain-sessions cannot combine with other operation modes')
    if args.sandbox:
        if args.version or args.check or args.interrupt_now or args.wait_idle or args.pause_sessions or args.resume_sessions:
            parser.error('--sandbox cannot be combined with live-operation options')
        from upgrade_pool_sandbox import sandbox
        return sandbox(sys.modules[__name__])
    if args.pause_sessions and (args.check or args.wait_idle or args.interrupt_now or args.resume_sessions):
        parser.error('--pause-sessions cannot combine with check, wait, force or recovery options')
    if args.resume_sessions and (args.version or args.check or args.wait_idle or args.interrupt_now):
        parser.error('--resume-sessions is a recovery-only operation')
    if args.wait_idle and (args.version or args.check or args.interrupt_now):
        parser.error('--wait-idle cannot be combined with update or interruption options')
    os.umask(0o077)
    output = None
    global MANAGEMENT_KEY_FILE, MANAGEMENT_GRANT_FILE
    previous_key_file = MANAGEMENT_KEY_FILE
    previous_grant_file = MANAGEMENT_GRANT_FILE
    try:
        if args.version:
            version(args.version)
        remote = urllib.parse.urlsplit(os.environ.get('BB_SERVER_URL', 'http://127.0.0.1'))
        if remote.hostname not in ('localhost', '127.0.0.1', '::1'):
            raise UpgradeError('Run this script on the BB server host with a local BB connection')
        root = Path(bb('status')['dataDir']).resolve()
        MANAGEMENT_KEY_FILE = explicit_private_file(args.operator_key_file, 'private management key file') if args.operator_key_file else None
        MANAGEMENT_GRANT_FILE = explicit_private_file(args.grant_file, 'management grant file') if args.grant_file else None
        data = root / 'plugins' / PLUGIN
        control = frozen_root(data)
        if not (data / 'data.db').is_file():
            raise UpgradeError('Local plugin database not found; run on the BB server host')
        backups = root / 'backups'
        backups.mkdir(mode=0o700, exist_ok=True)
        with (backups / (PLUGIN + '-upgrade.lock')).open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise UpgradeError('Another pool upgrade is already running') from None
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
            output = Path(tempfile.mkdtemp(prefix=f'{PLUGIN}-upgrade-{stamp}-', dir=backups))
            (output / 'started').touch(mode=0o600, exist_ok=False)
            print(f'Backup and log: {output}', flush=True)
            with (output / 'update.log').open('x') as log:
                os.link(output / 'update.log', output / 'upgrade.log')
                started = time.monotonic()
                def say(message):
                    print(message, flush=True)
                    log.write(f'{time.monotonic()-started:.1f}s {message}\n')
                    log.flush()
                try:
                    if args.resume_sessions:
                        from pool_session_pause import SessionPause
                        receipt = Path(args.resume_sessions).resolve()
                        if receipt.parent.parent != backups or receipt.name != 'sessions.json':
                            raise UpgradeError('Recovery receipt must belong to this server upgrade backups')
                        SessionPause(receipt, bb, say).recover()
                        result = 'SESSIONS_RECOVERED'
                    elif args.drain_sessions:
                        from pool_session_pause import SessionPause
                        preflight = argparse.Namespace(**vars(args))
                        preflight.check = True
                        checked = perform(preflight, data, output, say)
                        if checked == 'ALREADY_CURRENT':
                            result = checked
                        else:
                            maintenance = bb('pool', 'maintenance', 'status')
                            if not isinstance(maintenance, dict) or maintenance.get('nativeDrain') is not True:
                                raise UpgradeError('Native drain API unavailable; use a coordinated idle window for first installation')
                            pause = SessionPause(output / 'sessions.json', bb, say)
                            args.progress = UpdateWait(control, say)
                            pause.sleep = args.progress.sleep
                            try:
                                pause.acquire_hold(drain_timeout=args.drain_timeout)
                                args.maintenance_owner = pause.state['operationId']
                                # Existing BB turns may still need to start model requests.
                                # Let them finish and let BB reap warm idle runtimes first.
                                args.drain_deadline = time.monotonic() + args.drain_timeout
                                pause.drain(args.progress.sessions, deadline=args.drain_deadline)
                                args.progress.check()
                                pause.acquire_model_hold('acquire-upgrade')
                                args.progress.check()
                                result = perform(args, data, output, say)
                            except (Exception, KeyboardInterrupt) as refusal:
                                # A failing release below would replace this as the reported error.
                                if not isinstance(refusal, WaitCancelled):
                                    say('Update failed before recovery: ' + str(refusal))
                                raise
                            finally:
                                try:
                                    args.progress.close()
                                finally:
                                    try:
                                        pause.release_model_hold()
                                    finally:
                                        pause.release_hold()
                    elif args.pause_sessions:
                        from pool_session_pause import SessionPause
                        # Prepare once outside the dispatch hold.
                        preflight = argparse.Namespace(**vars(args))
                        preflight.check = True
                        with timed(say, 'preflight'):
                            checked = perform(preflight, data, output, say)
                        args.prepared = getattr(preflight, 'prepared', None)
                        if checked == 'ALREADY_CURRENT':
                            result = checked
                        else:
                            # A legacy server must fail before acquiring the BB queue hold.
                            status = bb('pool', 'maintenance', 'status')
                            if (not isinstance(status, dict) or status.get('schemaVersion') != 1
                                    or status.get('scope') != 'all-model-clients'
                                    or type(status.get('transportInFlight')) is not int
                                    or status['transportInFlight'] < 0 or 'lease' not in status):
                                raise UpgradeError('All-client model pause API unavailable; no sessions paused')
                            pause = SessionPause(output / 'sessions.json', bb, say)
                            with timed(say, 'critical window'), grant_batch():
                                try:
                                    with timed(say, 'acquire holds'):
                                        pause.acquire_hold()
                                        args.maintenance_owner = pause.state['operationId']
                                        pause.acquire_model_hold('acquire-upgrade')
                                    with timed(say, 'stop sessions'):
                                        args.progress = UpdateWait(control, say)
                                        # Refuse known blockers before interrupting anyone. A stop
                                        # can itself leave an uncertain lease, so recheck afterwards.
                                        leases = args.progress.pause_inventory(pause)
                                        if not args.stop_warm_native:
                                            pause.stop()
                                            leases = args.progress.pause_inventory(pause)
                                        if leases or args.stop_warm_native:
                                            try:
                                                pause.stop_warm(legacy=args.prepared[0]['version']=='0.4.129')
                                            except (RuntimeError, UpgradeError):
                                                args.progress.pause_inventory(pause)
                                                raise
                                    result = perform(args, data, output, say)
                                except (Exception, KeyboardInterrupt) as refusal:
                                    say('Update failed before recovery: ' + str(refusal))
                                    with timed(say, 'release holds and recover'):
                                        try:
                                            pause.release_model_hold()
                                        finally:
                                            try:
                                                pause.release_hold()
                                            finally:
                                                pause.resume(admission_released=True)
                                    raise
                                else:
                                    with timed(say, 'release holds and resume'):
                                        try:
                                            pause.release_model_hold()
                                        finally:
                                            try:
                                                pause.resume()
                                            finally:
                                                pause.release_hold()
                    elif args.wait_idle:
                        wait_idle(say, offer_interrupt=False)
                        result = 'IDLE_PASS'
                    else:
                        result = perform(args, data, output, say)
                except WaitCancelled:
                    if (pause.state.get('admission') != 'released'
                            or pause.state.get('modelAdmission', 'released') != 'released'):
                        raise UpgradeError('Cannot confirm maintenance cleanup')
                    args.progress.publish('cancelled')
                    result = 'CANCELLED'
                except (Exception, KeyboardInterrupt) as error:
                    message = 'Cancelled by user' if isinstance(error, KeyboardInterrupt) else str(error)
                    say('FAILED: ' + type(error).__name__ + ': ' + message)
                    traceback.print_exc(file=log)
                    log.flush()
                    if isinstance(error, UpgradeError) and error.detail:
                        log.write('Command diagnostics (private):\n' + error.detail + '\n')
                        log.flush()
                    raise
                (output / 'result').write_text(result + '\n')
        return CANCELLED_EXIT if result == 'CANCELLED' else 0
    except (Exception, KeyboardInterrupt) as error:
        if output:
            (output / 'result').write_text('FAILED\n')
            print(f'No automatic rollback performed. Log and recovery files: {output}', file=sys.stderr)
        else:
            print(f'FAILED: {error}', file=sys.stderr)
        return 1
    finally:
        MANAGEMENT_KEY_FILE = previous_key_file
        MANAGEMENT_GRANT_FILE = previous_grant_file


if __name__ == '__main__':
    sys.exit(main())
