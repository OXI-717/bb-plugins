#!/usr/bin/env python3
"""Launch Cursor's ACP agent so that a pooled session cannot leak past the hub.

BB's built-in `acp-cursor` spawns `cursor-agent acp` with fixed arguments, and that is
not enough when the Account Pooler routes the provider. Cursor takes the address of its
agent stream from the server config it fetches, so a hub that faithfully proxies that
response hands the CLI Cursor's own address and the stream goes straight there —
carrying the machine's pool token, which Cursor rejects. The visible symptom is an agent
that answers `Please sign in to continue` while every other call succeeded.

`--agent-endpoint` outranks the server-supplied address, so this wrapper passes it
whenever the hub gave us one. Without `CURSOR_API_ENDPOINT` the wrapper is transparent:
the CLI runs on its own local login exactly as before.

Install: copy onto PATH as `cursor-route` — BB spawns custom agents with a bare
command and no shell, so `~` in its configuration would not expand.
"""
import errno
import os
from pathlib import Path
import shutil
import sys
import http.client
import http.server
import signal
import subprocess
import threading
import json
import re
import select
import socket
import socketserver
import time
import stat
from collections import deque
from concurrent.futures import Future, TimeoutError as FutureTimeout
from contextlib import closing
from datetime import timezone
from email.utils import parsedate_to_datetime
from urllib.parse import urlsplit

CURSOR_BINARY = "cursor-agent"
ENDPOINT_VAR = "CURSOR_API_ENDPOINT"
CONFIG_DIR_VAR = "CURSOR_CONFIG_DIR"
#: Config the pooled session needs: the agent stream defaults to HTTP/2, which the hub
#: does not speak, and the CLI then fails the turn with "[internal] Protocol error".
POOLED_CONFIG = '{"network":{"useHttp1ForAgent":true}}'
POOLED_CONFIG_DIR = ".local/state/oxi-cursor-route"


