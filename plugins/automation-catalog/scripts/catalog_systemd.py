"""Read explicitly selected systemd timers; never starts or changes a unit."""
import datetime
import json
import os
import re
import stat
import subprocess
import time
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from catalog_sync import write_json_atomic

COUNTERS = ('eligible', 'kept', 'removed', 'errors')
CACHE_LIMIT = 262_144
# The last lines of a run can reach the journal after systemd reports its end.
SETTLE_MS = 60_000


def timestamp(value):
    try:
        parts = value.split()
        wall = datetime.datetime.fromisoformat(parts[1] + 'T' + parts[2])
        return int(wall.replace(tzinfo=datetime.timezone.utc if parts[3] == 'UTC' else ZoneInfo(parts[3])).timestamp() * 1000)
    except (ValueError, IndexError, ZoneInfoNotFoundError):
        return None


def properties(command, scope, unit):
    prefix = ['systemctl'] + (['--user'] if scope == 'user' else [])
    keys = ['Id', 'LoadState', 'UnitFileState', 'ActiveState', 'Result',
            'ExecMainCode', 'ExecMainStatus', 'ExecMainStartTimestamp',
            'ExecMainExitTimestamp', 'InactiveExitTimestamp', 'InactiveEnterTimestamp',
            'InvocationID', 'NextElapseUSecRealtime',
            'TimersCalendar', 'LastTriggerUSec']
    output = command(prefix + ['show', unit, '--no-pager', '--property=' + ','.join(keys)],
                     env=dict(os.environ, TZ='UTC', LC_ALL='C'))
    return dict(line.split('=', 1) for line in output.splitlines() if '=' in line)


def read_counters(command, scope, invocation, since):
    """Cleanup counters of one run, or None; raises when the journal cannot be read."""
    journal = command(['journalctl'] + (['--user'] if scope == 'user' else []) +
                      ['--no-pager', '--quiet', '-o', 'json', '-n', '500', f'--since=@{since // 1000}',
                       '_SYSTEMD_INVOCATION_ID=' + invocation])
    counters = None
    for line in journal.splitlines():
        try:
            event = json.loads(line)
            if not isinstance(event, dict):
                continue
            if event.get('_SYSTEMD_INVOCATION_ID') != invocation:
                continue
            data = json.loads(event.get('MESSAGE', ''))
            if isinstance(data, dict) and all(isinstance(data.get(k), list) for k in COUNTERS):
                counters = {k: len(data[k]) for k in COUNTERS}
                value = data.get('removed_allocated_bytes')
                if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                    counters['removed_allocated_bytes'] = value
        except (ValueError, TypeError):
            continue
    return counters


def valid_entry(entry):
    if not isinstance(entry, dict) or set(entry) != {'invocation', 'counters'}:
        return False
    counters = entry['counters']
    return counters is None or (
        isinstance(counters, dict) and set(counters) - {'removed_allocated_bytes'} == set(COUNTERS)
        and all(type(value) is int and value >= 0 for value in counters.values()))


