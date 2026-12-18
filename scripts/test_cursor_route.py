"""Cursor launcher checks with a synthetic CLI and local HTTP hub only."""
import errno
import http.client
import http.server
import importlib.util
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
import io

WRAPPER = Path(__file__).resolve().parents[1] / "plugins/account-pool-balanced/scripts/cursor-route.py"
spec = importlib.util.spec_from_file_location("cursor_route", WRAPPER)
route = importlib.util.module_from_spec(spec)
spec.loader.exec_module(route)


def setUpModule():
    # Guard every fixture bind, including on machines with a fast resolver.
    # Replace only http.server's reference, leaving socket itself untouched.
    patcher = mock.patch.object(http.server, 'socket', wraps=http.server.socket)
    resolver = patcher.start()
    unittest.addModuleCleanup(patcher.stop)
    resolver.getfqdn.side_effect = AssertionError('Unexpected loopback name lookup')


class SplitModelSelectionTest(unittest.TestCase):
    def setup_picker(self, ids, fast, model='grok-4.7'):
        self.policy = route.ModelPolicy(route.IncludedModels(ids), None)
        self.call(1, 'session/load')
        choices = [model, 'composer-2.5', 'default', 'outside']
        self.picker = {'id':'engine', 'category':'model', 'currentValue':model, 'defaultValue':model,
                       'options':[{'group':'native','options':[{'value':v} for v in choices]}]}
        self.legacy = {'currentModelId':model, 'defaultModelId':model,
                       'availableModels':[{'modelId':v} for v in choices]}
        self.policy.child({'id':1, 'result':{'models':self.legacy, 'configOptions':[
            self.picker, {'id':'reasoning_effort','category':'thought_level','currentValue':'medium'},
            {'id':'fast','currentValue':fast}]}})

    def call(self, identifier, method, **params):
        return self.policy.client({'id':identifier, 'method':method,
                                   'params':{'sessionId':'sample', **params}})

    def test_split_model_variant_only(self):
        for fast, slug in [('false','grok-4.7-medium'), ('true','grok-4.7-medium-fast')]:
            with self.subTest(slug=slug):
                self.setup_picker([slug], fast)
                self.assertIsNone(self.call(2,'session/prompt'))
                self.assertEqual(self.picker['options'],[{'group':'native','options':[{'value':'grok-4.7'}]}])
                self.assertEqual(self.picker['currentValue'],'grok-4.7')
                self.assertEqual(self.picker['defaultValue'],'grok-4.7')
                self.assertEqual(self.legacy, {'currentModelId':'grok-4.7','defaultModelId':'grok-4.7',
                                               'availableModels':[{'modelId':'grok-4.7'}]})
                self.assertIsNone(self.call(3,'session/set_config_option',configId='engine',value='grok-4.7'))
                self.policy.child({'id':3,'result':None})
                self.assertIsNone(self.call(4,'session/set_model',modelId='grok-4.7'))
                self.policy.child({'id':4,'result':{}})
                self.assertIsNone(self.call(5,'session/prompt'))

    def test_split_model_no_bare_fallback(self):
        for fast, other in [('true','grok-4.7-medium'), ('false','grok-4.7-high')]:
            with self.subTest(fast=fast):
                self.setup_picker(['grok-4.7',other], fast)
                self.assertEqual(self.picker['options'],[])
                self.assertNotIn('currentValue',self.picker)
                self.assertNotIn('defaultValue',self.picker)
                self.assertEqual(self.legacy,{'availableModels':[]})
                self.assertIsNotNone(self.call(2,'session/set_config_option',configId='engine',value='grok-4.7'))
                self.assertIsNotNone(self.call(3,'session/set_model',modelId='grok-4.7'))
                self.assertIsNotNone(self.call(4,'session/prompt'))

    def test_split_model_partial_parameters_keep_other_controls(self):
        self.setup_picker(['grok-4.7','grok-4.7-medium','composer-2.5-fast'], 'true')
        for value in ('grok-4.7[context=256k]', 'grok-4.7[reasoning_effort=medium]'):
            self.assertIsNotNone(self.call(2,'session/set_model',modelId=value))
        self.assertIsNone(self.call(3,'session/set_model',modelId='composer-2.5[fast=true]'))
        self.policy.child({'id':3,'result':None})
        self.assertIsNone(self.call(4,'session/prompt'))

    def test_split_model_switch_drops_only_inapplicable_settings(self):
        for target, slug in [('composer-2.5','composer-2.5-fast'), ('default','default')]:
            with self.subTest(target=target):
                self.setup_picker(['grok-4.7-medium-fast',slug], 'true')
                self.assertIn({'value':target},self.picker['options'][0]['options'])
                self.assertIsNone(self.call(2,'session/set_model',modelId=target))
                self.policy.child({'id':2,'result':None})
                self.assertIsNone(self.call(3,'session/prompt'))
        self.setup_picker(['grok-4.7-medium-fast','composer-2.5'], 'true')
        self.assertIsNotNone(self.call(2,'session/set_model',modelId='composer-2.5'))
        self.setup_picker(['grok-4.7-medium','composer-2.5'], 'false')
        self.assertIsNone(self.call(3,'session/set_config_option',configId='engine',value='composer-2.5'))
        self.policy.child({'id':3,'result':{}})
        self.assertIsNone(self.call(4,'session/prompt'))


class UsageRetryTest(unittest.TestCase):
    def setUp(self):
        self.target = mock.Mock(scheme='https', hostname='synthetic', port=None, path='')
        self.env = dict(CURSOR_API_KEY='synthetic', CURSOR_POOL_INCLUDED_MODELS='example')
        self.now = 0.0
        self.clock = self.patch(route, 'time')
        self.clock.monotonic.side_effect = lambda: self.now
        self.clock.time.return_value = 0
        self.clock.sleep.side_effect = self.advance
        self.transport = self.patch(http.client, 'HTTPSConnection')
        self.events = []
        self.connections = []
        self.transport.side_effect = self.connect

    def patch(self, obj, name):
        patcher = mock.patch.object(obj, name)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def advance(self, seconds):
        self.now += seconds

    def connect(self, host, port, timeout):
        connection = mock.Mock()
        self.connections.append(connection)
        event = self.events.pop(0)
        if isinstance(event, Exception):
            connection.request.side_effect = event
        else:
            status, retry_after = event if isinstance(event, tuple) else (200, None)
            response = mock.MagicMock(status=status, length=0)
            response.__enter__.return_value = response
            response.getheader.side_effect = lambda key: retry_after if key.lower() == 'retry-after' else None
            response.read.return_value = event if isinstance(event, bytes) else b''
            connection.getresponse.return_value = response
        return connection

    def check(self, events, expected, delays):
        self.events = list(events)
        self.connections.clear()
        self.clock.sleep.reset_mock()
        try:
            actual = route.included_ids(self.target, self.env)
        except SystemExit as error:
            actual = error.code
        self.assertEqual(actual, expected)
        self.assertEqual(len(self.connections), 1 + len(delays))
        self.assertEqual(self.clock.sleep.call_args_list, [mock.call(d) for d in delays])
        for connection in self.connections:
            connection.close.assert_called_once()

    def test_transient_recovery(self):
        for event in (TimeoutError(), ConnectionResetError(), http.client.RemoteDisconnected(),
                      OSError(errno.ENETUNREACH, 'offline'), socket.gaierror(socket.EAI_AGAIN, 'temporary'),
                      (502, None), (503, None), (504, None), (429, 'invalid')):
            with self.subTest(event=event):
                self.check([event, (503, None), b'{"autoBucketModels":["example","other"]}'],
                           {'example'}, [0.25, 0.5])
        self.assertTrue(all(10 <= call.kwargs['timeout'] <= 12 for call in self.transport.call_args_list))

    def test_retry_after(self):
        for hint in ('2', 'Thu, 01 Jan 1970 00:00:02 GMT'):
            self.check([(429, hint), b'{}'], {'example'}, [2])
        self.check([(503, '0'), b'{}'], {'example'}, [0.25])
        for hint in ('60', '9' * 5000):
            self.check([(429, hint), b'{}'], route.USAGE_UNAVAILABLE, [])

    def test_terminal_responses(self):
        for event in ((500, None), (408, None), (307, None), (400, None), b'', b'{',
                      b'{"autoBucketModels":[]}', b'{"success":false}', PermissionError(),
                      socket.gaierror(socket.EAI_NONAME, 'unknown'), ssl.SSLCertVerificationError(),
                      http.client.IncompleteRead(b''), http.client.BadStatusLine('bad')):
            with self.subTest(event=event):
                self.check([event, b'{}'], route.USAGE_UNAVAILABLE, [])
        for status in (401, 403):
            self.check([(502, None), (status, None), b'{}'], route.USAGE_AUTH_DENIED, [0.25])
        self.check([b'{"autoBucketModels":["other"]}', b'{}'], set(), [])
        self.check([(504, None)] * 4, route.USAGE_UNAVAILABLE, [0.25, 0.5])

    def test_backoff_cannot_exceed_budget(self):
        with mock.patch.object(route, 'USAGE_BUDGET', 1):
            self.check([(429, '1'), b'{}'], route.USAGE_UNAVAILABLE, [])

    def test_expired_connection_cannot_send(self):
        def slow(host, port, timeout):
            connection = self.connect(host, port, timeout)
            connection.connect.side_effect = lambda: self.advance(timeout)
            return connection

        self.transport.side_effect = slow
        self.check([b'{}'] * 3, route.USAGE_UNAVAILABLE, [0.25, 0.5])
        for connection in self.connections:
            connection.request.assert_not_called()

    def test_static_without_key(self):
        self.env.pop('CURSOR_API_KEY')
        self.assertEqual(route.included_ids(self.target, self.env), {'example'})
        self.transport.assert_not_called()

    def test_startup_budget(self):
        def slow(host, port, timeout):
            connection = self.connect(host, port, timeout)
            connection.request.side_effect = lambda *args, **kwargs: self.advance(timeout)
            return connection

        self.transport.side_effect = slow
        self.check([(504, None), (503, None), b'{}'], route.USAGE_UNAVAILABLE, [0.25, 0.5])
        self.assertEqual(self.now, 25)
        self.assertEqual([call.kwargs['timeout'] for call in self.transport.call_args_list],
                         [10, 10, 4.25])


class PooledCatalogTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        cli = Path(tmp.name) / 'cursor-agent'
        cli.write_text('#!' + sys.executable + '\n' + r"""
import json, sys
from pathlib import Path
Path(__file__).with_suffix('.started').touch()
if '--list-models' in sys.argv:
    print('Available models')
    print('composer-2.5 - Composer 2.5')
    print('cursor-grok-4.6-medium - Grok Medium')
    print('auto - Auto (default)')
    print('\x1b[32mexample-medium\x1b[0m - Example (current, default)')
    print('example-high-fast - Example High Fast')
    print('example-medium-fast - Example Medium Fast')
    print('outside - example-medium')
    print('Tip: use --model outside')
    for n in range(52):
        print('other-%s - Other' % n)
else:
    for line in sys.stdin:
        r = json.loads(line)
        if r['method'] == 'session/new':
            result = {'sessionId':'sample','models':{'currentModelId':'outside',
                'availableModels':[{'modelId':'outside'},{'modelId':'example-medium'}]}}
        elif r['method'] == 'session/set_model':
            result = {'models':{'currentModelId':r['params']['modelId']}}
        else:
            result = {'stopReason':'end_turn'}
        print(json.dumps({'id':r['id'],'result':result}),flush=True)
""")
        cli.chmod(0o755)
        self.started = cli.with_suffix('.started')
        self.calls = []
        self.remote = False
        self.payload = {'autoBucketModels':['default','example-medium','example-high-fast'],
                        'displayMessage':'synthetic-private'}
        self.status = 200
        self.drip = False
        fixture = self

        class Hub(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                valid = self.headers.get_all('x-bb-account-pool-token') == ['synthetic']
                auth = self.headers.get_all('authorization', [])
                fixture.calls.append((self.path, self.headers.get('x-bb-cursor-rpc-path'),
                                      self.headers.get('connect-protocol-version'),
                                      self.headers.get('content-type'),
                                      valid and auth == (['Bearer machine'] if fixture.remote else []),
                                      self.rfile.read(int(self.headers['content-length']))))
                status = fixture.status.pop(0) if isinstance(fixture.status, list) else fixture.status
                self.send_response(status if valid else 401)
                self.send_header('Location', '/elsewhere')
                self.end_headers()
                if fixture.drip:
                    try:
                        for _ in range(75):
                            self.wfile.write(b' ')
                            time.sleep(0.02)
                    except OSError:
                        fixture.disconnected.set()
                        return
                self.wfile.write(fixture.payload if isinstance(fixture.payload, bytes)
                                 else json.dumps(fixture.payload).encode())

        started = time.monotonic()
        self.hub = hub = route.LoopbackHTTPServer(Hub)
        self.bind_elapsed = time.monotonic() - started
        threading.Thread(target=hub.serve_forever, daemon=True).start()
        self.addCleanup(hub.server_close)
        self.addCleanup(hub.shutdown)
        self.env = dict(HOME=tmp.name, PATH=tmp.name, CURSOR_API_KEY='synthetic',
                        CURSOR_API_ENDPOINT=f'http://127.0.0.1:{hub.server_port}/cursor',
                        CURSOR_POOL_RPC_GATEWAY='1')

    def launch(self, *args, **env):
        return subprocess.run([sys.executable, str(WRAPPER), *args], env={**self.env, **env},
                              input='', text=True, capture_output=True, timeout=10)

    def through_machine_proxy(self):
        fixture = self
        self.remote = True
        self.requests = []

        class Proxy(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                fixture.requests.append((self.command, self.path, 'Authorization' in self.headers))
                del self.headers['Authorization']
                self.headers['Authorization'] = 'Bearer machine'
                body = self.rfile.read(int(self.headers['Content-Length']))
                conn = http.client.HTTPConnection(*fixture.hub.server_address, timeout=3)
                try:
                    conn.request('POST', self.path, body, dict(self.headers))
                    response = conn.getresponse()
                    self.send_response(response.status)
                    self.send_header('Location', '/elsewhere')
                    data = response.read()
                    self.send_header('Content-Length', str(len(data) + int(fixture.truncated)))
                    self.end_headers()
                    self.wfile.write(data)
                finally:
                    conn.close()

            def do_GET(self):
                fixture.requests.append((self.command, self.path, 'Authorization' in self.headers))
                self.send_error(404)

        self.truncated = False
        proxy = route.LoopbackHTTPServer(Proxy)
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        self.addCleanup(proxy.server_close)
        self.addCleanup(proxy.shutdown)
        self.env['CURSOR_API_ENDPOINT'] = f'http://127.0.0.1:{proxy.server_port}/cursor'

    def test_usage_deadline_interrupts_drip(self):
        # Each byte arrives well inside the socket timeout, even on a closing connection.
        self.drip = True
        self.disconnected = threading.Event()
        target = route.urlsplit(self.env['CURSOR_API_ENDPOINT'])
        with mock.patch.object(route, 'USAGE_BUDGET', 0.4):
            started = time.monotonic()
            with self.assertRaises(SystemExit) as failure:
                route.included_ids(target, self.env)
            self.assertEqual(failure.exception.code, route.USAGE_UNAVAILABLE)
            self.assertLess(time.monotonic() - started, 1.2)
            self.assertTrue(self.disconnected.wait(0.5))
            self.assertEqual(len(self.calls), 1)

    def test_remote_usage_retries(self):
        self.through_machine_proxy()
        self.status = [503, 502, 200]
        result = self.launch('--model', 'example-medium', 'acp')
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))
        self.assertTrue(self.started.exists())
        self.assertEqual(self.calls, [('/cursor/rpc', route.USAGE_RPC, '1', 'application/json', True, b'{}')] * 3)
        self.started.unlink()
        self.status = [504, 403, 200]
        self.check_refusal(['--list-models'], route.USAGE_AUTH_DENIED)
        self.assertEqual(self.status, [200])
        self.status = [503, 503, 503, 200]
        self.check_refusal(['--model', 'example-medium', 'acp'], route.USAGE_UNAVAILABLE,
                           CURSOR_POOL_INCLUDED_MODELS='example-medium')
        self.assertEqual(self.status, [200])

    def test_remote_usage_selection(self):
        self.through_machine_proxy()
        models = ['composer-2.5', 'cursor-grok-4.6-medium']
        self.payload = {'autoBucketModels': models, 'displayMessage': 'synthetic-private'}
        result = self.launch('--list-models')
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), ['composer-2.5 - Composer 2.5',
                                                       'cursor-grok-4.6-medium - Grok Medium'])
        self.assertEqual(result.stderr, '')
        for model in models:
            self.started.unlink()
            result = self.launch('--model', model, 'acp')
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))
            self.assertTrue(self.started.exists())
        self.assertEqual(self.requests, [('POST', '/cursor/rpc', False)] * 3)
        self.assertEqual(self.calls, [('/cursor/rpc', route.USAGE_RPC, '1', 'application/json', True, b'{}')] * 3)

    def check_refusal(self, args, reason, **env):
        result = self.launch(*args, **env)
        self.assertFalse(self.started.exists())
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        self.assertEqual(result.stderr, reason + '\n')

    def test_remote_usage_failures(self):
        self.through_machine_proxy()
        denied = '[CURSOR_USAGE_AUTH_DENIED] Cursor subscription check authorization denied.'
        unavailable = '[CURSOR_USAGE_UNAVAILABLE] Cursor subscription check unavailable.'
        model = 'composer-2.5'
        valid = {'autoBucketModels': [model], 'displayMessage': 'synthetic-private'}
        cases = [
            (401, valid, denied), (403, valid, denied), (500, valid, unavailable),
            (307, valid, unavailable), (302, valid, unavailable),
            (200, b'synthetic-private', unavailable), (200, {'success': False}, unavailable),
            (200, {**valid, 'error': 'synthetic-private'}, unavailable),
            (200, {**valid, 'success': 0}, unavailable),
            (200, b'{"value":NaN,"autoBucketModels":["composer-2.5"]}', unavailable),
            (200, b'{"autoBucketModels":[],"autoBucketModels":["composer-2.5"]}', unavailable),
            (200, b' ' * (1024 * 1024) + json.dumps(valid).encode(), unavailable),
        ]
        for value in (None, [], model, [model, None], [model, '*'], [model, ''], [model, 'MixedCase'], [model] * 2049):
            cases.append((200, {'autoBucketModels': value}, unavailable))
        for self.status, self.payload, reason in cases:
            for args in (['--list-models'], ['--model', model, 'acp']):
                with self.subTest(status=self.status, args=args, request=len(self.requests)):
                    self.check_refusal(args, reason, CURSOR_POOL_INCLUDED_MODELS=model)
        self.assertEqual(self.requests, [('POST', '/cursor/rpc', False)] * (2 * len(cases)))
        self.payload = valid
        for args in (['--list-models'], ['--model', model, 'acp']):
            self.check_refusal(args, denied, CURSOR_API_KEY='synthetic-wrong')
        self.truncated = True
        for args in (['--list-models'], ['--model', model, 'acp']):
            self.check_refusal(args, unavailable)

    def test_remote_model_exclusion(self):
        self.through_machine_proxy()
        excluded = '[CURSOR_MODEL_NOT_INCLUDED] Model not included in the Cursor pool.'
        self.payload = {'autoBucketModels': ['composer-2.5']}
        self.check_refusal(['--model', 'cursor-grok-4.6-medium', 'acp'], excluded)
        for args in (['--list-models'], ['--model', 'composer-2.5', 'acp']):
            self.check_refusal(args, excluded, CURSOR_POOL_INCLUDED_MODELS='outside')
        self.assertEqual(len(self.calls), 3)
        self.payload = {}
        for args in (['--list-models'], ['--model', 'composer-2.5', 'acp']):
            self.check_refusal(args, '[CURSOR_USAGE_UNAVAILABLE] Cursor subscription check unavailable.')

    def test_usage_transport_failure(self):
        for error in (TimeoutError, ConnectionError):
            for args in (['--list-models'], ['--model', 'example-medium', 'acp']):
                with mock.patch.object(http.client.HTTPConnection, 'request', side_effect=error('synthetic-private')), \
                        mock.patch.object(route.subprocess, 'Popen') as child, self.assertRaises(SystemExit) as failure:
                    route.run_gateway('cursor-agent', ['cursor-route', *args], self.env)
                child.assert_not_called()
                self.assertEqual(failure.exception.code, '[CURSOR_USAGE_UNAVAILABLE] Cursor subscription check unavailable.')

    def test_loopback_listener_and_synthetic_cli_startup(self):
        host, port = self.hub.socket.getsockname()
        self.assertEqual(host, '127.0.0.1')
        self.assertGreater(port, 0)
        self.assertEqual((self.hub.server_name, self.hub.server_port), (host, port))

        # Compare cold starts on the same runner without timing a real DNS lookup.
        started = time.monotonic()
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as tcp:
            tcp.bind(('127.0.0.1', 0))
            tcp_elapsed = time.monotonic() - started
        started = time.monotonic()
        subprocess.run([sys.executable, '-c', 'pass'], env=self.env, check=True,
                       capture_output=True, timeout=10)
        python_elapsed = time.monotonic() - started
        started = time.monotonic()
        cli = subprocess.run(['cursor-agent', '--list-models'], env=self.env, check=True,
                             capture_output=True, text=True, timeout=10)
        cli_elapsed = time.monotonic() - started
        self.assertIn('other-51', cli.stdout)
        print(f'tcp={tcp_elapsed:.4f}s http={self.bind_elapsed:.4f}s '
              f'python={python_elapsed:.4f}s cli={cli_elapsed:.4f}s', file=sys.stderr)

    def test_exact_profile_intersection_and_passthrough(self):
        result = self.launch('--list-models')
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), ['auto - Auto (default)',
            'example-medium - Example (current, default)', 'example-high-fast - Example High Fast'])
        self.assertEqual(self.calls, [('/cursor/rpc','aiserver.v1.DashboardService/GetCurrentPeriodUsage',
                                       '1','application/json',True,b'{}')])
        self.assertEqual(result.stderr, '')
        self.payload = {'autoBucketModels':['outside']}
        self.assertEqual(self.launch('--list-models').stdout, 'outside - example-medium\n')
        self.assertIn('other-51', self.launch('--list-models', CURSOR_API_ENDPOINT='').stdout)
        self.assertEqual(len(self.calls), 2)

    def test_unknown_metadata_and_explicit_restriction(self):
        self.assertEqual(self.launch('--list-models', CURSOR_POOL_INCLUDED_MODELS='default,outside').stdout,
                         'auto - Auto (default)\n')
        self.payload = {}
        self.assertEqual(self.launch('--list-models').stdout, '')
        self.assertEqual(self.launch('--list-models', CURSOR_POOL_INCLUDED_MODELS='example-medium').stdout,
                         'example-medium - Example (current, default)\n')
        self.payload = {'autoBucketModels':['default']}
        self.status = 307
        self.assertEqual(self.launch('--list-models').stdout, '')
        self.assertEqual(len(self.calls), 4)
        self.status = 200
        for bad in ([], 'example-medium', [True], ['*'], ['example-medium', None]):
            self.payload = {'autoBucketModels':bad}
            self.assertEqual(self.launch('--list-models').stdout, '')

    def test_hidden_launch_flag_is_rejected_before_spawn(self):
        for args in (['--model','outside','acp'], ['--model=example-medium-fast','acp'],
                     ['--model','outside','--fast','acp'], ['--fast','acp'],
                     ['acp','--model=outside'], ['--model','example-medium','--model','outside','acp']):
            result = self.launch(*args)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn('outside', result.stderr)

    def test_relay_requires_explicit_selection_after_hidden_current(self):
        process = subprocess.Popen([sys.executable,str(WRAPPER),'acp'], env=self.env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        def call(i, method, **params):
            process.stdin.write(json.dumps({'jsonrpc':'2.0','id':i,'method':method,'params':params})+'\n')
            process.stdin.flush()
            import select
            self.assertTrue(select.select([process.stdout], [], [], 10)[0])
            reply = json.loads(process.stdout.readline())
            self.assertEqual(reply['id'], i)
            return reply
        try:
            setup = call(1,'session/new')['result']
            self.assertEqual(setup['models'], {'availableModels':[{'modelId':'example-medium'}]})
            self.assertIn('error', call(2,'session/prompt',sessionId='sample'))
            self.assertIn('error', call(3,'session/set_model',sessionId='sample',modelId='outside'))
            self.assertIn('result', call(4,'session/set_model',sessionId='sample',modelId='example-medium'))
            self.assertIn('result', call(5,'session/prompt',sessionId='sample'))
        finally:
            process.communicate(timeout=10)

    def test_variant_pairs_are_exact(self):
        allowed = route.IncludedModels(['default','example','example-fast','cursor-grok-4.6',
                                        'cursor-grok-4.6-medium','cursor-grok-4.6-high-fast'])
        for value in ('auto', 'default[]', 'example[fast=true]', 'grok-4.6[effort=medium,fast=false]',
                      'grok-4.6[fast=true,effort=high]'):
            self.assertTrue(allowed.permits(value), value)
        for value in ('example-extra','example[fast=true,fast=false]','example[context=1m]',
                      'grok-4.6[effort=high]', 'grok-4.6[effort=medium,fast=true]', 'grok-4.6[fast=1]'):
            self.assertFalse(allowed.permits(value), value)

    def test_native_reasoning_context_and_fast_are_one_variant(self):
        allowed = route.IncludedModels(['default', 'composer-2.5', 'composer-2.5-fast',
            'grok-4.7-medium', 'grok-4.7-high-fast', 'cursor-grok-4.5', 'cursor-grok-4.5-low-fast',
            'grok-4.5-xhigh', 'cursor-grok-4.6-low-fast'])
        for value in ('default[]', 'composer-2.5[fast=false]', 'composer-2.5[fast=true]',
                      'grok-4.7[context=256k,reasoning_effort=medium,fast=false]',
                      'grok-4.7[context=500k,reasoning_effort=high,fast=true]',
                      'grok-4.5[effort=low,fast=true]', 'grok-4.6[effort=low,fast=true]'):
            self.assertTrue(allowed.permits(value), value)
        for value in ('grok-4.7[context=500k,reasoning_effort=medium,fast=true]',
                      'grok-4.7[context=unknown,reasoning_effort=medium,fast=false]',
                      'grok-4.7[effort=medium,reasoning_effort=medium,fast=false]',
                      'grok-4.5[effort=xhigh,fast=false]', 'composer-2.5[context=256k]'):
            self.assertFalse(allowed.permits(value), value)

    def test_rejected_setter_and_stale_fast_cannot_authorize_a_prompt(self):
        policy = route.ModelPolicy(route.IncludedModels(['example', 'example-medium']), None)
        def request(i, name, **params):
            return policy.client({'id':i,'method':name,'params':{'sessionId':'sample',**params}})
        request(1, 'session/load')
        policy.child({'id':1,'result':{'configOptions':[
            {'id':'model','currentValue':'example'},
            {'id':'reasoning_effort','category':'thought_level','currentValue':'medium'},
            {'id':'fast','currentValue':'true'}]}})
        self.assertIsNotNone(request(2,'session/prompt'))
        self.assertIsNone(request(3,'session/set_config_option',configId='fast',value='false'))
        self.assertIsNotNone(request(4,'session/prompt'))
        policy.child({'id':3,'error':{'code':-32602,'message':'rejected'}})
        self.assertIsNotNone(request(5,'session/prompt'))
        self.assertIsNone(request(6,'session/set_config_option',configId='fast',value='false'))
        policy.child({'id':6,'result':None})
        self.assertIsNone(request(7,'session/prompt'))
        self.assertIsNotNone(request(8,'session/set_config_option',configId='reasoning_effort',value='high'))

    def test_grouped_options_updates_and_session_isolation(self):
        for method in ('session/new','session/load','session/resume','session/fork'):
            policy = route.ModelPolicy(route.IncludedModels(['example','example-medium','example-high-fast']), None)
            def request(i, name, **params):
                return policy.client({'id':i, 'method':name, 'params':{'sessionId':'one', **params}})
            request(1,method)
            options = [
                {'category':'model','id':'engine','type':'select','currentValue':'example','defaultValue':'paid',
                 'options':[{'group':'a','options':[{'value':'example'},{'value':'paid'}]},
                            {'group':'b','options':[{'value':'paid'}]}]},
                {'category':'thought_level','id':'depth','type':'select','currentValue':'medium',
                 'options':[{'value':'high'},{'value':'medium'}]},
                {'id':'fast','type':'select','currentValue':'false','options':[{'value':'true'},{'value':'false'}]},
                {'id':'mode','currentValue':'paid','options':[{'value':'paid'}]}]
            reply = {'id':1,'result':{'configOptions':options}}
            if method in ('session/new','session/fork'):
                reply['result']['sessionId']='one'
            policy.child(reply)
            self.assertEqual(options[0]['options'],[{'group':'a','options':[{'value':'example'}]}])
            self.assertNotIn('defaultValue',options[0])
            self.assertEqual(options[1]['options'],[{'value':'medium'}])
            self.assertEqual(options[2]['options'],[{'value':'false'}])
            self.assertEqual(options[3]['currentValue'],'paid')
            for key, value in [('depth','high'),('fast','true'),('engine','paid')]:
                self.assertIsNotNone(request(2,'session/set_config_option',configId=key,value=value))
            self.assertIsNone(request(3,'session/prompt'))
            update={'sessionUpdate':'config_option_update','configOptions':[
                {'id':'engine','category':'model','currentValue':'paid','options':[{'value':'paid'}]}]}
            policy.child({'method':'session/update','params':{'sessionId':'two','update':update}})
            self.assertNotIn('paid',json.dumps(update))
            self.assertIsNone(request(4,'session/prompt'))
            self.assertIsNotNone(request(5,'session/prompt',sessionId='two'))
            unrelated={'id':6,'result':{'models':{'currentModelId':'paid'}}}
            policy.child(unrelated)
            self.assertEqual(unrelated['result']['models']['currentModelId'],'paid')


class CursorRouteTest(unittest.TestCase):
    def test_gateway_binds_without_name_lookup(self):
        # Exercise the actual launcher in this process under the fixture guard.
        with mock.patch.object(route, 'signal'), mock.patch.object(route, 'subprocess') as child:
            child.Popen.return_value.wait.return_value = 0
            with self.assertRaises(SystemExit) as exit_status:
                route.run_gateway('cursor-agent', ['cursor-route', '-p', 'probe'],
                                  {'CURSOR_API_ENDPOINT': 'http://127.0.0.1:1/cursor'})
            self.assertEqual(exit_status.exception.code, 0)
            endpoint = child.Popen.call_args.kwargs['env']['CURSOR_API_ENDPOINT']
            self.assertRegex(endpoint, r'^http://127\.0\.0\.1:[1-9][0-9]*$')

    def test_payment_relay_with_global_model(self):
        with tempfile.TemporaryDirectory() as tmp:
            cli = Path(tmp) / 'cursor-agent'
            cli.write_text('#!' + sys.executable + '\n' + r"""
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    for text in ['\n', '\nAdd a pay', 'ment method to continue']:
        update = {'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}
        print(json.dumps({'jsonrpc':'2.0','method':'session/update',
            'params':{'sessionId':request['params']['sessionId'],'update':update}}), flush=True)
    print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'stopReason':'end_turn'}}), flush=True)
""")
            cli.chmod(0o755)
            request = {'jsonrpc':'2.0','id':'sample','method':'session/prompt',
                       'params':{'sessionId':'one','prompt':[{'type':'text','text':'Hello'}]}}
            result = subprocess.run([sys.executable, str(WRAPPER), '--model', 'composer-2.5', 'acp'],
                env=dict(HOME=tmp, PATH=tmp, CURSOR_POOL_INCLUDED_MODELS='composer-2.5', CURSOR_API_ENDPOINT='http://127.0.0.1:1/cursor',
                         CURSOR_POOL_RPC_GATEWAY='1'),
                input=json.dumps(request)+'\n', capture_output=True, text=True, timeout=15, check=True)
            self.assertEqual(result.stderr, '')
            self.assertEqual(json.loads(result.stdout.splitlines()[-1]), {
                'jsonrpc':'2.0','id':'sample','error':{'code':-32603,
                'message':'[CURSOR_PAYMENT_REQUIRED] Cursor payment required.'}})

    def test_payment_only_for_complete_agent_text(self):
        phrase = 'Add a payment method to continue'
        prompt = {'method':'session/prompt','id':1,'params':{'sessionId':'one'}}
        end = {'id':1,'result':{'stopReason':'end_turn'}}

        def chunk(text, kind='agent_message_chunk', session='one', content_type='text'):
            return {'method':'session/update','params':{'sessionId':session,'update':{
                'sessionUpdate':kind,'content':{'type':content_type,'text':text}}}}

        for text in (phrase, '\n\n'+phrase, ' '+phrase+'. \r\n', 'Add  a payment method to continue.'):
            state = route.AcpPoolFailures()
            state.client(prompt)
            for char in text:
                state.child(chunk(char))
            self.assertIn('CURSOR_PAYMENT_REQUIRED', state.child(end)['error']['message'])

        for chunks in ([chunk('> '+phrase)], [chunk('"'+phrase+'"')], [chunk('```'),chunk(phrase),chunk('```')],
                       [chunk(phrase),chunk(' extra')], [chunk(phrase+' '*500+'extra')],
                       [chunk('prefix'),chunk(phrase)], [chunk(phrase+'!')], [chunk(phrase.lower())],
                       [chunk(phrase,session='other')], [chunk(phrase,content_type='resource')],
                       [chunk(phrase,'user_message_chunk')], [chunk(phrase,'agent_thought_chunk')],
                       [chunk(phrase,'tool_call')], [chunk(phrase),chunk('output','tool_call_update')],
                       [chunk(phrase),chunk('binary',content_type='image')]):
            state = route.AcpPoolFailures()
            state.client(prompt)
            for update in chunks:
                state.child(update)
            self.assertIs(state.child(end), end, chunks)

        for reply in ({'id':1,'error':{'code':-32603,'message':'other'}},
                      {'id':1,'result':{'stopReason':'cancelled'}}, {'id':1,'result':{'stopReason':'max_tokens'}}):
            state = route.AcpPoolFailures()
            state.client(prompt)
            state.child(chunk(phrase))
            self.assertIs(state.child(reply), reply)

        for follow in ({'method':'session/cancel','params':prompt['params']}, prompt, dict(prompt,id=2)):
            state = route.AcpPoolFailures()
            state.client(prompt)
            state.client(follow)
            state.child(chunk(phrase))
            self.assertIs(state.child(end), end)
        state = route.AcpPoolFailures()
        state.client(prompt)
        state.client(dict(prompt,id=2,params={'sessionId':'two'}))
        state.child(chunk(phrase))
        self.assertIn('error', state.child(end))
        self.assertIn('result', state.child(dict(end,id=2)))

    def test_completed_prompt_releases_open_streams_before_cli_exits(self):
        import select
        closed=[]; released=threading.Event()
        class Hub(http.server.BaseHTTPRequestHandler):
            def log_message(self,*args): pass
            def do_POST(self):
                self.rfile.read(int(self.headers.get('Content-Length',0)))
                self.send_response(200);self.send_header('Transfer-Encoding','chunked')
                self.send_header('Content-Type','application/connect+proto');self.end_headers()
                self.wfile.write(b'6\r\n\x00\x00\x00\x00\x01x\r\n');self.wfile.flush()
                if select.select([self.connection],[],[],5)[0] and self.connection.recv(1)==b'':
                    closed.append(True)
                    if len(closed)==2:released.set()
        hub = route.LoopbackHTTPServer(Hub)
        worker=threading.Thread(target=hub.serve_forever,daemon=True);worker.start()
        process=None
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cli=Path(tmp)/'cursor-agent'
                cli.write_text('#!'+sys.executable+'\n'+"""import http.client,json,os,sys
from urllib.parse import urlsplit
r=json.loads(sys.stdin.readline());url=urlsplit(os.environ['CURSOR_API_ENDPOINT']);connections=[]
for _ in range(2):
 c=http.client.HTTPConnection(url.hostname,url.port,timeout=5)
 c.request('POST','/agent.v1.AgentService/RunSSE',body=b'probe');response=c.getresponse()
 assert response.read1(6)==b'\\x00\\x00\\x00\\x00\\x01x'
 connections.append((c,response))
print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':{'stopReason':'end_turn'}}),flush=True)
sys.stdin.readline()
""")
                cli.chmod(0o755)
                env=dict(HOME=tmp, PATH=tmp, CURSOR_API_ENDPOINT=f'http://127.0.0.1:{hub.server_port}/cursor',CURSOR_POOL_RPC_GATEWAY='1',CURSOR_POOL_INCLUDED_MODELS='synthetic-model',CURSOR_API_KEY='')
                process=subprocess.Popen([sys.executable,str(WRAPPER),'--model','synthetic-model','acp'],env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
                process.stdin.write(json.dumps({'id':1,'method':'session/prompt','params':{'sessionId':'synthetic'}})+'\n');process.stdin.flush()
                self.assertTrue(select.select([process.stdout],[],[],60)[0],'ACP reply did not arrive')
                reply=json.loads(process.stdout.readline());self.assertEqual(reply['result']['stopReason'],'end_turn')
                self.assertTrue(released.wait(3),'Completed prompt retained its upstream streams')
                self.assertIsNone(process.poll(),'CLI must stay available for the next prompt')
        finally:
            try:
                if process:
                    try:
                        process.communicate(input='\n',timeout=60)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.communicate(timeout=10)
                        raise
            finally:
                hub.shutdown();hub.server_close();worker.join(timeout=2)

    def test_direct_environment_is_unchanged(self):
        env = {"AGENT_CLI_CREDENTIAL_STORE": "system"}
        self.assertEqual(route.build_env(env), env)
        self.assertEqual(route.build_argv("cursor-agent", ["wrapper", "acp"], env), ["cursor-agent", "acp"])

    def test_custom_config_still_keeps_pooled_auth_in_memory(self):
        env = {"CURSOR_API_ENDPOINT": "http://pool.example/cursor", "CURSOR_CONFIG_DIR": "/synthetic/config", "AGENT_CLI_CREDENTIAL_STORE": "system"}
        with tempfile.TemporaryDirectory() as tmp:
            result = route.build_env(env, home=tmp)
            self.assertEqual(result["AGENT_CLI_CREDENTIAL_STORE"], "memory")
            self.assertNotEqual(result["CURSOR_CONFIG_DIR"], env["CURSOR_CONFIG_DIR"])
            config = Path(result["CURSOR_CONFIG_DIR"]) / "cli-config.json"
            self.assertTrue(json.loads(config.read_text())["network"]["useHttp1ForAgent"])

    def test_explicit_endpoint_cannot_bypass_pool(self):
        env = {"CURSOR_API_ENDPOINT": "http://pool.example/cursor"}
        for arguments in [["acp", "--agent-endpoint", "https://other.example"], ["-p", "prompt", "--agent-endpoint=https://other.example"]]:
            command = route.build_argv("cursor-agent", ["wrapper", *arguments], env)
            self.assertEqual(command[-2:], ["--agent-endpoint", env["CURSOR_API_ENDPOINT"]])
            self.assertFalse(any("other.example" in part for part in command))

    def test_generic_gateway_preserves_binary_stream_and_exchange(self):
        calls = []
        class Hub(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_POST(self):
                calls.append((self.path, self.headers.get("x-bb-cursor-rpc-path"), self.headers.get("Authorization"), self.headers.get_all("x-bb-account-pool-token"), self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(200)
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for chunk in [b"\x00\xff", b"\x80end"]:
                    self.wfile.write(("%x\r\n" % len(chunk)).encode() + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
        hub = route.LoopbackHTTPServer(Hub)
        thread = threading.Thread(target=hub.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cli = Path(tmp) / "cursor-agent"
                cli.write_text("#!" + sys.executable + "\n" + '''import http.client, json, os, sys
from urllib.parse import urlsplit
endpoint = os.environ["CURSOR_API_ENDPOINT"]
assert sys.argv[-2:] == ["--agent-endpoint", endpoint]
assert os.environ["AGENT_CLI_CREDENTIAL_STORE"] == "memory"
url = urlsplit(endpoint)
for path in ["aiserver.v7.FutureService/NewTool", "auth/exchange_user_api_key"]:
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=10)
    conn.request("POST", "/" + path, body=b"\\x00\\xffprobe", headers={"Authorization": "Bearer synthetic-hub-token", "x-bb-cursor-rpc-path": "forged/path"})
    response = conn.getresponse()
    assert response.status == 200
    assert response.read() == b"\\x00\\xff\\x80end"
    conn.close()
print("PROBE_OK")
''')
                cli.chmod(0o755)
                env = dict(HOME=tmp, PATH=tmp, CURSOR_API_ENDPOINT=f"http://127.0.0.1:{hub.server_port}/cursor", CURSOR_POOL_RPC_GATEWAY="1", CURSOR_CONFIG_DIR=tmp)
                result = subprocess.run([sys.executable, str(WRAPPER), "acp"], env=env, capture_output=True, text=True, timeout=60)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), "PROBE_OK")
                self.assertEqual(calls, [
                    ("/cursor/rpc", "aiserver.v7.FutureService/NewTool", "Bearer synthetic-hub-token", ["synthetic-hub-token"], b"\x00\xffprobe"),
                    ("/cursor/auth/exchange_user_api_key", None, "Bearer synthetic-hub-token", ["synthetic-hub-token"], b"\x00\xffprobe"),
                ])
        finally:
            hub.shutdown()
            hub.server_close()
            thread.join()

    def gateway_stream_case(self, mode, *, close_response=False, idle_seconds=0.7, header_deadline=0.3):
        disconnected = []
        class Hub(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers.get('Content-Length', 0)))
                if mode == 'headers':
                    time.sleep(0.7)
                self.send_response(200)
                self.send_header('Transfer-Encoding', 'chunked')
                self.send_header('Connection', 'close' if close_response else 'keep-alive')
                self.end_headers()
                try:
                    self.wfile.write(b'3\r\nabc\r\n')
                    self.wfile.flush()
                    if mode == 'cancel':
                        started = time.monotonic()
                        self.connection.settimeout(3)
                        disconnected.append((self.connection.recv(1), time.monotonic() - started))
                        return
                    time.sleep(idle_seconds if mode == 'quiet' else 0)
                    payload = bytes(range(256)) * 12288 if mode == 'large' else b'def'
                    for offset in range(0, len(payload), 8191):
                        chunk = payload[offset:offset + 8191]
                        self.wfile.write(('%x\r\n' % len(chunk)).encode() + chunk + b'\r\n')
                    self.wfile.write(b'0\r\n\r\n')
                    self.wfile.flush()
                except (OSError, TimeoutError):
                    pass

        hub = route.LoopbackHTTPServer(Hub)
        worker = threading.Thread(target=hub.serve_forever, daemon=True)
        worker.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cli = Path(tmp) / 'cursor-agent'
                cli.write_text('#!' + sys.executable + '\n' + '''import http.client, os, time
from urllib.parse import urlsplit
u = urlsplit(os.environ['CURSOR_API_ENDPOINT'])
c = http.client.HTTPConnection(u.hostname, u.port, timeout=float(os.environ['STREAM_TIMEOUT']))
c.request('POST', '/agent.v1.AgentService/RunSSE', body=b'probe')
mode = os.environ['STREAM_CASE']
if mode == 'headers':
    try:
        c.getresponse()
    except http.client.RemoteDisconnected:
        print('HEADER_TIMEOUT_OK')
    else:
        raise AssertionError('Header deadline was removed')
else:
    r = c.getresponse()
    if mode == 'cancel':
        assert r.read(3) == b'abc'
        r.close()
        c.close()
        # Keep the process alive: process exit must not be what cancels upstream.
        time.sleep(2)
    else:
        expected = b'abc' + (bytes(range(256)) * 12288 if mode == 'large' else b'def')
        assert r.read() == expected
    print('STREAM_OK')
''')
                cli.chmod(0o755)
                env = dict(HOME=tmp, PATH=tmp,
                    CURSOR_API_ENDPOINT=f'http://127.0.0.1:{hub.server_port}/cursor',
                    CURSOR_POOL_RPC_GATEWAY='1', STREAM_CASE=mode, STREAM_TIMEOUT=str(idle_seconds + 10))
                # Scale only the wrapper's real socket deadline; the CLI keeps its own.
                bootstrap = "import http.client,runpy,sys; original=http.client.HTTPConnection; http.client.HTTPConnection=lambda *a,**kw:original(*a,**{**kw,'timeout':" + repr(header_deadline) + "}); path=sys.argv[1];sys.argv=sys.argv[1:];runpy.run_path(path,run_name='__main__')"
                command = [sys.executable, str(WRAPPER), 'acp'] if mode == 'cancel' else [sys.executable, '-c', bootstrap, str(WRAPPER), 'acp']
                result = subprocess.run(command, env=env, capture_output=True, text=True, timeout=idle_seconds + 60)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), 'HEADER_TIMEOUT_OK' if mode == 'headers' else 'STREAM_OK')
                if mode == 'cancel':
                    self.assertEqual(len(disconnected), 1)
                    self.assertEqual(disconnected[0][0], b'')
                    self.assertLess(disconnected[0][1], 1.5)
        finally:
            hub.shutdown()
            hub.server_close()
            worker.join()

    def test_quiet_stream_survives_header_deadline(self):
        self.gateway_stream_case('quiet')

    def test_quiet_connection_close_stream_survives_header_deadline(self):
        self.gateway_stream_case('quiet', close_response=True)

    def test_header_deadline_is_still_enforced(self):
        self.gateway_stream_case('headers')

    def test_client_disconnect_cancels_quiet_upstream(self):
        self.gateway_stream_case('cancel')

    def test_large_response_preserves_every_byte(self):
        self.gateway_stream_case('large')

    def test_jsonl_failure_roundtrip_through_gateway(self):
        class Hub(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_POST(self):
                self.rfile.read(int(self.headers.get('Content-Length', 0)))
                self.send_response(503)
                self.send_header('x-bb-pool-error', 'POOL_UPSTREAM_UNAVAILABLE')
                self.send_header('Content-Length', '0')
                self.end_headers()
        hub = route.LoopbackHTTPServer(Hub)
        thread = threading.Thread(target=hub.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cli = Path(tmp) / 'cursor-agent'
                cli.write_text('#!' + sys.executable + '\n' + '''import http.client,json,os,sys
from urllib.parse import urlsplit
request=json.loads(sys.stdin.readline())
url=urlsplit(os.environ['CURSOR_API_ENDPOINT'])
conn=http.client.HTTPConnection(url.hostname,url.port,timeout=5)
conn.request('POST','/agent.v1.AgentService/Run',body=b'probe')
response=conn.getresponse();response.read();conn.close()
for text in ['Error: RetriableError: [unavailable] [POOL_', 'UPSTREAM_UNAVAILABLE] Synthetic failure']:
 print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':request['params']['sessionId'],'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}}}),flush=True)
print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'stopReason':'end_turn'}}),flush=True)
''')
                cli.chmod(0o755)
                env=dict(HOME=tmp, PATH=tmp, CURSOR_API_ENDPOINT=f'http://127.0.0.1:{hub.server_port}/cursor', CURSOR_POOL_RPC_GATEWAY='1', CURSOR_POOL_INCLUDED_MODELS='synthetic-model', CURSOR_API_KEY='')
                request={'jsonrpc':'2.0','id':7,'method':'session/prompt','params':{'sessionId':'synthetic'}}
                try:
                    result=subprocess.run([sys.executable,'-c',
                        'import faulthandler,runpy,sys; faulthandler.dump_traceback_later(20); path=sys.argv[1]; sys.argv=sys.argv[1:]; runpy.run_path(path,run_name="__main__")',
                        str(WRAPPER),'--model','synthetic-model','acp'],input=json.dumps(request)+'\n',env=env,capture_output=True,text=True,timeout=60)
                except subprocess.TimeoutExpired as error:
                    self.fail('Synthetic ACP roundtrip stalled: '+str(error.stderr))
                self.assertEqual(result.returncode,0,result.stderr)
                messages=[json.loads(line) for line in result.stdout.splitlines()]
                self.assertEqual(len(messages),3)
                self.assertEqual(messages[-1],{'jsonrpc':'2.0','id':7,'error':{'code':-32603,'message':'[POOL_UPSTREAM_UNAVAILABLE] Pooler connection temporarily unavailable.'}})
        finally:
            hub.shutdown();hub.server_close();thread.join()


    def gateway_body_failure_case(self, mode):
        # A real socket cut, HTTP-clean partial Connect frame, or valid end frame.
        class Hub(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_POST(self):
                self.rfile.read(int(self.headers.get('Content-Length', 0)))
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream' if mode=='cursor-sse' else 'application/connect+proto')
                self.send_header('Transfer-Encoding', 'chunked')
                self.end_headers()
                payload = b'\x00\x00\x00\x00\x03abc'
                if mode in ('complete', 'after-end'):
                    payload += b'\x02\x00\x00\x00\x02{}'
                elif mode == 'partial':
                    payload += b'\x00\x00\x00'
                self.wfile.write(('%x\r\n' % len(payload)).encode() + payload + b'\r\n')
                self.wfile.flush()
                if mode == 'cancel':
                    self.connection.settimeout(5)
                    self.connection.recv(1)
                elif mode not in ('socket', 'after-end'):
                    self.wfile.write(b'0\r\n\r\n')
                    self.wfile.flush()
                self.close_connection = True
        hub = route.LoopbackHTTPServer(Hub)
        worker = threading.Thread(target=hub.serve_forever, daemon=True)
        worker.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cli = Path(tmp) / 'cursor-agent'
                cli.write_text('#!' + sys.executable + '\n' + """import http.client,json,os,sys,time
from urllib.parse import urlsplit
r=json.loads(sys.stdin.readline())
u=urlsplit(os.environ['CURSOR_API_ENDPOINT'])
def update(text):
 print(json.dumps({'method':'session/update','params':{'sessionId':r['params']['sessionId'],'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}}}),flush=True)
update('Earlier normal output. ' * 40)
c=http.client.HTTPConnection(u.hostname,u.port,timeout=5)
c.request('POST','/agent.v1.AgentService/RunSSE',body=b'probe')
try:
 response=c.getresponse()
 if os.environ['BODY_MODE']=='cancel':
  response.read(3);response.close();c.close();time.sleep(0.6)
 else:
  response.read()
except (OSError,http.client.HTTPException):
 pass
c.close()
update('\\n\\nError: RetriableError: [invalid_argument] protocol error: incomplete envelope')
reply={'error':{'code':-32603,'message':'[aborted] socket hang up'}} if os.environ['BODY_MODE']=='rpc-error' else {'result':{'stopReason':'end_turn'}}
print(json.dumps({'jsonrpc':'2.0','id':r['id'],**reply}),flush=True)
""")
                cli.chmod(0o755)
                env = dict(HOME=tmp, PATH=tmp,
                    CURSOR_API_ENDPOINT=f'http://127.0.0.1:{hub.server_port}/cursor', CURSOR_POOL_RPC_GATEWAY='1', CURSOR_POOL_INCLUDED_MODELS='synthetic-model', CURSOR_API_KEY='', BODY_MODE=mode)
                result = subprocess.run([sys.executable, str(WRAPPER), '--model', 'synthetic-model', 'acp'],
                    input=json.dumps({'id':7,'method':'session/prompt','params':{'sessionId':'synthetic'}})+'\n',
                    env=env,capture_output=True,text=True,timeout=60)
                self.assertEqual(result.returncode,0,result.stderr)
                messages=[json.loads(line) for line in result.stdout.splitlines()]
                self.assertEqual(len(messages),3)
                if mode in ('complete', 'after-end', 'cancel'):
                    # Error-like assistant text alone cannot turn success into failure.
                    self.assertEqual(messages[-1],{'jsonrpc':'2.0','id':7,'result':{'stopReason':'end_turn'}})
                else:
                    self.assertEqual(messages[-1],{'jsonrpc':'2.0','id':7,'error':{'code':-32603,'message':'[POOL_UPSTREAM_UNAVAILABLE] Pooler connection temporarily unavailable.'}})
        finally:
            hub.shutdown();hub.server_close();worker.join()

    def test_cursor_binary_frames_under_event_stream_recover_on_partial_eof(self):
        self.gateway_body_failure_case('cursor-sse')

    def test_confirmed_body_failure_normalizes_actual_acp_rpc_error(self):
        self.gateway_body_failure_case('rpc-error')

    def test_socket_cut_becomes_failed_prompt_after_normal_output(self):
        self.gateway_body_failure_case('socket')

    def test_http_clean_partial_connect_frame_becomes_failed_prompt(self):
        self.gateway_body_failure_case('partial')

    def test_http_clean_missing_connect_end_becomes_failed_prompt(self):
        self.gateway_body_failure_case('missing-end')

    def test_complete_connect_stream_keeps_success(self):
        self.gateway_body_failure_case('complete')

    def test_client_disconnect_does_not_become_a_retryable_model_failure(self):
        self.gateway_body_failure_case('cancel')

    def test_socket_cut_after_complete_connect_end_keeps_success(self):
        self.gateway_body_failure_case('after-end')



class AcpFailureNormalizationTest(unittest.TestCase):
    def test_child_eof_stops_reader_while_parent_input_remains_open(self):
        read_fd, write_fd = os.pipe()
        before = set(threading.enumerate())
        process = mock.Mock(stdin=io.BytesIO(), stdout=io.BytesIO())
        incoming = os.fdopen(read_fd, 'rb')
        try:
            with mock.patch.object(sys, 'stdin', mock.Mock(buffer=incoming, fileno=incoming.fileno)):
                route.relay_acp(process, route.AcpPoolFailures())
                readers = [t for t in threading.enumerate() if t not in before]
                self.assertEqual(readers, [], 'ACP reader survives child EOF')
        finally:
            os.close(write_fd)
            for reader in set(threading.enumerate()) - before:
                reader.join(timeout=1)
            incoming.close()

    def test_local_model_failure_becomes_failed_prompt_not_successful_answer(self):
        state=route.AcpPoolFailures()
        state.client({"id":1,"method":"session/prompt","params":{"sessionId":"synthetic"}})
        state.model_response('agent.v1.AgentService/Run','POOL_UPSTREAM_UNAVAILABLE')
        state.child({'method':'session/update','params':{'sessionId':'synthetic','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'Error: RetriableError: [unavailable] [POOL_UPSTREAM_UNAVAILABLE] Synthetic failure'}}}})
        result=state.child({"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}})
        self.assertNotIn('result',result)
        self.assertEqual(result['error']['code'],-32603)
        self.assertTrue(result['error']['message'].startswith('[POOL_UPSTREAM_UNAVAILABLE]'))

    def test_successful_retry_clears_old_failure_and_auxiliary_failures_are_ignored(self):
        state=route.AcpPoolFailures();state.client({"id":1,"method":"session/prompt","params":{}})
        state.model_response('agent.v1.AgentService/Run','POOL_UPSTREAM_UNAVAILABLE')
        state.model_response('agent.v1.AgentService/Run',None)
        original={"id":1,"result":{"stopReason":"end_turn"}}
        self.assertEqual(state.child(original),original)
        state.client({"id":2,"method":"session/prompt","params":{}})
        state.model_response('aiserver.v1.DashboardService/GetCurrentPeriodUsage','POOL_UPSTREAM_UNAVAILABLE')
        result={"id":2,"result":{"stopReason":"end_turn"}}
        self.assertEqual(state.child(result),result)

    def test_interrupted_request_is_not_carried_into_a_fresh_model_request(self):
        state=route.AcpPoolFailures()
        state.client({'id':1,'method':'session/prompt','params':{'sessionId':'synthetic'}})
        old=state.begin_model_request('agent.v1.AgentService/RunSSE')
        state.model_interrupted(old)
        fresh=state.begin_model_request('agent.v1.AgentService/RunSSE')
        state.model_interrupted(old)  # A late old read cannot fail the fresh request.
        state.model_response('agent.v1.AgentService/RunSSE',None,fresh)
        original={'id':1,'result':{'stopReason':'end_turn'}}
        self.assertEqual(state.child(original),original)

    def test_interruption_is_not_carried_across_ambiguous_prompts_or_reused_ids(self):
        state=route.AcpPoolFailures()
        state.client({'id':1,'method':'session/prompt','params':{}})
        old=state.begin_model_request('agent.v1.AgentService/RunSSE')
        state.client({'id':2,'method':'session/prompt','params':{}})
        state.model_interrupted(old)
        for identifier in (2,1):
            original={'id':identifier,'result':{'stopReason':'end_turn'}}
            self.assertEqual(state.child(original),original)
        state.client({'id':1,'method':'session/prompt','params':{}})
        state.model_interrupted(old)
        original={'id':1,'result':{'stopReason':'end_turn'}}
        self.assertEqual(state.child(original),original)

    def test_interruption_does_not_replace_cancellation_or_existing_rpc_errors(self):
        for result in ({'result':{'stopReason':'cancelled'}},{'error':{'code':-1,'message':'synthetic'}}):
            state=route.AcpPoolFailures()
            state.client({'id':1,'method':'session/prompt','params':{}})
            state.model_interrupted(state.begin_model_request('agent.v1.AgentService/RunPoll'))
            original={'id':1,**result}
            self.assertEqual(state.child(original),original)

    def test_connect_completion_observes_fragmented_headers_and_large_payload_without_retaining_it(self):
        state=route.ConnectCompletion()
        payload=b'x'*(3*1024*1024)
        wire=b'\x01'+len(payload).to_bytes(4,'big')+payload+b'\x02\x00\x00\x00\x02{}'
        for offset in range(0,len(wire),8191):
            state.feed(wire[offset:offset+8191])
            self.assertLessEqual(len(state.header),4)
        self.assertTrue(state.complete)
        for boundary in range(1,12):
            state=route.ConnectCompletion()
            terminal=b'\x02\x00\x00\x00\x02{}'
            for byte in terminal[:boundary]:
                state.feed(bytes([byte]))
            self.assertEqual(state.complete,boundary>=len(terminal))

    def test_confirmed_interruption_normalizes_cursor_rpc_incomplete_envelope(self):
        for prefix in ('','RetriableError: ','Internal error: '):
            state=route.AcpPoolFailures();state.client({'id':1,'method':'session/prompt','params':{}})
            state.model_interrupted(state.begin_model_request('agent.v1.AgentService/RunSSE'))
            original={'jsonrpc':'2.0','id':1,'error':{'code':-32603,'message':prefix+'[invalid_argument] protocol error: incomplete envelope'}}
            result=state.child(original)
            self.assertEqual(result['error']['message'],'[POOL_UPSTREAM_UNAVAILABLE] Pooler connection temporarily unavailable.')

    def test_rpc_envelope_text_without_local_interruption_is_unchanged(self):
        state=route.AcpPoolFailures();state.client({'id':1,'method':'session/prompt','params':{}})
        original={'id':1,'error':{'code':-32603,'message':'[invalid_argument] protocol error: incomplete envelope'}}
        self.assertEqual(state.child(original),original)

    def test_no_cross_session_guessing_or_arbitrary_error_propagation(self):
        state=route.AcpPoolFailures()
        for identifier in [1,2]:state.client({"id":identifier,"method":"session/prompt","params":{}})
        state.model_response('agent.v1.AgentService/Run','POOL_UPSTREAM_UNAVAILABLE')
        original={"id":1,"result":{"stopReason":"end_turn"}}
        self.assertEqual(state.child(original),original)
        state.model_response('agent.v1.AgentService/Run','private-secret')
        original={"id":2,"result":{"stopReason":"end_turn"}}
        self.assertEqual(state.child(original),original)

class CursorGlobalOptionsTest(unittest.TestCase):
    def test_global_model_option_enables_acp_without_rewriting_arguments(self):
        for args in ([],['acp'],['--model','synthetic-model','acp'],['--model=synthetic-model','acp'],['--agent-endpoint','https://synthetic.example','--model','synthetic','acp'],['--use-system-ca','--model','synthetic','acp']):
            argv=['cursor-route',*args]
            self.assertTrue(route.is_acp_invocation(argv),args)
            self.assertEqual(argv,['cursor-route',*args])

    def test_option_values_or_print_commands_do_not_enable_acp(self):
        for args in (['--model','acp'],['--model=acp'],['--agent-endpoint','acp'],['--model','synthetic','--print','acp'],['--unknown','acp'],['--help'],['--model']):
            self.assertFalse(route.is_acp_invocation(['cursor-route',*args]),args)

    def test_actual_stream_ended_rpc_error_needs_current_local_interruption(self):
        for prefix in ('','Internal error: ','RetriableError: ','Error: RetriableError: '):
            for local in (False,True):
                state=route.AcpPoolFailures();state.client({'id':1,'method':'session/prompt','params':{}})
                token=state.begin_model_request('agent.v1.AgentService/RunSSE')
                if local:state.model_interrupted(token)
                original={'id':1,'error':{'code':-32603,'message':prefix+'Stream ended without turnEnded — connection likely dropped mid-stream'}}
                result=state.child(original)
                if local:self.assertEqual(result['error']['message'],'[POOL_UPSTREAM_UNAVAILABLE] Pooler connection temporarily unavailable.')
                else:self.assertIs(result,original)

    def test_stream_ended_error_does_not_cross_cancellation_new_requests_or_rpc_codes(self):
        text='Stream ended without turnEnded — connection likely dropped mid-stream'
        for mode in ('cancel','new-request','reused-id','wrong-code','different-message'):
            state=route.AcpPoolFailures()
            state.client({'id':1,'method':'session/prompt','params':{'sessionId':'synthetic'}})
            token=state.begin_model_request('agent.v1.AgentService/RunSSE')
            state.model_interrupted(token)
            if mode=='cancel':state.client({'method':'session/cancel','params':{'sessionId':'synthetic'}})
            if mode=='new-request':state.begin_model_request('agent.v1.AgentService/RunSSE')
            if mode=='reused-id':state.client({'id':1,'method':'session/prompt','params':{'sessionId':'synthetic'}})
            original={'id':1,'error':{'code':-1 if mode=='wrong-code' else -32603,'message':'unrelated' if mode=='different-message' else text}}
            self.assertIs(state.child(original),original,mode)

class CursorPromptStreamReleaseTest(unittest.TestCase):
    def test_terminal_reply_releases_all_streams_of_its_prompt(self):
        state=route.AcpPoolFailures(); closed=[]
        state.client({'id':1,'method':'session/prompt','params':{'sessionId':'one'}})
        for n in range(2):
            token=state.begin_model_request('agent.v1.AgentService/RunSSE')
            state.register_model_stream(token,lambda n=n:closed.append(n))
        original={'id':1,'result':{'stopReason':'end_turn'}}
        self.assertIs(state.child(original),original); self.assertEqual(closed,[0,1])
        self.assertEqual(len(state.model_streams),0)

    def test_late_registration_cannot_survive_its_completed_prompt(self):
        state=route.AcpPoolFailures(); closed=[]
        state.client({'id':1,'method':'session/prompt','params':{'sessionId':'one'}})
        old=state.begin_model_request('agent.v1.AgentService/RunSSE')
        state.child({'id':1,'result':{'stopReason':'end_turn'}})
        state.client({'id':2,'method':'session/prompt','params':{'sessionId':'one'}})
        current=state.begin_model_request('agent.v1.AgentService/RunSSE')
        state.register_model_stream(current,lambda:closed.append('new'))
        state.register_model_stream(old,lambda:closed.append('old'))
        self.assertEqual(closed,['old'])
        state.child({'id':1,'result':{}});self.assertEqual(closed,['old'])
        state.child({'id':2,'result':{}});self.assertEqual(closed,['old','new'])

    def test_cancel_and_unrelated_messages_are_scoped(self):
        state=route.AcpPoolFailures();closed=[]
        state.client({'id':1,'method':'session/prompt','params':{'sessionId':'one'}})
        token=state.begin_model_request('agent.v1.AgentService/RunSSE');state.register_model_stream(token,lambda:closed.append(1))
        state.client({'method':'session/cancel','params':{'sessionId':'other'}})
        state.child({'method':'session/update','params':{}});state.child({'id':99,'result':{}})
        self.assertEqual(closed,[])
        state.client({'method':'session/cancel','params':{'sessionId':'one'}});self.assertEqual(closed,[1])

    def test_reused_live_id_and_unattributed_streams_do_not_abort_new_work(self):
        state=route.AcpPoolFailures();closed=[]
        prompt={'id':1,'method':'session/prompt','params':{'sessionId':'one'}}
        state.client(prompt);old=state.begin_model_request('agent.v1.AgentService/RunSSE')
        state.register_model_stream(old,lambda:closed.append('old'))
        state.client(prompt);new=state.begin_model_request('agent.v1.AgentService/RunSSE')
        state.register_model_stream(new,lambda:closed.append('new'))
        state.register_model_stream(None,lambda:closed.append('unknown'))
        state.child({'id':1,'result':{}});self.assertEqual(closed,[])

    def test_socket_registry_is_bounded_and_cleanup_failure_preserves_reply(self):
        state=route.AcpPoolFailures();closed=[]
        state.client({'id':1,'method':'session/prompt','params':{'sessionId':'one'}})
        token=state.begin_model_request('agent.v1.AgentService/RunSSE')
        def broken(): raise OSError('synthetic')
        state.register_model_stream(token,broken)
        for _ in range(100):state.register_model_stream(token,lambda:closed.append(1))
        self.assertLessEqual(len(state.model_streams),64)
        original={'id':1,'result':{'stopReason':'end_turn'}}
        self.assertIs(state.child(original),original)
        self.assertEqual(len(closed),63);self.assertFalse(state.model_streams)

    def test_finished_body_unregisters_without_closing_or_retry(self):
        state=route.AcpPoolFailures();closed=[]
        state.client({'id':1,'method':'session/prompt','params':{'sessionId':'one'}})
        key=state.register_model_stream(state.begin_model_request('agent.v1.AgentService/RunSSE'),lambda:closed.append(1))
        state.unregister_model_stream(key);state.child({'id':1,'error':{'code':-1,'message':'synthetic'}})
        self.assertEqual(closed,[])

class CursorAbortedRpcTest(unittest.TestCase):
    def test_exact_aborted_rpc_requires_current_interruption(self):
        for prefix in ('','Internal error: ','RetriableError: ','Error: RetriableError: '):
            for mode in ('current','no-evidence','cancel','stale','reused-id','wrong-code','other-aborted'):
                state=route.AcpPoolFailures()
                state.client({'id':1,'method':'session/prompt','params':{'sessionId':'synthetic'}})
                token=state.begin_model_request('agent.v1.AgentService/RunSSE')
                if mode!='no-evidence':state.model_interrupted(token)
                if mode=='cancel':state.client({'method':'session/cancel','params':{'sessionId':'synthetic'}})
                if mode=='stale':state.begin_model_request('agent.v1.AgentService/RunSSE')
                if mode=='reused-id':state.client({'id':1,'method':'session/prompt','params':{'sessionId':'synthetic'}})
                original={'id':1,'error':{'code':-1 if mode=='wrong-code' else -32603,'message':prefix+('[aborted] user cancelled' if mode=='other-aborted' else '[aborted] socket hang up')}}
                result=state.child(original)
                if mode=='current':self.assertEqual(result['error']['message'],'[POOL_UPSTREAM_UNAVAILABLE] Pooler connection temporarily unavailable.')
                else:self.assertIs(result,original,mode)

class CursorDiagnosticTest(unittest.TestCase):
    def test_success_is_silent_and_ring_is_bounded(self):
        state=route.AcpPoolFailures()
        with mock.patch('sys.stderr', new_callable=io.StringIO) as output:
            for i in range(100):
                state.client({'id':i,'method':'session/prompt','params':{}})
                state.child({'id':i,'result':{'stopReason':'end_turn'}})
            self.assertEqual(output.getvalue(), '')
        self.assertEqual(len(state.trace),64)
        self.assertGreater(state.trace[-1]['seq'],64)

    def test_missing_and_stale_tokens_are_distinguishable_without_payload(self):
        state=route.AcpPoolFailures()
        state.client({'id':'synthetic-private-id','method':'session/prompt','params':{'sessionId':'synthetic-private-session'}})
        old=state.begin_model_request('agent.v1.AgentService/RunSSE')
        state.begin_model_request('agent.v1.AgentService/RunSSE')
        with mock.patch('sys.stderr', new_callable=io.StringIO) as output:
            state.body_trace(None,None,'read_error',route.ConnectCompletion(),3)
            state.body_trace(old,None,'read_error',route.ConnectCompletion(),4)
        records=[json.loads(x.removeprefix('Cursor pool diagnostic ')) for x in output.getvalue().splitlines()]
        first=records[0]['events'][-1];last=records[1]['events'][-1]
        self.assertFalse(first['tokenPresent'])
        self.assertTrue(last['tokenPresent']);self.assertFalse(last['currentMatch'])
        self.assertNotIn('synthetic-private',output.getvalue())

    def test_dumps_have_a_process_lifetime_limit(self):
        state=route.AcpPoolFailures()
        with mock.patch('sys.stderr', new_callable=io.StringIO) as output:
            for _ in range(8):state.body_trace(None,None,'read_error',None,0)
        self.assertEqual(len(output.getvalue().splitlines()),3)

    @unittest.skipUnless(os.name == 'posix', 'Private diagnostic files use POSIX directory descriptors')
    def test_private_storage_is_bounded_and_symlinks_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, {'BB_THREAD_STORAGE':tmp}), mock.patch('sys.stderr', new_callable=io.StringIO):
            target=Path(tmp)/'cursor-pool-diagnostics.jsonl'
            state=route.AcpPoolFailures();state.body_trace(None,None,'read_error',None,0)
            self.assertEqual(target.stat().st_mode & 0o777,0o600)
            self.assertEqual(json.loads(target.read_text())['trigger'],'read_error')
            target.write_bytes(b'x'*(1024*1024));state.dump_trace('read_error')
            self.assertEqual(target.stat().st_size,1024*1024)
            target.unlink();victim=Path(tmp)/'synthetic-victim';victim.write_text('preserve')
            target.symlink_to(victim);state.dump_trace('read_error')
            self.assertEqual(victim.read_text(),'preserve')

    def test_missing_or_closed_stderr_does_not_write_acp_stdout(self):
        for sink in (None, mock.Mock(write=mock.Mock(side_effect=OSError('synthetic closed sink')))):
            with mock.patch('sys.stderr',sink), mock.patch('sys.stdout',new_callable=io.StringIO) as output, mock.patch.dict(os.environ,{'BB_THREAD_STORAGE':''}):
                route.AcpPoolFailures().dump_trace('read_error')
                self.assertEqual(output.getvalue(),'')

    def test_known_error_observation_does_not_enable_retries_by_text(self):
        state=route.AcpPoolFailures()
        state.client({'id':1,'method':'session/prompt','params':{'sessionId':'synthetic'}})
        chunk={'method':'session/update','params':{'sessionId':'synthetic','update':{'sessionUpdate':'agent_message_chunk','content':{'text':'Error: RetriableError: Stream ended without turnEnded — connection likely dropped mid-stream'}}}}
        self.assertIs(state.child(chunk),chunk)
        reply={'id':1,'result':{'stopReason':'end_turn'}}
        with mock.patch('sys.stderr', new_callable=io.StringIO) as output:
            self.assertIs(state.child(reply),reply)
        self.assertIn('known_transport_text',output.getvalue())
        self.assertNotIn('connection likely',output.getvalue())

if __name__ == "__main__":
    unittest.main()