class AcpPoolFailures:
    """Normalize a known local model refusal which Cursor prints as an answer.

    Only one active ACP prompt can be attributed to an outgoing model request.
    Auxiliary HTTP errors, ambiguous concurrent prompts and arbitrary messages
    never become failed turns. No request body or credential is retained.
    """
    REASONS = frozenset({'POOL_UPSTREAM_UNAVAILABLE', 'VPN_REQUIRED',
                         'VPN_GUARD_BLOCKED', 'VPN_GUARD_UNAVAILABLE'})

    def __init__(self):
        self.lock = threading.Lock()
        self.pending = {}
        self.model_streams = {}
        self.generation = 0
        self.request_generation = 0
        self.trace = deque(maxlen=64)
        self.trace_sequence = 0
        self.trace_dumps = 0
        self.observed_error = False

    def note(self, event, **fields):
        # Callers supply fixed enums, booleans, counters and validated pool UUIDs.
        # Never pass protocol dictionaries, text, URLs or exception messages.
        self.trace_sequence += 1
        self.trace.append(dict(seq=self.trace_sequence, atMs=int(time.monotonic()*1000),
                               event=event, **fields))

    def dump_trace(self, trigger):
        if self.trace_dumps >= 3:
            return
        self.trace_dumps += 1
        snapshot = json.dumps(dict(trigger=trigger, events=list(self.trace)), separators=(',', ':'))
        if sys.stderr is not None:
            try:
                print('Cursor pool diagnostic ' + snapshot, file=sys.stderr, flush=True)
            except (OSError, ValueError):
                pass
        # ACP keeps stderr in memory until process exit. Preserve bounded metadata
        # in the existing thread storage too; failures never alter the protocol.
        storage = os.environ.get('BB_THREAD_STORAGE')
        if not storage or os.name != 'posix':
            return
        directory = descriptor = None
        try:
            import fcntl
            directory = os.open(storage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            descriptor = os.open('cursor-pool-diagnostics.jsonl', os.O_WRONLY | os.O_APPEND |
                os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            info = os.fstat(descriptor)
            encoded = (snapshot + '\n').encode()
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_size + len(encoded) <= 1024*1024:
                os.fchmod(descriptor, 0o600)
                os.write(descriptor, encoded)
        except (OSError, ImportError):
            pass
        finally:
            if descriptor is not None:
                os.close(descriptor)
            if directory is not None:
                os.close(directory)

    def body_trace(self, token, pool_id, outcome, completion, count):
        with self.lock:
            current = self.pending.get(token[0]) if token else None
            matches = bool(current and (current['generation'], current['request']) == token[1:])
            self.note('body_end', poolRequestId=pool_id, tokenPresent=token is not None,
                currentMatch=matches, pendingCount=len(self.pending), outcome=outcome,
                bytesRead=count, complete=bool(completion and completion.complete),
                remaining=completion.remaining if completion else 0,
                headerLength=len(completion.header) if completion else 0)
            if outcome == 'read_error':
                self.dump_trace('read_error')

    def _release_generation(self, generation):
        # Called under the state lock. Socket shutdown does not wait for readers.
        owned = [key for key, (owner, _) in self.model_streams.items() if owner == generation]
        for key in owned:
            _, close = self.model_streams.pop(key)
            try:
                close()
            except Exception:
                pass

    def register_model_stream(self, token, close):
        if token is None:
            return None
        with self.lock:
            current = self.pending.get(token[0])
            if not current or current['generation'] != token[1]:
                close()
                return None
            if len(self.model_streams) >= 64:
                return None
            key = object()
            self.model_streams[key] = (token[1], close)
            return key

    def unregister_model_stream(self, key):
        with self.lock:
            self.model_streams.pop(key, None)

    @staticmethod
    def payment_chunk(current, update, content, text):
        # A truncated prefix must never become a complete answer. Once excluded,
        # later deltas (including after a new model RPC) cannot restart matching.
        candidate = current['payment']
        if candidate is None:
            return
        kind = update.get('sessionUpdate') if isinstance(update, dict) else None
        if kind in ('usage_update', 'session_info_update', 'current_mode_update',
                    'config_option_update', 'available_commands_update'):
            return
        if (kind == 'agent_message_chunk' and isinstance(text, str)
                and content.get('type') == 'text' and len(candidate) + len(text) <= 128):
            current['payment'] = candidate + text
        else:
            current['payment'] = None

    def client(self, message):
        if not isinstance(message, dict):
            return
        if message.get('method') == 'session/cancel':
            params = message.get('params')
            session = params.get('sessionId') if isinstance(params, dict) else None
            if isinstance(session, str):
                with self.lock:
                    for current in self.pending.values():
                        if current['session'] == session:
                            self._release_generation(current['generation'])
                    self.pending = {identifier: current for identifier, current in self.pending.items()
                        if current['session'] != session}
                    self.note('cancel', pendingCount=len(self.pending))
            return
        if message.get('method') != 'session/prompt':
            return
        identifier = message.get('id')
        if type(identifier) not in (str, int):
            return
        with self.lock:
            self.note('prompt', pendingCount=len(self.pending))
            params = message.get('params')
            session = params.get('sessionId') if isinstance(params, dict) else None
            unique = isinstance(session, str) and bool(session) and identifier not in self.pending
            for key, current in self.pending.items():
                if key == identifier or current['session'] == session:
                    current['payment'] = None
                    unique = False
            if len(self.pending) < 64:
                self.generation += 1
                ambiguous = identifier in self.pending
                self.pending[identifier] = {'generation': self.generation, 'ambiguous': ambiguous,
                    'session': session, 'payment': '' if unique else None,
                    'reason': None, 'reported': False, 'prefix': '',
                    'request': None, 'interrupted': False}
                if len(self.pending) > 1:
                    # No HTTP-to-prompt attribution survives ambiguous prompts.
                    for current in self.pending.values():
                        current.update(request=None, reason=None, reported=False, interrupted=False)

    def begin_model_request(self, path):
        if not re.fullmatch(r'agent\.v[0-9]+\.AgentService/Run(?:SSE|Poll)?', path):
            return None
        with self.lock:
            self.note('model_open', pendingCount=len(self.pending), requestGeneration=self.request_generation)
            if len(self.pending) != 1:
                return None
            identifier = next(iter(self.pending))
            self.request_generation += 1
            self.pending[identifier].update(reason=None, reported=False, prefix='',
                request=self.request_generation, interrupted=False)
            return (identifier, self.pending[identifier]['generation'], self.request_generation)

    def model_response(self, path, reason, prompt=None):
        token = prompt if prompt is not None else self.begin_model_request(path)
        if token is None:
            return
        with self.lock:
            current = self.pending.get(token[0])
            if current and (current['generation'], current['request']) == token[1:]:
                current['reason'] = reason if reason in self.REASONS else None

    def model_interrupted(self, token):
        if token is None:
            return
        with self.lock:
            current = self.pending.get(token[0])
            if current and (current['generation'], current['request']) == token[1:]:
                current.update(reason='POOL_UPSTREAM_UNAVAILABLE', interrupted=True)
                self.note('interruption', applied=True)
            else:
                self.note('interruption', applied=False, tokenPresent=token is not None)

    def child(self, message):
        if not isinstance(message, dict):
            return message
        with self.lock:
            if message.get('method') == 'session/update':
                params = message.get('params') or {}
                update = params.get('update', {}) if isinstance(params, dict) else {}
                content = update.get('content', {}) if isinstance(update, dict) else {}
                text = content.get('text') if isinstance(content, dict) else None
                if isinstance(text, str) and text.strip().startswith(('Error: RetriableError: Stream ended without turnEnded', 'Error: RetriableError: [invalid_argument] protocol error: incomplete envelope')):
                    self.observed_error = True
                    self.note('known_transport_text')
                for current in self.pending.values():
                    if not isinstance(params, dict) or params.get('sessionId') != current['session']:
                        continue
                    self.payment_chunk(current, update, content, text)
                    if isinstance(update, dict) and update.get('sessionUpdate') == 'agent_message_chunk' and isinstance(text, str):
                        current['prefix'] = (current['prefix'] + text[:256])[:256]
                        match = re.match(r'^(?:Error: )?(?:RetriableError: )?\[(?:unavailable|permission_denied)\] \[([A-Z_]+)\]', current['prefix'])
                        if match and match[1] == current['reason']:
                            current['reported'] = True
            identifier = message.get('id')
            if type(identifier) not in (str, int) or ('result' not in message and 'error' not in message):
                return message
            current = self.pending.pop(identifier, None)
            if current and not current['ambiguous']:
                self._release_generation(current['generation'])
            self.note('reply', pendingMatch=current is not None, interrupted=bool(current and current['interrupted']), hasError='error' in message)
            if self.observed_error:
                self.dump_trace('known_transport_text')
                self.observed_error = False
            rpc_error = message.get('error')
            interrupted_rpc = (isinstance(rpc_error, dict) and rpc_error.get('code') == -32603
                and isinstance(rpc_error.get('message'), str) and re.fullmatch(
                    r'(?:Internal error: )?(?:Error: )?(?:RetriableError: )?(?:\[invalid_argument\] protocol error: incomplete envelope|Stream ended without turnEnded — connection likely dropped mid-stream|\[aborted\] socket hang up)',
                    rpc_error['message'].strip()) is not None)
            false_success = isinstance(message.get('result'), dict) and message['result'].get('stopReason') == 'end_turn'
            if (current and false_success and 'error' not in message and 'method' not in message
                    and not current['reason'] and current['payment'] is not None
                    and re.fullmatch(r'Add[ \t]+a[ \t]+payment[ \t]+method[ \t]+to[ \t]+continue\.?', current['payment'].strip())):
                return {'jsonrpc': '2.0', 'id': identifier, 'error': {
                    'code': -32603, 'message': '[CURSOR_PAYMENT_REQUIRED] Cursor payment required.'}}
            if current and current['reason'] and (current['reported'] or current['interrupted']) and (false_success or (current['interrupted'] and interrupted_rpc)):
                reason = current['reason']
                return {'jsonrpc': '2.0', 'id': identifier, 'error': {
                    'code': -32603, 'message': '[' + reason + '] Pooler connection temporarily unavailable.'}}
        return message


class ConnectCompletion:
    """Observe envelope boundaries without retaining model payloads or changing bytes."""
    def __init__(self):
        self.header = bytearray()
        self.remaining = 0
        self.end = False
        self.complete = False

    def feed(self, chunk):
        offset = 0
        while offset < len(chunk):
            if self.remaining:
                take = min(self.remaining, len(chunk) - offset)
                self.remaining -= take
                offset += take
                if not self.remaining and self.end:
                    self.complete = True
            else:
                take = min(5 - len(self.header), len(chunk) - offset)
                self.header.extend(chunk[offset:offset + take])
                offset += take
                if len(self.header) == 5:
                    self.end = bool(self.header[0] & 2)
                    self.remaining = int.from_bytes(self.header[1:], 'big')
                    self.header.clear()
                    if not self.remaining and self.end:
                        self.complete = True


MODEL_ID = re.compile(r'[a-z0-9][a-z0-9._-]{0,127}')
USAGE_RPC = 'aiserver.v1.DashboardService/GetCurrentPeriodUsage'
USAGE_AUTH_DENIED = '[CURSOR_USAGE_AUTH_DENIED] Cursor subscription check authorization denied.'
USAGE_UNAVAILABLE = '[CURSOR_USAGE_UNAVAILABLE] Cursor subscription check unavailable.'
# Pooler repeats a turn that says this, if BB started it while the plugin was being updated.
WITHOUT_POOL = USAGE_UNAVAILABLE + ' This BB thread was started without its Account Pooler context.'
MODEL_NOT_INCLUDED = '[CURSOR_MODEL_NOT_INCLUDED] Model not included in the Cursor pool.'


USAGE_TIMEOUT = 10
USAGE_BUDGET = 25
USAGE_BACKOFF = (0.25, 0.5)


def usage_attempt(target, token, deadline):
    # A socket timeout resets on each read and does not cover name resolution.
    # Bound the caller's wait independently, even if the resolver stalls.
    result = Future()
    upstream = None

    def request():
        nonlocal upstream
        transport = http.client.HTTPSConnection if target.scheme == 'https' else http.client.HTTPConnection
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        with closing(transport(target.hostname, target.port, timeout=remaining)) as connection:
            connection.connect()
            # getresponse can detach a Connection: close socket.
            upstream = connection.sock
            if time.monotonic() >= deadline:
                raise TimeoutError
            # The BB machine proxy replaces Authorization before Pooler admission.
            connection.request('POST', target.path + '/rpc', body=b'{}', headers={
                'x-bb-account-pool-token': token, 'content-type': 'application/json',
                'connect-protocol-version': '1', 'x-bb-cursor-rpc-path': USAGE_RPC})
            with connection.getresponse() as response:
                if response.status != 200:
                    return response.status, response.getheader('Retry-After'), None
                raw = response.read(1024 * 1024 + 1)
                if len(raw) > 1024 * 1024 or response.length:
                    raise ValueError
                return response.status, None, raw

    def run():
        try:
            result.set_result(request())
        except Exception as error:
            result.set_exception(error)

    threading.Thread(target=run, daemon=True).start()
    try:
        return result.result(timeout=max(0, deadline - time.monotonic()))
    except FutureTimeout:
        if upstream is not None:
            try:
                upstream.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        raise TimeoutError from None


def retry_after_seconds(value):
    if not value:
        return 0
    value = value.strip()
    if re.fullmatch('[0-9]+', value):
        return float(value)
    try:
        date = parsedate_to_datetime(value)
        if date.tzinfo is None:
            date = date.replace(tzinfo=timezone.utc)
        return date.timestamp() - time.time()
    except (ValueError, TypeError, OverflowError, OSError):
        return 0


def usage_body(target, token, deadline):
    for attempt in range(len(USAGE_BACKOFF) + 1):
        now = time.monotonic()
        if now >= deadline:
            break
        expires = min(deadline, now + USAGE_TIMEOUT)
        retry_after = None
        try:
            status, retry_after, raw = usage_attempt(target, token, expires)
        except (TimeoutError, socket.timeout, ConnectionError):
            pass
        except socket.gaierror as error:
            if error.errno != socket.EAI_AGAIN:
                raise
        except OSError as error:
            if error.errno not in (errno.ENETDOWN, errno.ENETUNREACH, errno.EHOSTUNREACH):
                raise
        else:
            if status in (401, 403):
                raise SystemExit(USAGE_AUTH_DENIED)
            if status == 200 and time.monotonic() < expires:
                return raw
            if status not in (429, 502, 503, 504):
                break
        if attempt == len(USAGE_BACKOFF):
            break
        delay = max(USAGE_BACKOFF[attempt], retry_after_seconds(retry_after))
        # Never shorten a server's requested wait to fit a quick startup retry.
        if delay > 2 or time.monotonic() + delay >= deadline:
            break
        time.sleep(delay)
    raise SystemExit(USAGE_UNAVAILABLE)


def usage_object(pairs):
    # The default JSON decoder silently picks the last of conflicting grants.
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def reject_nonfinite(value):
    raise ValueError


def model_ids(values):
    if (not isinstance(values, list) or not 1 <= len(values) <= 2048
            or not all(isinstance(v, str) and MODEL_ID.fullmatch(v) for v in values)):
        raise SystemExit(USAGE_UNAVAILABLE)
    return set(values)


def included_ids(target, env):
    """Use only the launcher's own scoped pool route. Never follow redirects."""
    configured = env.get('CURSOR_POOL_INCLUDED_MODELS')
    limit = model_ids(configured.split(',')) if configured is not None else None
    token = env.get('CURSOR_API_KEY')
    if not token:
        return limit or set()
    if target.scheme == 'http' and target.hostname not in ('127.0.0.1', 'localhost', '::1'):
        raise SystemExit(USAGE_UNAVAILABLE)
    deadline = time.monotonic() + USAGE_BUDGET
    try:
        raw = usage_body(target, token, deadline)
        data = json.loads(raw, object_pairs_hook=usage_object, parse_constant=reject_nonfinite)
        if not isinstance(data, dict) or data.get('error') is not None or data.get('success', True) is not True:
            raise SystemExit(USAGE_UNAVAILABLE)
        allowed = limit
        if 'autoBucketModels' in data or limit is None:
            ids = model_ids(data.get('autoBucketModels'))
            allowed = ids if limit is None else ids & limit
        if time.monotonic() >= deadline:
            raise SystemExit(USAGE_UNAVAILABLE)
        return allowed
    except (OSError, ValueError, RecursionError, http.client.HTTPException):
        raise SystemExit(USAGE_UNAVAILABLE) from None


class IncludedModels:
    """Compare complete variant IDs. A family never grants its other tiers."""

    def __init__(self, ids):
        self.ids = set(ids)

    def cli(self, value):
        return value in self.ids or (value == 'auto' and 'default' in self.ids)

    def permits(self, value, effort=None, fast=None):
        if not isinstance(value, str) or len(value) > 256:
            return False
        base, bracket, tail = value.partition('[')
        if not MODEL_ID.fullmatch(base):
            return False
        if bracket:
            if not tail.endswith(']'):
                return False
            params = {}
            for pair in tail[:-1].split(',') if tail[:-1] else ():
                key, _, arg = pair.partition('=')
                if key == 'reasoning_effort':
                    key = 'effort'
                if key not in ('context', 'effort', 'fast') or key in params or not arg:
                    return False
                params[key] = arg
            # Only these two native context values share a billing slug.
            if 'context' in params and (base != 'grok-4.7' or params['context'] not in ('256k', '500k')):
                return False
            if (effort is not None and 'effort' in params) or (fast is not None and 'fast' in params):
                return False
            effort, fast = params.get('effort', effort), params.get('fast', fast)
        if isinstance(fast, bool):
            fast = 'true' if fast else 'false'
        if fast not in (None, 'true', 'false') or effort not in (None, 'low', 'medium', 'high', 'xhigh', 'max', 'none'):
            return False
        # The parameterized picker drops the Cursor prefix from Grok families.
        # Where both namespaces exist, use only the native Cursor slug.
        prefixed = 'cursor-' + base
        if base.startswith('grok-') and (prefixed in self.ids or any(
                item.startswith(prefixed + '-') for item in self.ids)):
            base = prefixed
        suffix = '-' + effort if effort else ''
        variant = base + suffix
        if fast == 'true':
            return variant + '-fast' in self.ids or base + '-fast' + suffix in self.ids
        return self.cli(variant)

    def listing(self, lines):
        for line in lines:
            clean = re.sub(r'\x1b\[[0-9;]*m', '', line).strip()
            identifier, separator, label = clean.partition(' - ')
            if separator and label and clean.isprintable() and self.cli(identifier):
                yield clean


def filter_choices(choices, accept):
    kept = []
    for option in choices if isinstance(choices, list) else ():
        if not isinstance(option, dict):
            continue
        if 'options' in option:
            nested = filter_choices(option['options'], accept)
            if nested and 'group' in option and 'value' not in option:
                kept.append({**option, 'options': nested})
        elif accept(option.get('value')):
            kept.append(option)
    return kept


class ModelPolicy:
    """Correlate ACP configuration replies by request ID and state by session."""

    def __init__(self, allowed, launch):
        self.allowed = allowed
        self.launch = launch
        self.pending = {}
        self.sessions = {}

    def session(self, key):
        return self.sessions.setdefault(key, {'model': self.launch, 'effort': None, 'fast': None,
            'keys': {'model': 'model', 'effort': 'effort', 'thought_level': 'effort',
                     'reasoning': 'effort', 'reasoning_effort': 'effort', 'fast': 'fast'}})

    @staticmethod
    def model_controls(state, model):
        # An inline parameter replaces only its own control. The complete
        # variant (including inline syntax) is still validated by permits().
        if not isinstance(model, str):
            return None, None
        base, _, params = model.partition('[')
        if base in ('auto', 'default'):
            return None, None
        inline = {pair.partition('=')[0] for pair in params.split(',')}
        effort = None if base == 'composer-2.5' or inline & {'effort', 'reasoning_effort'} else state.get('effort')
        fast = None if 'fast' in inline else state.get('fast')
        return effort, fast

    def accepts(self, state, kind, value):
        if kind == 'model':
            return self.allowed.permits(value, *self.model_controls(state, value))
        if kind == 'fast' and isinstance(value, bool):
            value = 'true' if value else 'false'
        if not isinstance(value, str):
            return False
        return self.allowed.permits(state['model'],
            value if kind == 'effort' else state['effort'],
            value if kind == 'fast' else state['fast'])

    def client(self, message):
        method = message.get('method')
        if method not in ('session/new', 'session/load', 'session/resume', 'session/fork',
                          'session/set_config_option', 'session/set_model', 'session/set_mode', 'session/prompt'):
            return
        params = message.get('params')
        identifier = message.get('id')
        denied = {'jsonrpc':'2.0', 'id':identifier, 'error':{'code':-32602,
            'message':'Select a model and settings included in the Cursor pool.'}}
        if not isinstance(params, dict) or type(identifier) not in (int, str):
            return denied
        session = params.get('sessionId')
        if method != 'session/new' and (not isinstance(session, str) or not session):
            return denied
        state = self.session(session) if isinstance(session, str) else {}
        if method != 'session/set_model' and 'modelId' in params and not self.accepts(state, 'model', params['modelId']):
            return denied
        kind = value = None
        if method == 'session/prompt':
            if (any(entry[0] == session for entry in self.pending.values())
                    or not self.accepts(state, 'model', state['model'])):
                return denied
            return
        if method == 'session/set_model':
            kind, value = 'model', params.get('modelId')
        elif method == 'session/set_config_option':
            key = params.get('configId')
            if not isinstance(key, str):
                return denied
            kind, value = state['keys'].get(key), params.get('value')
        if kind and (not self.accepts(state, kind, value) or any(
                entry[0] == session and entry[1] for entry in self.pending.values())):
            return denied
        if identifier in self.pending or len(self.pending) >= 128:
            return denied
        self.pending[identifier] = (session, kind, value if kind else None)

    def child(self, message):
        if message.get('method') == 'session/update':
            params = message.get('params')
            if not isinstance(params, dict):
                return False
            session, result = params.get('sessionId'), params.get('update')
            if not isinstance(result, dict) or not any(key in result for key in
                    ('configOptions', 'models', 'currentModelId', 'defaultModelId', 'availableModels')):
                return False
        else:
            identifier = message.get('id')
            if 'method' in message or type(identifier) not in (str, int):
                return False
            pending = self.pending.pop(identifier, None)
            if not pending or 'error' in message or 'result' not in message:
                return False
            session, kind, value = pending
            result = message['result'] if isinstance(message['result'], dict) else {}
            session = result.get('sessionId', session)
            if kind and isinstance(session, str):
                state = self.session(session)
                if kind == 'model':
                    state['effort'], state['fast'] = self.model_controls(state, value)
                state[kind] = value
        if not isinstance(session, str):
            return False
        self.filter_state(self.session(session), result)
        return True

    def filter_state(self, state, result):
        models = result.get('models', result)
        if isinstance(models, dict) and 'currentModelId' in models:
            state['model'] = models['currentModelId']
        options = result.get('configOptions')
        controls = []
        for option in options if isinstance(options, list) else ():
            if not isinstance(option, dict) or not isinstance(option.get('id'), str):
                continue
            key, category = option['id'], option.get('category')
            kind = {'model':'model', 'thought_level':'effort'}.get(category) if isinstance(category, str) else None
            kind = kind or state['keys'].get(key)
            if kind is None:
                continue
            state['keys'][key] = kind
            controls.append((option, kind))
        # A full model configuration replaces the previous model's controls.
        if any(kind == 'model' for _, kind in controls):
            state.update(effort=None, fast=None)
        for option, kind in controls:
            if 'currentValue' in option:
                current = option['currentValue']
                if kind == 'fast' and isinstance(current, bool):
                    current = 'true' if current else 'false'
                state[kind] = current
        # Legacy models and the picker can share the same separate controls.
        if isinstance(models, dict):
            if 'availableModels' in models:
                rows = models['availableModels']
                models['availableModels'] = [row for row in rows if isinstance(row, dict)
                    and self.accepts(state, 'model', row.get('modelId'))] if isinstance(rows, list) else []
            for field in ('currentModelId', 'defaultModelId'):
                if field in models and not self.accepts(state, 'model', models[field]):
                    del models[field]
        for option, kind in controls:
            def accept(value):
                return self.accepts(state, kind, value)
            if 'options' in option:
                option['options'] = filter_choices(option['options'], accept)
            for key in ('currentValue', 'defaultValue', 'default'):
                if key in option and not accept(option[key]):
                    del option[key]


def relay_acp(process, failures, policy=None):
    """Preserve JSONL traffic outside model selection and correlated failures."""
    protocol = threading.Lock()

    def emit(line):
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()

    def encode(message):
        return json.dumps(message, separators=(',', ':')).encode() + b'\n'

    stopped = threading.Event()
    input_fd = sys.stdin.fileno()
    # Do not forward a partial JSON object past model validation. Leave room
    # for large ACP prompt attachments while bounding both line buffers.
    line_limit = 16 * 1024 * 1024

    def parse(line):
        try:
            return json.loads(line)
        except (ValueError, UnicodeError, RecursionError):
            return None

    def incoming():
        pending = bytearray()
        limit = line_limit + 1

        def forward(line):
            message = parse(line)
            if policy and not isinstance(message, dict):
                return
            if isinstance(message, dict):
                with protocol:
                    refusal = policy.client(message) if policy else None
                    if refusal:
                        emit(encode(refusal))
                        return
                    failures.client(message)
            process.stdin.write(line)
            process.stdin.flush()

        try:
            while not stopped.is_set():
                if not select.select([input_fd], [], [], 0.1)[0]:
                    continue
                chunk = os.read(input_fd, 65536)
                if not chunk:
                    if pending:
                        forward(bytes(pending))
                    break
                pending.extend(chunk)
                while pending:
                    newline = pending.find(b'\n', 0, limit)
                    if newline < 0 and len(pending) < limit:
                        break
                    if newline < 0:
                        return
                    length = newline + 1
                    forward(bytes(pending[:length]))
                    del pending[:length]
        except (BrokenPipeError, OSError):
            pass
        finally:
            try:
                process.stdin.close()
            except OSError:
                pass
    reader = threading.Thread(target=incoming, daemon=True)
    reader.start()
    try:
        while True:
            line = process.stdout.readline(line_limit + 1)
            if len(line) > line_limit:
                raise SystemExit('ACP response exceeds the relay limit.')
            if not line:
                break
            message = parse(line)
            if message is None:
                # An unobserved chunk might contain additional answer text.
                with failures.lock:
                    for current in failures.pending.values():
                        current['payment'] = None
            with protocol:
                changed = policy and isinstance(message, dict) and policy.child(message)
                transformed = failures.child(message) if message is not None else message
                emit(encode(transformed) if changed or transformed is not message else line)
    finally:
        stopped.set()
        reader.join(timeout=1)


def is_acp_invocation(argv):
    """Recognize ACP after known global options, without changing CLI arguments."""
    arguments = iter(argv[1:])
    if not argv[1:]:
        return True
    for argument in arguments:
        if argument in ('--model', '--agent-endpoint'):
            if next(arguments, None) is None:
                return False
        elif argument.startswith(('--model=', '--agent-endpoint=')):
            continue
        elif argument in ('--use-system-ca', '--no-use-system-ca'):
            continue
        else:
            # Unknown options and other commands keep the original CLI I/O path.
            return argument == 'acp'
    return False


def build_argv(executable, argv, env):
    """Command line for the CLI: the caller's arguments plus the hub's agent endpoint."""
    passthrough = list(argv[1:]) or ["acp"]
    endpoint = (env.get(ENDPOINT_VAR) or "").strip()
    if not endpoint:
        return [executable, *passthrough]
    # Pooled auth must never go to a caller-supplied upstream endpoint.
    filtered = []
    arguments = iter(passthrough)
    for argument in arguments:
        if argument == "--agent-endpoint":
            next(arguments, None)
        elif not argument.startswith("--agent-endpoint="):
            filtered.append(argument)
    passthrough = filtered
    return [executable, *passthrough, "--agent-endpoint", endpoint]


def pooled_config_dir(env, home=None):
    """Config directory for a pooled session, created on demand.

    Kept apart from the machine's own `~/.cursor` so the wrapper never edits settings the
    user owns. Pooled sessions always use this directory to guarantee HTTP/1.
    """
    base = Path(home) if home is not None else Path.home()
    directory = base / POOLED_CONFIG_DIR
    directory.mkdir(parents=True, exist_ok=True)
    config = directory / "cli-config.json"
    if not config.exists() or config.read_text(encoding="utf-8") != POOLED_CONFIG:
        config.write_text(POOLED_CONFIG, encoding="utf-8")
    return directory


def build_env(env, home=None):
    """Environment for the CLI: pooled sessions get the HTTP/1 agent config."""
    result = dict(env)
    if not (result.get(ENDPOINT_VAR) or "").strip():
        return result
    # CURSOR_CONFIG_DIR does not namespace macOS Keychain. The CLI persists API-key
    # auth there and can clear it on rejection, replacing the user's normal login.
    # Pooled auth must remain ephemeral, including when callers provide a config dir.
    result["AGENT_CLI_CREDENTIAL_STORE"] = "memory"
    result[CONFIG_DIR_VAR] = str(pooled_config_dir(result, home))
    return result


def main(argv=None):
    argv = list(sys.argv if argv is None else argv)
    executable = shutil.which(CURSOR_BINARY)
    if not executable:
        sys.exit(f"{CURSOR_BINARY} executable unavailable")
    env = build_env(os.environ)
    if env.get("CURSOR_POOL_RPC_GATEWAY") == "1" and env.get(ENDPOINT_VAR):
        run_gateway(executable, argv, env)
        return
    command = build_argv(executable, argv, env)
    os.execve(command[0], command, env)


def watch_client_disconnect(client, upstream, stopped, disconnected=None):
    """Cancel a quiet upstream when its local consumer disappears."""
    while not stopped.wait(0.25):
        try:
            if not select.select([client], [], [], 0)[0]:
                continue
            # Peek only: a subsequent HTTP request must remain untouched.
            if client.recv(1, socket.MSG_PEEK):
                continue
        except (OSError, ValueError):
            pass
        if disconnected is not None:
            disconnected.set()
        try:
            upstream.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        return


class LoopbackHTTPServer(http.server.ThreadingHTTPServer):
    def __init__(self, handler):
        super().__init__(("127.0.0.1", 0), handler)

    def server_bind(self):
        # HTTPServer calls getfqdn even for numeric loopback. Keep the actual
        # bound address and ephemeral port without blocking on reverse DNS.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address


def run_gateway(executable, argv, env):
    """Translate arbitrary Cursor RPC paths to BB's one exact gateway route."""
    target = urlsplit(env[ENDPOINT_VAR].rstrip("/"))
    if target.scheme not in ("http", "https") or not target.hostname or target.query or target.fragment or target.username:
        raise SystemExit("Invalid Cursor pool endpoint")
    failures = AcpPoolFailures()
    acp = is_acp_invocation(argv)
    listing = '--list-models' in argv[1:]
    if listing and argv[1:] != ['--list-models']:
        raise SystemExit('Model listing accepts no other arguments.')
    # Fast is a variant in the pool. A second flag must not upgrade a
    # verified ID or route an ACP launch around the protocol relay.
    if 'acp' in argv[1:] and any(arg == '--fast' or arg.startswith('--fast=') for arg in argv[1:]):
        raise SystemExit('Select an included Cursor variant explicitly.')
    selected = []
    for i, arg in enumerate(argv[1:], 1):
        if arg == '--model':
            selected.append(argv[i+1] if i+1 < len(argv) else '')
        elif arg.startswith('--model='):
            selected.append(arg.split('=', 1)[1])
    if acp or listing or selected:
        allowed = IncludedModels(included_ids(target, env))
        if (listing or selected) and not allowed.ids:
            raise SystemExit(MODEL_NOT_INCLUDED if env.get('CURSOR_API_KEY') else WITHOUT_POOL)
        if selected:
            model = selected[0]
            included = allowed.permits(model) if '[' in model else allowed.cli(model)
            if len(selected) != 1 or not included:
                raise SystemExit(MODEL_NOT_INCLUDED)
        policy = ModelPolicy(allowed, selected[0] if selected else None)

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass  # Never log requests, tokens, bodies or credentials to ACP stdout.

        def handle(self):
            try:
                super().handle()
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_GET(self):
            self.forward()

        def do_POST(self):
            self.forward()

        def forward(self):
            parsed = urlsplit(self.path)
            rpc_path = parsed.path.lstrip("/")
            if parsed.query or parsed.scheme or parsed.netloc or not rpc_path:
                self.send_error(400, "Invalid RPC path")
                return
            connection = None
            watcher = None
            stream_key = None
            stopped = threading.Event()
            disconnected = threading.Event()
            prompt = failures.begin_model_request(rpc_path)
            pool_id = None
            completion = None
            bytes_read = 0
            body_outcome = None
            try:
                limit = 16 * 1024 * 1024
                if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                    chunks, size = [], 0
                    while True:
                        n = int(self.rfile.readline(128).strip().split(b";")[0], 16)
                        if n < 0 or size + n > limit:
                            self.send_error(413)
                            return
                        if not n:
                            while self.rfile.readline(8192).strip():
                                pass
                            break
                        chunks.append(self.rfile.read(n))
                        size += n
                        self.rfile.read(2)
                    body = b"".join(chunks)
                else:
                    length = int(self.headers.get("Content-Length", "0"))
                    if length < 0 or length > limit:
                        self.send_error(413)
                        return
                    body = self.rfile.read(length)
                headers = {k: v for k, v in self.headers.items() if k.lower() not in {
                    "host", "connection", "content-length", "transfer-encoding", "x-bb-cursor-rpc-path"}}
                # Only mirror a credential supplied by this caller. The local
                # gateway must never lend its environment token to a peer.
                pool_header = "x-bb-account-pool-token"
                authorization = self.headers.get("Authorization", "")
                if pool_header not in self.headers and authorization.lower().startswith("bearer "):
                    headers[pool_header] = authorization[7:]
                if rpc_path == "auth/exchange_user_api_key":
                    path = target.path + "/" + rpc_path
                else:
                    path = target.path + "/rpc"
                    headers["x-bb-cursor-rpc-path"] = rpc_path
                connection_type = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
                connection = connection_type(target.hostname, target.port, timeout=120)
                connection.request(self.command, path, body=body, headers=headers)
                # Keep the deadline for connecting and receiving headers only.
                # getresponse() can detach this socket for Connection: close.
                upstream_socket = connection.sock
                def close_owned_stream():
                    disconnected.set()
                    try:
                        upstream_socket.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                stream_key = failures.register_model_stream(prompt, close_owned_stream)
                response = connection.getresponse()
                if prompt is not None:
                    failures.model_response(rpc_path, response.getheader('x-bb-pool-error'), prompt)
                raw_pool_id = response.getheader('x-bb-pool-request-id', '')
                pool_id = raw_pool_id if re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', raw_pool_id) else None
                with failures.lock:
                    if prompt is not None or re.fullmatch(r'agent\.v[0-9]+\.AgentService/Run(?:SSE|Poll)?', rpc_path):
                        failures.note('model_headers', poolRequestId=pool_id, tokenPresent=prompt is not None, pendingCount=len(failures.pending))
                content_type = response.getheader('content-type', '').split(';')[0].strip().lower()
                completion = ConnectCompletion() if content_type in {
                    'application/connect+proto', 'application/connect+json', 'text/event-stream'} else None
                self.send_response(response.status)
                for k, v in response.getheaders():
                    if k.lower() not in {"content-length", "connection", "transfer-encoding"}:
                        self.send_header(k, v)
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                # Cursor streams can be quiet while a model or tool is running.
                # Their lifetime follows the consumer rather than a read timer.
                upstream_socket.settimeout(None)
                watcher = threading.Thread(target=watch_client_disconnect,
                    args=(self.connection, upstream_socket, stopped, disconnected), daemon=True)
                watcher.start()
                while True:
                    try:
                        chunk = response.read1(8192)
                    except (OSError, http.client.HTTPException):
                        body_outcome = 'downstream_disconnect' if disconnected.is_set() else 'read_error'
                        if response.status == 200 and not disconnected.is_set() and not (completion and completion.complete):
                            failures.model_interrupted(prompt)
                        raise
                    if not chunk:
                        body_outcome = 'downstream_disconnect' if disconnected.is_set() else 'eof'
                        if response.status == 200 and completion and not completion.complete and not disconnected.is_set():
                            failures.model_interrupted(prompt)
                        break
                    bytes_read += len(chunk)
                    if completion:
                        completion.feed(chunk)
                    self.wfile.write(("%x\r\n" % len(chunk)).encode() + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception:
                if not self.wfile.closed:
                    # Keep ACP stdout exclusively for the child protocol.
                    print("Cursor pool gateway connection failed", file=sys.stderr)
                self.close_connection = True
            finally:
                failures.unregister_model_stream(stream_key)
                if body_outcome and re.fullmatch(r'agent\.v[0-9]+\.AgentService/Run(?:SSE|Poll)?', rpc_path):
                    failures.body_trace(prompt, pool_id, body_outcome, completion, bytes_read)
                stopped.set()
                if watcher:
                    watcher.join(timeout=1)
                if connection:
                    connection.close()

    server = LoopbackHTTPServer(Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    local_env = dict(env)
    local_env[ENDPOINT_VAR] = "http://127.0.0.1:%d" % server.server_port
    command = build_argv(executable, argv, local_env)
    streams = {'stdin': subprocess.PIPE, 'stdout': subprocess.PIPE} if acp else {}
    if listing:
        streams = {'stdout': subprocess.PIPE}
    process = subprocess.Popen(command, env=local_env, **streams)
    def stop(signum, _frame):
        process.send_signal(signum)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        if listing:
            output = process.stdout.read(1024 * 1024 + 1)
            if len(output) > 1024 * 1024:
                raise SystemExit('Cursor model catalog is too large.')
            rows = list(allowed.listing(output.decode('utf-8', 'replace').splitlines()))
            if process.wait() != 0:
                raise SystemExit('Cursor model catalog unavailable.')
            if not rows:
                raise SystemExit(MODEL_NOT_INCLUDED)
            print('\n'.join(rows))
        elif acp:
            relay_acp(process, failures, policy)
        code = process.wait()
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        server.shutdown()
        server.server_close()
    raise SystemExit(code if code >= 0 else 128 - code)


if __name__ == "__main__":
    main()