def load_cache(path):
    """Finished runs by task. Anything but our own well-formed file counts as empty."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_size > CACHE_LIMIT:
                return {}
            data = json.loads(stream.read(CACHE_LIMIT))
    except (OSError, ValueError, RecursionError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {key: entry for key, entry in data.items() if valid_entry(entry)}


def save_cache(path, cache):
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        write_json_atomic(path, cache)
    except OSError:
        pass  # Only an optimization: the next cycle reads the journal again.


def collect(host, selection, command, task_base, cache_path=None):
    if not isinstance(selection, dict) or not 1 <= len(selection) <= 100:
        raise ValueError('Select between 1 and 100 exact timers')
    tasks, runs = [], []
    cached = load_cache(cache_path) if cache_path else {}
    finished_runs = {}  # Only selected units, so the file stays bounded.
    for identifier, config in selection.items():
        if not isinstance(identifier, str) or not re.fullmatch(r'(system|user):[a-zA-Z0-9_.@:-]+\.(timer|service)', identifier):
            raise ValueError('Selection must name an exact system: or user: timer')
        scope, timer = identifier.split(':', 1)
        is_timer = timer.endswith('.timer')
        if not isinstance(config, dict) or set(config) - {'name', 'service', 'projectId'}:
            raise ValueError('Expected name/service/projectId selection object')
        service = config.get('service', timer[:-6] + '.service' if is_timer else timer)
        if not is_timer and service != timer:
            raise ValueError('Standalone service must match its identity')
        if is_timer and scope + ':' + service in selection:
            raise ValueError('Timer and companion service must have one card')
        if not isinstance(service, str) or not re.fullmatch(r'[a-zA-Z0-9_.@:-]+\.service', service):
            raise ValueError('Select an exact service')
        name = config.get('name')
        if not isinstance(name, str) or not 1 <= len(name) <= 300:
            raise ValueError('Display name required')
        timer_state = properties(command, scope, timer)
        live = properties(command, scope, service) if is_timer else timer_state
        if timer_state.get('LoadState') != 'loaded' or live.get('LoadState') != 'loaded':
            raise ValueError('Selected timer/service not loaded')
        enabled = timer_state.get('UnitFileState', 'unknown')
        active = timer_state.get('ActiveState', 'unknown')
        state = 'unknown'
        if active == 'failed':
            state = 'failed'
        elif active == 'active' and (not is_timer or enabled in ('enabled', 'enabled-runtime')):
            state = 'active'
        elif enabled in ('disabled', 'masked', 'masked-runtime') and active == 'inactive':
            state = 'paused'
        task = task_base(identifier, name, host)
        task.update(scheduler='systemd', executor=service, projectId=config.get('projectId'),
                    state=state, declaredState=enabled, schedule=(timer_state.get('TimersCalendar') or None) if is_timer else None,
                    nextRunAt=timestamp(timer_state.get('NextElapseUSecRealtime', '')) if is_timer else None,
                    history='not-recorded',
                    description=f'{scope} {"timer" if is_timer else "service"}: enabled={enabled}, active={active}; service result={live.get("Result", "unknown")}.')
        started = timestamp(live.get('ExecMainStartTimestamp', ''))
        finished = timestamp(live.get('ExecMainExitTimestamp', ''))
        invocation = live.get('InvocationID', '')
        if re.fullmatch(r'[a-f0-9]{32}', invocation) and started is not None:
            if finished is not None and finished < started:
                finished = None  # A new invocation can retain the previous exit time.
            exit_code = None
            status = 'running' if finished is None and live.get('ActiveState') in ('activating', 'active') else 'unknown'
            if finished is not None and finished >= started:
                if live.get('ExecMainCode') == '1' and live.get('ExecMainStatus', '').isdigit():
                    exit_code = int(live['ExecMainStatus'])
                    status = 'succeeded' if exit_code == 0 and live.get('Result') == 'success' else 'failed'
                elif live.get('Result') not in (None, '', 'success'):
                    status = 'failed'
            summary = 'Latest retained service execution; earlier invocations may be unavailable.'
            try:
                entry = cached.get(identifier)
                if entry is None or entry['invocation'] != invocation:
                    # Setup steps log before the main process starts.
                    since = min(started, timestamp(live.get('InactiveExitTimestamp', '')) or started)
                    # Stop steps log after the main process exits.
                    settled = (finished is not None and live.get('ActiveState') in ('inactive', 'failed')
                               and int(time.time() * 1000) - max(
                                   finished, timestamp(live.get('InactiveEnterTimestamp', '')) or 0) >= SETTLE_MS)
                    entry = dict(invocation=invocation, counters=read_counters(command, scope, invocation, since))
                else:
                    settled = True
                if settled:
                    finished_runs[identifier] = entry
                if entry['counters'] is not None:
                    summary += ' Cleanup counters: ' + json.dumps(entry['counters'], sort_keys=True)
                else:
                    summary += ' Journal counters unavailable or empty.'
            except (OSError, RuntimeError, subprocess.TimeoutExpired):
                summary += ' Journal unavailable; outcome is from systemctl.'
            runs.append(dict(taskId=identifier, host=host, id='systemd:' + invocation,
                             observedAt=int(time.time()*1000), evidence='execution',
                             startedAt=started, finishedAt=finished, status=status,
                             exitCode=exit_code, summary=summary))
            task['history'] = 'available'
        tasks.append(task)
    if cache_path and finished_runs != cached:
        save_cache(cache_path, finished_runs)
    return tasks, runs
