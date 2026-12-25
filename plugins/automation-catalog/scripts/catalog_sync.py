import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


ERROR_PATTERNS = (
    ('timeout', re.compile(r'TimeoutExpired|timed out|ETIMEDOUT', re.IGNORECASE)),
    ('connection_error', re.compile(r'ConnectionRefusedError|ConnectionResetError|ConnectionError|URLError|ECONNREFUSED|ECONNRESET|socket hang up|fetch failed', re.IGNORECASE)),
    ('http_error', re.compile(r'HTTPError|\bHTTP\s+[45]\d\d\b|\bstatus\s+[45]\d\d\b', re.IGNORECASE)),
    ('json_error', re.compile(r'JSONDecodeError|Expecting value', re.IGNORECASE)),
    ('validation_error', re.compile(r'validation failed|Invalid input|ValueError', re.IGNORECASE)),
    ('permission_error', re.compile(r'PermissionError|Permission denied|EACCES|EPERM', re.IGNORECASE)),
    ('not_found', re.compile(r'FileNotFoundError|No such file|ENOENT', re.IGNORECASE)),
    ('runtime_error', re.compile(r'RuntimeError', re.IGNORECASE)),
)


FAILED_COMMAND = re.compile(
    r'(?:Source unavailable \(|Source command failed: )'
    r'((?:bb|aim-auto|launchctl|systemctl|journalctl|sysctl|log)(?: [a-z][a-z_-]{0,40}){0,5}|external command)'
    r': (exit \d{1,3}|signal \d{1,3}|timeout|response too large|rejected)(?=\)|\s|"|$)')


def failure_details(stderr, stdout=''):
    """Closed diagnostics: a safe class, plus the subcommand name when our scripts reported one."""
    match = FAILED_COMMAND.search((stdout or '') + '\n' + (stderr or ''))
    if not match:
        return dict(errorClass=classify_failure(stderr, stdout))
    return dict(errorClass='timeout' if match[2] == 'timeout' else 'command_failed',
                operation=match[1], failure=match[2])


def classify_failure(stderr, stdout=''):
    """Map subprocess output to a closed allowlist of safe diagnostic classes."""
    combined = (stderr or '') + '\n' + (stdout or '')
    for code, pattern in ERROR_PATTERNS:
        if pattern.search(combined):
            return code
    return 'command_failed'


def write_json_atomic(path, payload):
    temporary = path.with_name(f'{path.name}.{os.getpid()}.tmp')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(json.dumps(payload))
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    except Exception:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise


def load_state(state_path):
    if not state_path.exists():
        return {'lastSuccess': {}}
    try:
        loaded = json.loads(state_path.read_text(encoding='utf-8'))
        if not isinstance(loaded, dict):
            raise ValueError('State root must be a JSON object')
        last_success = loaded.get('lastSuccess')
        if last_success is None:
            loaded['lastSuccess'] = {}
        elif not isinstance(last_success, dict) or any(
            not isinstance(k, str) or type(v) not in (int, float)
            for k, v in last_success.items()
        ):
            raise ValueError('Invalid lastSuccess mapping')
        return loaded
    except (OSError, ValueError):
        stamp = time.time_ns()
        quarantine = state_path.with_name(f'{state_path.stem}.corrupt-{stamp}{state_path.suffix}')
        try:
            os.replace(state_path, quarantine)
            os.chmod(quarantine, 0o600)
        except OSError:
            pass
        return {'lastSuccess': {}, 'recoveredCorruptState': True}


def main():
    parser = argparse.ArgumentParser(description='Publish catalog snapshots on a script timer; never invokes a model.')
    parser.add_argument('--config', type=Path, required=True)
    args = parser.parse_args()
    config = json.loads(args.config.read_text())
    if config.get('enabled') is not True:
        return 0
    root = args.config.parent
    fd = os.open(root / 'sync.lock', os.O_WRONLY | os.O_CREAT, 0o600)
    with os.fdopen(fd, 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        state_path = root / 'last-cycle.json'
        state = load_state(state_path)
        state.update(startedAt=time.time(), pid=os.getpid(), results=[])
        write_json_atomic(state_path, state)
        for source in config['sources']:
            identifier = source['id']
            if time.time() - state['lastSuccess'].get(identifier, 0) < source['intervalSeconds']:
                continue
            env = dict(os.environ, BB_SERVER_URL=config['serverUrl'])
            argv = [sys.executable, str(Path(__file__).with_name('catalog_collect.py')),
                    source['kind'], '--source-id', identifier, '--name', source['name'], '--publish', *source.get('options', [])]
            try:
                result = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=120)
                record = dict(source=identifier, exitCode=result.returncode)
                if result.returncode == 0:
                    state['lastSuccess'][identifier] = time.time()
                else:
                    record.update(failure_details(result.stderr, result.stdout))
                state['results'].append(record)
            except (OSError, subprocess.TimeoutExpired) as error:
                record = dict(source=identifier, error=type(error).__name__)
                if isinstance(error, subprocess.TimeoutExpired):
                    record['errorClass'] = 'timeout'
                state['results'].append(record)
        # One optional compliance pass inside this same publisher cycle; no extra timer.
        if config.get('auditConfig'):
            try:
                audit = subprocess.run([sys.executable, str(Path(__file__).with_name('catalog_audit.py')),
                                        '--config', config['auditConfig'], '--publish'],
                                       env=dict(os.environ, BB_SERVER_URL=config['serverUrl']),
                                       capture_output=True, text=True, timeout=220)
                record = dict(source='inventory-audit', exitCode=audit.returncode)
                if audit.returncode == 0:
                    try:
                        report = json.loads(audit.stdout)
                        if isinstance(report, dict):
                            record.update({key: report[key] for key in ('notification', 'bindings') if key in report})
                    except ValueError:
                        pass
                else:
                    record.update(failure_details(audit.stderr, audit.stdout))
                state['results'].append(record)
            except (OSError, subprocess.TimeoutExpired) as error:
                record = dict(source='inventory-audit', error=type(error).__name__)
                if isinstance(error, subprocess.TimeoutExpired):
                    record['errorClass'] = 'timeout'
                state['results'].append(record)
        state['finishedAt'] = time.time()
        write_json_atomic(state_path, state)
        print(json.dumps(state['results']))
        return 1 if any(item.get('exitCode', 1) != 0 for item in state['results']) else 0


if __name__ == '__main__':
    sys.exit(main())
