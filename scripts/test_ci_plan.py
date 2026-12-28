import ast
import json
import os
from pathlib import Path
import re
import sys
import unittest
from ci_plan import CURSOR_TEST, CURSOR_WRAPPER, OP_POOL_MODULES, PORTABLE, PLUGINS, POOL, SMOKE_PLUGINS, event_plan, plan


def active_rows(result):
    return linux_rows(result) + result['mac_matrix']['include']


def linux_rows(result):
    """List the packages CI runs. Pool has its own jobs outside the matrix."""
    pool = [{'os': 'ubuntu-latest', 'plugin': 'account-pool-balanced'}] if result['pool'] else []
    return pool + [{k: row[k] for k in ('os', 'plugin')}
                   for row in result['matrix']['include'] if row['run']]


class PlanTests(unittest.TestCase):
    def test_pool_browser_scope(self):
        pool = 'account-pool-balanced'
        for path in ('app.tsx', 'pool-overview-strip.tsx', 'preview/smoke.json',
                     'preview/fixtures.ts', 'preview/build.mjs', 'preview/settings-smoke.tsx',
                     'preview/theme.css', 'ui/components/ui/motion.ts', 'reset-credit-status.ts',
                     'src/account-policy.ts', 'src/balancer.ts', 'src/codex-budget.ts',
                     'src/model-rules.ts', 'src/project-policy.ts', 'src/quota.ts',
                     'copy.ts', 'use-copy.ts', 'server-text.ts', 'ui-language.ts',
                     'src/weekly-budget.ts', 'src/native-quota-wire.ts',
                     'src/contracts.ts', 'src/rpc.ts', 'src/realtime.ts',
                     'src/codex-reset-wire.ts', 'src/subscription-wire.ts',
                     'src/agy-account-wire.ts', 'use-host-login.ts',
                     'src/native-management-wire.ts', 'src/native-probe-wire.ts',
                     'package.json', 'tsconfig.json'):
            with self.subTest(path=path):
                self.assertEqual(plan([POOL + path])['ui_smoke'], [pool])
        for path in ('app.test.tsx', 'ui/example.test.ts', 'src/hub.ts', 'src/server.ts',
                     'src/codex-relay.ts', 'src/codex-responses-sse.ts', 'src/proxy-secrets.ts',
                     'src/account-egress.ts', 'src/browser-profiles.ts', 'src/browser-host.ts',
                     'README.md', 'CHANGELOG.md'):
            with self.subTest(path=path):
                self.assertEqual(plan([POOL + path])['ui_smoke'], [])
        # Coherent version-only release metadata must not trigger browser smoke.
        bump = {POOL + 'package.json', POOL + 'package-lock.json', 'marketplace.json'}
        self.assertEqual(plan([*bump, POOL + 'src/server.ts'], version_paths=bump)['ui_smoke'], [])
        self.assertEqual(plan([POOL + 'app.tsx', 'plugins/vpn-guard/preview/main.tsx'])['ui_smoke'],
                         [pool, 'vpn-guard'])
        self.assertIn(pool, plan(['scripts/ui-smoke/browser.mjs'])['ui_smoke'])
        self.assertIn(pool, plan(['.github/workflows/ci-extended.yml'])['ui_smoke'])

    def test_catalog_browser_scope(self):
        catalog = 'plugins/automation-catalog/'
        for path in ('app.tsx', 'audit.tsx', 'preview/main.tsx', 'components/ui/motion.ts',
                     'components/ui/coarse-pointer-sizing.ts', 'lib/presentation.ts',
                     'lib/triage.ts', 'copy.ts', 'use-copy.ts', 'ui-language.ts', 'src/catalog-types.ts', 'src/audit-types.ts',
                     'package.json', 'tsconfig.json', 'components.json'):
            with self.subTest(path=path):
                self.assertEqual(plan([catalog + path])['ui_smoke'], ['automation-catalog'])
        for path in ('src/server.ts', 'src/catalog.ts', 'src/audit.ts', 'src/discovery.ts',
                     'scripts/collect.py', 'app.test.tsx', 'lib/filters.test.ts', 'README.md'):
            with self.subTest(path=path):
                self.assertEqual(plan([catalog + path])['ui_smoke'], [])

    def test_browser_scope_is_independent_of_full_package_checks(self):
        guard = 'plugins/vpn-guard/'
        for path in ('app.tsx', 'app.css', 'copy.ts', 'event-copy.ts', 'stopped-threads.tsx',
                     'thread-title-reader.ts', 'status-requests.ts', 'preview/sdk.ts',
                     'ui-fixture.ts', 'passive-state.ts', 'vpn-evidence.ts', 'package.json'):
            with self.subTest(path=path):
                self.assertEqual(plan([guard + path])['ui_smoke'], ['vpn-guard'])
        for path in ('server.ts', 'host.ts', 'README.md', 'app.test.tsx'):
            self.assertEqual(plan([guard + path], full=True)['ui_smoke'], [])
        # Version-only package bump in guard stays out of browser smoke even under full=True.
        self.assertEqual(plan([guard + 'package.json'], full=True, version_paths={guard + 'package.json'})['ui_smoke'], [])
        self.assertEqual(plan(['plugins/oxi-op/app.tsx', '.github/workflows/ci.yml'])['ui_smoke'], [])
        runner = plan(['scripts/ui-smoke/run.mjs'])
        self.assertIn('vpn-guard', runner['ui_smoke'])
        self.assertFalse(active_rows(runner))
        self.assertFalse(runner['cursor'] or runner['provider_icons'])
        self.assertIn('vpn-guard', plan(['.github/workflows/ci-extended.yml'])['ui_smoke'])

    def test_runtime_ui_imports_are_covered_by_smoke_selector(self):
        root = Path(__file__).resolve().parent.parent
        imp_line = re.compile(r"""^\s*(?:import|export)\s+(?!type\b)(.+?)\s+from\s+["'](\.[^"']+)["']""", re.M)

        def resolve(base_file, spec):
            target = (base_file.parent / spec).resolve()
            cands = ([target.with_suffix('.ts'), target.with_suffix('.tsx'), target]
                     if target.suffix == '.js'
                     else [target, target.with_suffix('.ts'), target.with_suffix('.tsx'),
                           target / 'index.ts', target / 'index.tsx']
                     if target.suffix == '' else [target])
            return next((c for c in cands if c.is_file()), None)

        def runtime_imports(source_file):
            results = []
            for match in imp_line.finditer(source_file.read_text(encoding='utf-8')):
                clause = match.group(1).strip()
                if clause.startswith('{') and clause.endswith('}'):
                    items = [x.strip() for x in clause[1:-1].split(',') if x.strip()]
                    if items and all(x.startswith('type ') for x in items):
                        continue
                resolved = resolve(source_file, match.group(2))
                if resolved is not None:
                    results.append(resolved)
            return results

        for plugin in SMOKE_PLUGINS:
            pdir = root / 'plugins' / plugin
            # Browser bundle entrypoints (TSX UI modules and browser preview shims):
            # traverse their full transitive runtime dependency graph.
            queue = [f.resolve() for f in pdir.rglob('*') if 'node_modules' not in f.parts and f.is_file() and (
                (f.suffix == '.tsx' and not f.name.endswith('.test.tsx'))
                or (f.relative_to(pdir).as_posix() == 'preview/sdk.ts')
            )]
            seen = set()
            while queue:
                current = queue.pop(0)
                if current in seen:
                    continue
                seen.add(current)
                for dep in runtime_imports(current):
                    if not dep.is_relative_to(pdir):
                        continue
                    rel = f'plugins/{plugin}/{dep.relative_to(pdir).as_posix()}'
                    with self.subTest(plugin=plugin, imported=rel):
                        self.assertIn(plugin, plan([rel])['ui_smoke'],
                                      f'Transitive runtime UI dependency {rel} imported by {current.relative_to(root)} must trigger ui_smoke')
                    if dep not in seen:
                        queue.append(dep)

    def test_event_plan_gates_browser_smoke_by_ui_changes(self):
        from unittest.mock import patch
        import ci_plan

        with patch.object(ci_plan, 'linear_diff', return_value=[POOL + 'src/server.ts']), \
             patch.object(ci_plan, 'tag_baseline', return_value='refs/tags/account-pool-balanced/v0.0.1'), \
             patch.object(ci_plan, 'coherent_version_paths', return_value=set()):
            # Main push always retains full browser/WebKit smoke across all registered previews.
            self.assertEqual(event_plan('push', 'refs/heads/main', 'HEAD', '', 'base')['ui_smoke'], SMOKE_PLUGINS)
            # Proven server-only release tag skips browser/WebKit smoke for fast hotfix delivery.
            self.assertEqual(event_plan('push', 'refs/tags/account-pool-balanced/v0.0.2', 'HEAD', '', '')['ui_smoke'], [])
            # Manual full dispatch always runs all previews.
            self.assertEqual(event_plan('workflow_dispatch', 'refs/heads/main', 'HEAD', '', '', dispatch_full=True)['ui_smoke'], SMOKE_PLUGINS)

        with patch.object(ci_plan, 'linear_diff', return_value=[POOL + 'app.tsx']), \
             patch.object(ci_plan, 'tag_baseline', return_value='refs/tags/account-pool-balanced/v0.0.1'), \
             patch.object(ci_plan, 'coherent_version_paths', return_value=set()):
            # UI change on main push keeps full browser smoke; release tag runs browser smoke for affected plugin.
            self.assertEqual(event_plan('push', 'refs/heads/main', 'HEAD', '', 'base')['ui_smoke'], SMOKE_PLUGINS)
            self.assertEqual(event_plan('push', 'refs/tags/account-pool-balanced/v0.0.2', 'HEAD', '', '')['ui_smoke'], ['account-pool-balanced'])

        with patch.object(ci_plan, 'linear_diff', return_value=None):
            # Missing tag baseline or non-linear push fails closed to all browser previews.
            self.assertEqual(event_plan('push', 'refs/heads/main', 'HEAD', '', '0' * 40)['ui_smoke'], SMOKE_PLUGINS)
            self.assertEqual(event_plan('push', 'refs/tags/account-pool-balanced/v0.0.2', 'HEAD', '', '')['ui_smoke'], SMOKE_PLUGINS)

    def test_release_pull_request_checks_its_ui_in_webkit(self):
        from unittest.mock import patch
        import ci_plan

        pool, both = 'account-pool-balanced', ['chromium', 'webkit']
        bump = {'marketplace.json', POOL + 'package.json', POOL + 'package-lock.json'}
        op = 'plugins/oxi-op/package.json'
        cases = [([POOL + 'app.tsx'], set(), [pool], ['chromium']),
                 ([POOL + 'src/server.ts'], set(), [], ['chromium']),
                 # The UI of a version-only release has met Chromium only.
                 (sorted(bump), bump, [pool], both),
                 ([*bump, POOL + 'app.tsx'], bump, [pool], both),
                 # Metadata that is not a proven version bump is not trusted either.
                 ([POOL + 'package.json'], set(), [pool], both),
                 # A plugin without a preview has nothing to open.
                 ([op], {op}, [], both)]
        for paths, versions, plugins, engines in cases:
            with self.subTest(paths=paths), \
                 patch.object(ci_plan, 'git', return_value='base'), \
                 patch.object(ci_plan, 'changed_paths', return_value=paths), \
                 patch.object(ci_plan, 'coherent_version_paths', return_value=versions):
                result = event_plan('pull_request', '', 'HEAD', 'base', '')
                self.assertEqual((result['ui_smoke'], result['ui_engines']), (plugins, engines))
        with patch.object(ci_plan, 'linear_diff', return_value=[POOL + 'app.tsx']), \
             patch.object(ci_plan, 'tag_baseline', return_value='base'), \
             patch.object(ci_plan, 'range_tested', return_value=False):
            for ref in ('refs/heads/main', 'refs/tags/account-pool-balanced/v0.0.2'):
                self.assertEqual(event_plan('push', ref, 'HEAD', '', 'base')['ui_engines'], both)

    def test_cursor_suite_follows_its_wrapper_and_harness(self):
        self.assertFalse(plan(['plugins/account-pool-balanced/app.tsx']).get('cursor'))
        for path in ('scripts/test_cursor_route.py',
                     'plugins/account-pool-balanced/scripts/cursor-route.py'):
            with self.subTest(path=path):
                self.assertTrue(plan([path]).get('cursor'))

    def test_cursor_input_contract(self):
        root = Path(__file__).resolve().parent.parent
        test = ast.parse((root / CURSOR_TEST).read_text())
        wrapper = next(node.value for node in test.body if isinstance(node, ast.Assign)
                       and any(isinstance(target, ast.Name) and target.id == 'WRAPPER'
                               for target in node.targets))
        self.assertIsInstance(wrapper.op, ast.Div)
        self.assertEqual(wrapper.right.value, CURSOR_WRAPPER)
        for path in (CURSOR_TEST, CURSOR_WRAPPER,
                     'plugins/account-pool-balanced/scripts/cursor-helper.py',
                     'plugins/account-pool-balanced/scripts/new-local-helper.py'):
            self.assertTrue(plan([path])['cursor'], path)
        for path in (CURSOR_TEST, CURSOR_WRAPPER):
            # The gateway subprocess and its harness currently use only stdlib
            # plus this explicit dynamic import of the wrapper.
            tree = ast.parse((root / path).read_text())
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        self.assertIn(alias.name.split('.')[0], sys.stdlib_module_names, path)
                if isinstance(node, ast.ImportFrom):
                    self.assertEqual(node.level, 0, path)
                    self.assertIn(node.module.split('.')[0], sys.stdlib_module_names, path)

    def test_pool_typescript_uses_the_package_suite_for_cursor_wire_coverage(self):
        for path in ('src/server.ts', 'src/standalone/runtime.ts', 'src/cursor-adapter.ts'):
            with self.subTest(path=path):
                result = plan([POOL + path])
                self.assertFalse(result['cursor'])
                self.assertEqual(active_rows(result), [
                    {'os': 'ubuntu-latest', 'plugin': 'account-pool-balanced'},
                    {'os': 'macos-latest', 'plugin': 'account-pool-balanced'},
                ])

    def test_quota_pr_does_not_run_the_python_gateway_or_session_tree(self):
        paths = ['app.tsx', 'app.test.tsx', 'src/server.ts', 'src/balancer.ts', 'src/quota.ts',
                 'src/account-policy.ts', 'src/contracts.ts', 'src/hub.ts']
        result = plan([POOL + path for path in paths])
        self.assertFalse(result['cursor'])
        self.assertFalse(result['session_tree'])
        self.assertTrue(result['op'])  # The native-task fixture imports contracts.ts.
        self.assertEqual(len(active_rows(result)), 2)

    def test_session_tree_depends_on_its_plugin_or_unknown_shared_inputs(self):
        for path in ('plugins/oxi-thread-list/app.tsx', 'shared/new-helper.ts', '.github/workflows/ci.yml'):
            with self.subTest(path=path):
                self.assertTrue(plan([path])['session_tree'])
        for path in ('README.md', POOL + 'src/server.ts', POOL + 'app.tsx'):
            with self.subTest(path=path):
                self.assertFalse(plan([path])['session_tree'])
        self.assertEqual(active_rows(plan(['plugins/oxi-thread-list/app.tsx'])), [])
        self.assertTrue(plan([], full=True)['session_tree'])

    def test_cursor_does_not_follow_independent_jobs(self):
        for path in ['plugins/automation-catalog/app.tsx',
                     'plugins/oxi-op/server.ts', 'plugins/oxi-thread-list/app.tsx',
                     POOL + 'scripts/claude-host-doctor.py', POOL + 'scripts/test_claude_host_doctor.py']:
            with self.subTest(path=path):
                self.assertFalse(plan([path])['cursor'])

    def test_cosmetic_pool_change_keeps_package_check(self):
        p = plan(['plugins/account-pool-balanced/app.tsx'])
        self.assertEqual(active_rows(p), [{'os': 'ubuntu-latest', 'plugin': 'account-pool-balanced'}])
        self.assertFalse(p['op'])

    def test_pool_settings_regression_tests_run_on_macos(self):
        p = plan(['plugins/account-pool-balanced/app.test.tsx'])
        self.assertEqual(active_rows(p), [
            {'os': 'ubuntu-latest', 'plugin': 'account-pool-balanced'},
            {'os': 'macos-latest', 'plugin': 'account-pool-balanced'},
        ])

    def test_os_bound_changes_require_mac(self):
        for name in ['browser-host.ts', 'host.ts', 'devin-launcher.ts', 'new-platform.ts']:
            with self.subTest(name=name):
                p = plan(['plugins/account-pool-balanced/src/' + name])
                self.assertEqual(len(active_rows(p)), 2)

    def test_portable_routing_and_its_tests_keep_critical_linux(self):
        for name in ['balancer.ts', 'balancer.test.ts']:
            p = plan(['plugins/account-pool-balanced/src/' + name])
            self.assertEqual(len(active_rows(p)), 1)

    def test_portable_pool_server_change_runs_linux_and_keeps_mac_context(self):
        result = plan([POOL + 'src/hub.ts', POOL + 'src/server.test.ts'])
        self.assertEqual(active_rows(result), [
            {'os': 'ubuntu-latest', 'plugin': 'account-pool-balanced'},
        ])
        self.assertIn({'os': 'macos-latest', 'plugin': 'account-pool-balanced', 'run': False},
                      result['matrix']['include'])
        self.assertFalse(result['cursor'])

    def test_op_pool_dependencies_require_cross_plugin_integration(self):
        root = Path(__file__).resolve().parent.parent
        fixture = (root / 'plugins/oxi-op/test/native-task-host.mjs').read_text()
        match = re.search(r'for\(const name of (\[[^\]]+\])\)', fixture)
        self.assertIsNotNone(match, 'Keep the OP fixture dependency contract explicit')
        modules = ast.literal_eval(match.group(1))
        self.assertEqual(set(modules), OP_POOL_MODULES)
        for module in modules:
            with self.subTest(module=module):
                p = plan(['plugins/account-pool-balanced/src/' + module + '.ts'])
                self.assertTrue(p['op'], 'Pooler dependency must run OP integration tests')
                self.assertEqual(len(active_rows(p)), 1 if module in PORTABLE else 2)
        self.assertFalse(plan(['plugins/account-pool-balanced/src/hub.ts'])['op'])

    def test_unknown_shared_and_workflow_changes_fail_closed(self):
        for path in ['new-file', 'shared/vpn-evidence.ts', '.github/workflows/ci.yml',
                     'scripts/new_helper.py', 'plugins/new-plugin/file.ts']:
            with self.subTest(path=path):
                p = plan([path])
                self.assertEqual(len(active_rows(p)), len(PLUGINS) * 2)
                self.assertTrue(p['op'])
                self.assertTrue(p['cursor'])

    def test_deleted_old_path_and_renamed_new_path_are_both_considered(self):
        p = plan(['plugins/account-pool-balanced/src/host.ts', 'docs/moved.md'])
        self.assertEqual(len(active_rows(p)), 2)

    def test_docs_and_full_mode(self):
        self.assertEqual(active_rows(plan(['README.md'])), [])
        self.assertEqual(len(active_rows(plan([], full=True))), len(PLUGINS) * 2)

class RequiredContextTests(unittest.TestCase):
    def test_required_contexts_exist_without_running_unaffected_plugins(self):
        required = {(os, plugin) for os in ['ubuntu-latest', 'macos-latest']
                    for plugin in ['account-pool-balanced', 'automation-catalog']}
        for paths, active in [
            (['plugins/account-pool-balanced/src/browser-host.ts'],
             {pair for pair in required if pair[1] == 'account-pool-balanced'}),
            (['plugins/automation-catalog/src/server.ts'],
             {pair for pair in required if pair[1] == 'automation-catalog'}),
            (['README.md'], set()),
        ]:
            with self.subTest(paths=paths):
                result = plan(paths)
                rows = result['matrix']['include']
                self.assertTrue(result['check'])
                self.assertEqual({(r['os'], r['plugin']) for r in rows},
                                 required - {('ubuntu-latest', 'account-pool-balanced')})
                self.assertEqual({(r['os'], r['plugin']) for r in active_rows(result)}, active)
                self.assertTrue(all(r['os'] == 'ubuntu-latest' for r in linux_rows(result)))
                self.assertEqual(len(rows), 3)

    def test_only_linux_runs_in_protected_matrix(self):
        full = plan([], full=True)
        self.assertEqual(linux_rows(full), [{'os': 'ubuntu-latest', 'plugin': p} for p in PLUGINS])
        self.assertEqual([r for r in full['matrix']['include'] if not r['run']], [
            {'os': 'macos-latest', 'plugin': p, 'run': False}
            for p in ('account-pool-balanced', 'automation-catalog')])
        self.assertEqual(full['mac_matrix']['include'],
                         [{'os': 'macos-latest', 'plugin': p} for p in PLUGINS])
        self.assertTrue(full['mac_check'] and full['op_mac'])

    def test_partial_mac_dispatch_selects_only_affected_suites(self):
        for path, plugins, op in [
            ('README.md', [], False),
            ('plugins/vpn-guard/host.ts', ['vpn-guard'], False),
            (POOL + 'src/hub.ts', [], False),
            (POOL + 'src/native-sessions.ts', ['account-pool-balanced'], True),
            ('plugins/oxi-op/server.ts', [], True),
        ]:
            with self.subTest(path=path):
                result = plan([path])
                self.assertEqual([r['plugin'] for r in result['mac_matrix']['include']], plugins)
                self.assertEqual(result['mac_check'], bool(plugins))
                self.assertEqual(result['op_mac'], op)

    def test_workflow_names_and_step_gates(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/ci.yml').read_text()
        job = workflow.split('\n  check:\n')[1].split('\n  pool-build:')[0]
        self.assertIn('name: check (${{ matrix.os }}, ${{ matrix.plugin }})', job)
        self.assertIn("runs-on: ${{ matrix.run && matrix.os || 'ubuntu-latest' }}", job)
        self.assertNotIn('    if:', job.split('    strategy:')[0])
        # Every expensive step, including checkout/setup, must be conditional.
        for step in job.split('      - ')[1:]:
            self.assertIn('if: matrix.run', step)

    def test_pool_context_reports_its_selected_jobs(self):
        import subprocess
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/ci.yml').read_text()
        job = workflow.split('\n  pool-check:\n')[1].split('\n  session-tree:')[0]
        self.assertIn('    name: check (ubuntu-latest, account-pool-balanced)\n    if: always()\n'
                      '    needs: [plan, pool-build, pool-tests]\n', job)
        script = job.split('        run: |\n')[1]

        def accepts(plan_result, build, tests):
            return subprocess.run(['bash', '-ec', script], capture_output=True, timeout=10, env={
                **os.environ, 'PLAN': plan_result, 'BUILD': build, 'TESTS': tests}).returncode == 0

        self.assertTrue(accepts('success', 'true/success', 'true/success'))
        self.assertTrue(accepts('success', 'true/success', 'false/skipped'))
        self.assertTrue(accepts('success', 'false/skipped', 'false/skipped'))
        for values in [('failure', '/skipped', '/skipped'), ('success', '/skipped', 'true/success'),
                       ('success', 'true/skipped', 'true/success'), ('success', 'true/success', 'true/failure'),
                       ('success', 'true/success', 'true/cancelled'), ('success', 'true/success', 'true/skipped')]:
            with self.subTest(values=values):
                self.assertFalse(accepts(*values))

    def test_pool_shards_cover_the_whole_suite(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/ci.yml').read_text()
        job = workflow.split('\n  pool-tests:\n')[1].split('\n\n')[0]
        shards = json.loads(re.search(r'shard: (\[.*\])', job)[1])
        count = int(re.search(r'POOL_TEST_SHARD: \$\{\{ matrix.shard \}\}/(\d+)\n', job)[1])
        self.assertEqual(shards, list(range(1, count + 1)))
        self.assertIn('run: npm test -- --shard="$POOL_TEST_SHARD"', job)


class ReleaseGateTests(unittest.TestCase):
    def test_linux_jobs_block_independently_of_mac(self):
        from ci_release_gate import validate
        needs = {name: {'result': 'success'} for name in [
            'plan', 'public-hygiene', 'secrets', 'session-tree', 'check', 'pool-check', 'pool-build',
            'pool-tests', 'auto-archive', 'oxi-op', 'cursor-gateway', 'provider-icons', 'ui-smoke']}
        outputs = dict(check='true', pool='true', pool_tests='true', op='true', archive='false',
                       cursor='false', provider_icons='false', ui_smoke='[]')
        needs['plan']['outputs'] = outputs
        validate(needs)
        validate({**needs, 'ui-smoke': {'result': 'skipped'}})
        for plugins in (['account-pool-balanced'], ['account-pool-balanced', 'vpn-guard']):
            with self.subTest(plugins=plugins):
                outputs['ui_smoke'] = json.dumps(plugins)
                validate(needs)
                with self.assertRaises(ValueError):
                    validate({**needs, 'ui-smoke': {'result': 'skipped'}})
        outputs['ui_smoke'] = '[]'
        for value in ('', 'null', 'true', '["../bad"]', '[1]'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate({**needs, 'plan': {'result': 'success', 'outputs': {**outputs, 'ui_smoke': value}}})
        for result in ('cancelled', 'failure'):
            with self.assertRaises(ValueError):
                validate({**needs, 'ui-smoke': {'result': result}})
        for name in ('check', 'pool-check', 'pool-build', 'pool-tests', 'oxi-op'):
            for bad in ('skipped', 'failure', 'cancelled'):
                with self.subTest(name=name, bad=bad), self.assertRaises(ValueError):
                    validate({**needs, name: {'result': bad}})
        outputs['check'] = 'false'
        with self.assertRaises(ValueError):
            validate(needs)
        with self.assertRaises(ValueError):
            validate({**needs, 'check': {'result': 'skipped'}})

    def test_selected_skips_fail_and_unselected_skips_pass(self):
        from ci_release_gate import validate
        needs = {name: {'result': 'success'} for name in ['plan', 'public-hygiene', 'secrets', 'session-tree',
                 'check', 'pool-check', 'pool-build', 'pool-tests', 'auto-archive', 'oxi-op', 'cursor-gateway', 'provider-icons', 'ui-smoke']}
        needs['plan']['outputs'] = dict(check='true', pool='true', pool_tests='false', archive='false', op='false', cursor='true',
                                        provider_icons='true', ui_smoke='["vpn-guard"]')
        needs['auto-archive']['result'] = 'skipped'
        needs['oxi-op']['result'] = 'skipped'
        needs['pool-tests']['result'] = 'skipped'
        validate(needs)
        for name in ['plan', 'public-hygiene', 'secrets', 'session-tree', 'check', 'cursor-gateway', 'provider-icons', 'ui-smoke']:
            with self.subTest(name=name):
                original = needs[name]['result']
                for bad in ['skipped', 'cancelled', 'failure']:
                    needs[name]['result'] = bad
                    with self.assertRaises(ValueError):
                        validate(needs)
                needs[name]['result'] = original
        gateway = needs.pop('cursor-gateway')
        with self.assertRaises(ValueError):
            validate(needs)
        needs['cursor-gateway'] = gateway
        needs['plan']['outputs']['cursor'] = 'false'
        needs['cursor-gateway']['result'] = 'skipped'
        validate(needs)
        needs['plan']['outputs']['provider_icons'] = 'false'
        needs['provider-icons']['result'] = 'skipped'
        validate(needs)
        needs['plan']['outputs']['provider_icons'] = 'true'
        needs['provider-icons']['result'] = 'success'
        needs['plan']['outputs']['cursor'] = 'invalid'
        with self.assertRaises(ValueError):
            validate(needs)
        del needs['plan']['outputs']['cursor']
        with self.assertRaises(KeyError):
            validate(needs)


class WorkflowContractTests(unittest.TestCase):
    def test_mac_runners_require_manual_dispatch(self):
        workflows = Path(__file__).resolve().parent.parent / '.github/workflows'
        for path in workflows.glob('*.y*ml'):
            workflow = path.read_text()
            if 'macos-latest' not in workflow:
                continue
            with self.subTest(workflow=path.name):
                triggers = workflow.split('\non:\n', 1)[1].split('\npermissions:', 1)[0]
                self.assertEqual(re.findall(r'^  (\S+):', triggers, re.MULTILINE), ['workflow_dispatch'])

    def test_extended_matrices_are_linux_only(self):
        path = Path(__file__).resolve().parent.parent / '.github/workflows/ci-extended.yml'
        extended = path.read_text()
        self.assertNotIn('macos-latest', extended)
        for name in ('check', 'cursor-gateway', 'oxi-op'):
            with self.subTest(job=name):
                job = extended.split(f'\n  {name}:\n')[1].split('\n\n')[0]
                self.assertIn('        os: [ubuntu-latest]\n', job)

    def test_real_mac_jobs_are_separate_from_required_contexts(self):
        workflows = Path(__file__).resolve().parent.parent / '.github/workflows'
        critical = (workflows / 'ci.yml').read_text()
        self.assertNotIn('macos-latest', critical)
        for name in ('oxi-op',):
            job = critical.split(f'\n  {name}:\n')[1].split('\n\n')[0]
            self.assertIn('runs-on: ubuntu-latest', job)
        post = (workflows / 'macos-post-merge.yml').read_text()
        self.assertNotIn('pull_request', post)
        self.assertNotIn('release-gate', post)
        self.assertNotIn('continue-on-error', post)
        self.assertNotIn('name: check (', post)
        for line in ('workflow_dispatch:', 'default: true',
                     'inputs.full', 'fetch-depth: 0', 'python3 scripts/ci_plan.py',
                     'needs.select.outputs.mac_matrix', 'needs.select.outputs.mac_check',
                     'needs.select.outputs.op_mac',
                     'run: npm test', 'npx vitest run', 'test_catalog*.py',
                     'test_claude_host_doctor.py',
                     'bb-app@0.48.1', 'OXI_TEST_REMOTE_EXECUTION'):
            self.assertIn(line, post)
        self.assertEqual(post.count('runs-on: macos-latest'), 3)

    def test_manual_mac_retains_package_and_auxiliary_commands(self):
        workflows = Path(__file__).resolve().parent.parent / '.github/workflows'
        critical = (workflows / 'ci.yml').read_text()
        post = (workflows / 'macos-post-merge.yml').read_text()

        def commands(workflow, name):
            job = workflow.split(f'\n  {name}:\n')[1].split('\n\n')[0]
            steps = job.split('      - ')[1:]
            return [line for step in steps if not step.startswith(
                    ('name: Projects compatibility', 'name: Explain inactive context'))
                    for line in step.splitlines() if 'run: ' in line or 'working-directory:' in line
                    or (line.startswith('          ') and 'persist-credentials:' not in line)]

        for linux, mac in [('check', 'mac-packages'),
                           ('oxi-op', 'mac-oxi-op')]:
            with self.subTest(job=linux):
                self.assertEqual(commands(critical, linux), commands(post, mac))

    def test_full_suite_and_secret_checks_are_preserved(self):
        root = Path(__file__).resolve().parent.parent
        critical = (root / '.github/workflows/ci.yml').read_text()
        extended = (root / '.github/workflows/ci-extended.yml').read_text()
        self.assertIn('run: npm test\n', critical)
        self.assertNotIn('testNamePattern', critical)
        self.assertIn('run: npm test', extended)
        self.assertNotIn('  pull_request:', extended)
        for workflow in (critical, extended):
            self.assertIn("--log-opts='--all'", workflow)
            self.assertIn('python3 scripts/check_hygiene.py', workflow)
        self.assertIn('run: python3 scripts/ci_release_gate.py', critical)
        for workflow in (critical, extended):
            self.assertNotIn('  schedule:', workflow)
            self.assertIn('  workflow_dispatch:', workflow)
        # Protected CI workflow_dispatch must always run the full plan (never partial).
        self.assertNotIn('DISPATCH_FULL', critical)
        self.assertNotIn('inputs.full', critical)
        self.assertIn('steps.select.outputs.cursor', critical)
        self.assertIn('release-gate:\n    if: always()', critical)
        self.assertIn('session-tree, cursor-gateway, provider-icons, ui-smoke]', critical)

    def test_slow_passes_run_at_night_and_not_on_pull_requests(self):
        workflows = Path(__file__).resolve().parents[1] / '.github/workflows'
        nightly = (workflows / 'nightly.yml').read_text()
        self.assertIn('  schedule:\n', nightly)
        self.assertEqual(nightly.count('uses: ./.github/workflows/ci-extended.yml'), 2)
        self.assertIn('ui_plugins: ${{ needs.plan.outputs.ui_smoke }}', nightly)
        extended = (workflows / 'ci-extended.yml').read_text()
        # Two calls from one workflow must not cancel each other.
        self.assertIn("${{ inputs.ui_plugins && 'browser' || 'packages' }}\n", extended)
        for path in ('nightly.yml', 'stand.yml'):
            with self.subTest(path=path):
                self.assertNotIn('pull_request', (workflows / path).read_text())

    def test_text_edits_recheck_the_text_without_new_test_runs(self):
        workflows = Path(__file__).resolve().parents[1] / '.github/workflows'
        critical = (workflows / 'ci.yml').read_text()
        self.assertIn('    types: [opened, synchronize, reopened]\n', critical)
        text = (workflows / 'pr-text.yml').read_text()
        self.assertIn('    types: [edited]\n', text)
        self.assertIn('\n  public-hygiene:\n', text)
        command = 'python3 scripts/check_hygiene.py --pr-metadata "$GITHUB_EVENT_PATH"'
        self.assertIn(command, text)
        self.assertIn(command, critical)

    def test_text_check_requires_ci_after_a_base_change(self):
        import subprocess
        import tempfile
        text = (Path(__file__).resolve().parents[1] / '.github/workflows/pr-text.yml').read_text()
        script = text.split('        run: |\n')[1].split('      - uses:')[0]
        with tempfile.TemporaryDirectory() as tmp:
            stub = Path(tmp) / 'gh'
            stub.write_text('#!/bin/bash\n[[ "$*" == */events* ]] && printf "$CHANGED" || printf "$STARTED"\n')
            stub.chmod(0o755)
            for changed, started, accepted in [
                ('', '', True),
                ('2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', False),
                ('2026-01-02T00:00:00Z', '', False),
                ('2026-01-01T00:00:00Z\\n2026-01-03T00:00:00Z', '2026-01-02T00:00:00Z', False),
                ('2026-01-02T00:00:00Z', '2026-01-02T00:00:01Z', True),
            ]:
                with self.subTest(changed=changed, started=started):
                    result = subprocess.run(['bash', '-eo', 'pipefail', '-c', script], capture_output=True, timeout=10,
                                            env={'PATH': tmp + ':' + os.environ['PATH'], 'CHANGED': changed, 'STARTED': started,
                                                 'REPO': 'o/r', 'NUMBER': '1', 'HEAD': 'h'})
                    self.assertEqual(result.returncode == 0, accepted, result.stderr)

    def test_browser_call_does_not_duplicate_the_extended_suite(self):
        workflows = Path(__file__).resolve().parents[1] / '.github/workflows'
        critical = (workflows / 'ci.yml').read_text()
        call = critical.split('\n  ui-smoke:\n')[1].split('\n\n')[0]
        self.assertIn("if: needs.plan.outputs.ui_smoke != '[]'", call)
        self.assertIn('uses: ./.github/workflows/ci-extended.yml', call)
        self.assertIn('ui_plugins: ${{ needs.plan.outputs.ui_smoke }}', call)
        old, browser = (workflows / 'ci-extended.yml').read_text().split('\n  browser:\n')
        jobs = old.split('\njobs:\n')[1]
        for job in re.split(r'^  [\w-]+:\n', jobs, flags=re.MULTILINE)[1:]:
            self.assertTrue(job.startswith("    if: inputs.ui_plugins == ''\n"))
        self.assertIn("if: inputs.ui_plugins != ''", browser)
        self.assertIn('    timeout-minutes: 8\n', browser)
        self.assertIn('      - name: Exercise the synthetic preview\n        timeout-minutes: 6\n', browser)
        self.assertIn("if: matrix.plugin == 'account-pool-balanced'\n"
                      "        working-directory: plugins/account-pool-balanced\n"
                      "        run: npm exec --yes --package=bb-app@", browser)
        self.assertLess(browser.index('bb plugin build .'), browser.index('node scripts/ui-smoke/run.mjs'))
        self.assertIn('ui_engines: ${{ needs.plan.outputs.ui_engines }}', call)
        self.assertIn('engine: ${{ fromJSON(inputs.ui_engines) }}', browser)
        self.assertIn('run: node scripts/ui-smoke/run.mjs "$PLUGIN" --engine "$ENGINE" --theme "$THEME"', browser)
        # Each engine sees both themes once: Chromium in one job, WebKit in two.
        themes = re.search(r'^        theme: \[(.+)\]$', browser, re.MULTILINE)[1].split(', ')
        excluded = re.findall(r'^          - \{engine: (\w+), theme: (\w+)\}$', browser, re.MULTILINE)
        self.assertEqual({engine: [t for t in themes if (engine, t) not in excluded] for engine in ('chromium', 'webkit')},
                         {'chromium': ['all'], 'webkit': ['light', 'dark']})
        self.assertIn('name: ui-${{ matrix.plugin }}-${{ matrix.engine }}-${{ matrix.theme }}\n', browser)
        self.assertNotIn('continue-on-error', browser)

    def assert_gateway_suite(self, workflow, job):
        self.assertEqual(workflow.count('test_cursor_route.py'), 1)
        self.assertNotIn('continue-on-error', job)
        self.assertIn("python-version: '3.12'", job)
        self.assertIn('    timeout-minutes: 12\n', job)
        self.assertIn('        run: python3 -m unittest discover -s scripts -p test_cursor_route.py -v\n', job)

    def test_cursor_gate_and_extended_keep_linux(self):
        workflows = Path(__file__).resolve().parent.parent / '.github/workflows'
        for filename in ('ci.yml', 'ci-extended.yml'):
            with self.subTest(filename=filename):
                workflow = (workflows / filename).read_text()
                job = workflow.split('\n  cursor-gateway:\n')[1].split('\n  secrets:')[0]
                self.assert_gateway_suite(workflow, job)
                self.assertIn('        os: [ubuntu-latest]\n', job)
                self.assertIn('    runs-on: ${{ matrix.os }}\n', job)
                if filename == 'ci.yml':
                    self.assertNotIn('macos-latest', job)
                    self.assertIn("    needs: plan\n    if: needs.plan.outputs.cursor == 'true'\n", job)
                else:
                    self.assertEqual(re.findall(r'^\s*if: (.*)$', job, re.MULTILINE),
                                     ["inputs.ui_plugins == ''"])

    def test_cursor_mac_runs_on_manual_dispatch(self):
        path = Path(__file__).resolve().parent.parent / '.github/workflows/cursor-macos.yml'
        self.assertTrue(path.is_file())
        workflow = path.read_text()
        triggers = workflow.split('\non:\n')[1].split('\n\n')[0]
        self.assertEqual(triggers, '  workflow_dispatch:')
        job = workflow.split('\n  cursor-gateway-macos:\n')[1]
        self.assertNotIn('    if:', job)
        self.assertIn('    runs-on: macos-latest\n', job)
        self.assert_gateway_suite(workflow, job)

    def test_projects_suite_and_repository_checks_run_once_per_scope(self):
        root = Path(__file__).resolve().parent.parent
        for workflow_path in ('.github/workflows/ci.yml', '.github/workflows/ci-extended.yml'):
            workflow = (root / workflow_path).read_text()
            with self.subTest(workflow=workflow_path):
                self.assertEqual(workflow.count('node scripts/check-manifests.mjs'), 1)
                self.assertEqual(workflow.count('node scripts/check-vpn-contract.mjs'), 1)
                self.assertEqual(workflow.count('node scripts/check-ui-language.mjs'), 1)
                matrix = re.split(r'\n  (?:pool-build|cursor-gateway):', workflow.split('\n  check:\n')[1], maxsplit=1)[0]
                self.assertEqual(matrix.count('run: npx vitest run'), 1)
                self.assertEqual(matrix.count('run: npm test'), 1)
                hygiene = workflow.split('\n  public-hygiene:\n')[1].split('\n  check:')[0]
                self.assertIn('node scripts/check-manifests.mjs', hygiene)
                self.assertIn('node scripts/check-vpn-contract.mjs', hygiene)
                self.assertIn('node scripts/check-ui-language.mjs', hygiene)
                projects = json.loads((root / 'plugins/oxi-projects/package.json').read_text())
                self.assertIn('test/*.test.ts', projects['scripts']['test'])
                self.assertIn("'test/**'", (root / 'plugins/oxi-projects/vitest.config.ts').read_text())

    def test_provider_icons_selects_its_own_job_only(self):
        result = plan(['plugins/oxi-provider-icons/app.tsx'])
        self.assertTrue(result['provider_icons'])
        self.assertEqual(active_rows(result), [])
        self.assertFalse(result['session_tree'])
        for path in ('plugins/oxi-thread-list/app.tsx', 'plugins/account-pool-balanced/app.tsx'):
            with self.subTest(path=path):
                self.assertFalse(plan([path])['provider_icons'])
        # Catalog and shared repository changes keep the full plan.
        for path in ('marketplace.json', '.bb/plugins.json', 'scripts/ci_plan.py'):
            with self.subTest(path=path):
                self.assertTrue(plan([path])['provider_icons'])
        self.assertTrue(plan([], full=True)['provider_icons'])

    def test_session_tree_keeps_its_context_and_gates_expensive_steps(self):
        root = Path(__file__).resolve().parent.parent
        workflow = (root / '.github/workflows/ci.yml').read_text()
        job = workflow.split('\n  session-tree:\n')[1].split('\n  cursor-gateway:')[0]
        before_steps, steps = job.split('    steps:\n')
        self.assertIn('needs: plan', before_steps)
        self.assertNotIn('    if:', before_steps)
        active, placeholder = steps.split('      - name: Report unchanged Session Tree')
        for step in active.split('      - ')[1:]:
            self.assertIn("if: needs.plan.outputs.session_tree == 'true'", step)
        self.assertIn("if: needs.plan.outputs.session_tree != 'true'", placeholder)
        self.assertIn('run: test "$SELECTED" = false', placeholder)

    def test_documented_ownership_matches_inventory_and_jobs(self):
        root = Path(__file__).resolve().parent.parent
        docs = (root / 'docs/ci-selection.md').read_text()
        inventory = {p.parent.name for p in (root / 'plugins').glob('*/package.json')}
        market = {p['id'] for p in json.loads((root / 'marketplace.json').read_text())['plugins']}
        rows = re.findall(r'^\| `([a-z-]+)` \| `([a-z-]+)`', docs, re.MULTILINE)
        self.assertEqual(len(rows), len(inventory))
        expected = {plugin: 'check' for plugin in PLUGINS}
        expected.update({'oxi-thread-list': 'session-tree', 'oxi-op': 'oxi-op', 'auto-archive': 'auto-archive',
                         'oxi-provider-icons': 'provider-icons'})
        self.assertEqual(set(expected), inventory)
        self.assertEqual(set(expected), market)
        self.assertEqual(dict(rows), expected)
        extended = (root / '.github/workflows/ci-extended.yml').read_text()
        matrix = re.search(r'^        plugin: \[([^\]]+)\]', extended, re.MULTILINE)
        self.assertEqual(set(matrix[1].split(', ')), set(PLUGINS))

class CliTests(unittest.TestCase):
    def test_real_git_diff_includes_deleted_os_code(self):
        import subprocess
        import tempfile
        script = Path(__file__).with_name('ci_plan.py').resolve()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def git(*args):
                result = subprocess.run(['git', *args], cwd=root,
                                        capture_output=True, text=True, timeout=10)
                if result.returncode:
                    raise RuntimeError(result.stderr)
                return result.stdout.strip()
            git('init', '-q')
            # The host's git identity wrapper requires the repo selector even
            # for synthetic local commits. Never commit the selector itself.
            selector = script.parent.parent / '.gh-account'
            (root / '.gitignore').write_text('.gh-account\n')
            if selector.exists():
                (root / '.gh-account').write_bytes(selector.read_bytes())
            path = root / 'plugins/account-pool-balanced/src/browser-host.ts'
            path.parent.mkdir(parents=True)
            path.write_text('// synthetic fixture\n')
            git('add', '.')
            git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid',
                'commit', '-qm', 'fixture base')
            base = git('rev-parse', 'HEAD')
            moved = root / 'docs/moved.md'
            moved.parent.mkdir()
            path.rename(moved)
            git('add', '-A')
            git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid',
                'commit', '-qm', 'fixture move')
            output = root / 'output'

            def event(name, ref='', before='', pr_base=base, dispatch_full='true'):
                output.write_text('')
                subprocess.run(['python3', str(script)], cwd=root, check=True, timeout=10,
                               env={**os.environ, 'EVENT_NAME': name, 'GIT_REF': ref,
                                    'PUSH_BEFORE': before, 'DIFF_BASE': pr_base, 'DISPATCH_FULL': dispatch_full,
                                    'DIFF_HEAD': 'HEAD', 'GITHUB_OUTPUT': str(output)})
                return {key: json.loads(value) for key, value in
                        (line.split('=', 1) for line in output.read_text().splitlines())}

            result = event('pull_request')
            self.assertEqual(result['ui_smoke'], [])
            self.assertFalse(result['cursor'])
            self.assertEqual(len(active_rows(result)), 2)
            self.assertEqual(len(result['matrix']['include']), 3)
            git('tag', 'account-pool-balanced/v0.0.1', base)
            git('tag', 'account-pool-balanced/v0.0.2')
            result = event('push', 'refs/tags/account-pool-balanced/v0.0.2')
            self.assertEqual(result['ui_smoke'], [])
            self.assertEqual(len(active_rows(result)), 2)
            self.assertEqual(len(result['matrix']['include']), 3)

            main = 'refs/heads/main'
            main_push = event('push', main, base)
            self.assertEqual(main_push['ui_smoke'], SMOKE_PLUGINS)
            self.assertFalse(main_push['cursor'])
            result = event('push', main, '0' * 40)
            self.assertEqual(len(active_rows(result)), len(PLUGINS) * 2)
            self.assertEqual(result['ui_smoke'], SMOKE_PLUGINS)
            self.assertTrue(result['cursor'])
            manual_full = event('workflow_dispatch', main, base)
            self.assertTrue(manual_full['cursor'])
            self.assertEqual(manual_full['ui_smoke'], SMOKE_PLUGINS)
            partial_dispatch = event('workflow_dispatch', main, dispatch_full='false')
            self.assertEqual({k: v for k, v in partial_dispatch.items() if k != 'ui_smoke'},
                             {k: v for k, v in main_push.items() if k != 'ui_smoke'})
            self.assertEqual(partial_dispatch['ui_smoke'], [])

            before = git('rev-parse', 'HEAD')
            hub = root / POOL / 'src/hub.ts'
            hub.write_text('// portable server behavior\n')
            git('add', str(hub))
            git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid',
                'commit', '-qm', 'fixture portable pool')
            result = event('push', main, before)
            self.assertEqual(active_rows(result), [
                {'os': 'ubuntu-latest', 'plugin': 'account-pool-balanced'},
            ])
            self.assertEqual(result['ui_smoke'], SMOKE_PLUGINS)
            self.assertFalse(result['cursor'])
            git('tag', 'account-pool-balanced/v0.0.3')
            tag_result = event('push', 'refs/tags/account-pool-balanced/v0.0.3')
            self.assertEqual({k: v for k, v in tag_result.items() if k != 'ui_smoke'},
                             {k: v for k, v in result.items() if k != 'ui_smoke'})
            self.assertEqual(tag_result['ui_smoke'], [])

            # UI change on release tag selects affected plugin; main push keeps full browser smoke.
            before_ui = git('rev-parse', 'HEAD')
            ui_file = root / POOL / 'app.tsx'
            ui_file.write_text('// synthetic ui change\n')
            git('add', str(ui_file))
            git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid',
                'commit', '-qm', 'fixture pool ui')
            ui_push = event('push', main, before_ui)
            self.assertEqual(ui_push['ui_smoke'], SMOKE_PLUGINS)
            git('tag', 'account-pool-balanced/v0.0.4')
            ui_tag = event('push', 'refs/tags/account-pool-balanced/v0.0.4')
            self.assertEqual(ui_tag['ui_smoke'], ['account-pool-balanced'])
            self.assertEqual(event('pull_request', pr_base=before_ui)['ui_smoke'], ['account-pool-balanced'])

            before = git('rev-parse', 'HEAD')
            git('tag', 'automation-catalog/v0.0.1')
            self.assertTrue(event('push', 'refs/tags/automation-catalog/v0.0.1')['cursor'])

            cursor_test = root / CURSOR_TEST
            cursor_test.parent.mkdir()
            cursor_test.write_text('# synthetic gateway test change\n')
            git('add', CURSOR_TEST)
            git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid',
                'commit', '-qm', 'fixture cursor test')
            self.assertTrue(event('pull_request', pr_base=before)['cursor'])
            self.assertTrue(event('push', main, before)['cursor'])
            git('tag', 'automation-catalog/v0.0.2')
            self.assertTrue(event('push', 'refs/tags/automation-catalog/v0.0.2')['cursor'])

            catalog = root / 'plugins/automation-catalog/server.ts'
            catalog.parent.mkdir()
            catalog.write_text('// unrelated release change\n')
            git('add', str(catalog))
            git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid',
                'commit', '-qm', 'fixture catalog')
            git('tag', 'automation-catalog/v0.0.3')
            # A newer version pointing at an old ancestor cannot be the baseline.
            git('tag', 'automation-catalog/v0.0.5', base)
            self.assertFalse(event('push', 'refs/tags/automation-catalog/v0.0.3')['cursor'])


class CoverageTests(unittest.TestCase):
    def test_existing_and_new_test_paths_are_required(self):
        root = Path(__file__).resolve().parent.parent
        plugin = root / 'plugins/account-pool-balanced'
        config = (plugin / 'vitest.config.ts').read_text()
        patterns = ['src/**/*.test.ts', 'src/**/*.test.tsx', '*.test.ts', '*.test.tsx']
        for pattern in patterns:
            self.assertIn('"' + pattern + '"', config)
        # The old named root UI files and every existing source test remain covered.
        tests = list(plugin.glob('*.test.tsx')) + list((plugin / 'src').rglob('*.test.ts'))
        self.assertGreater(len(tests), 75)
        self.assertNotIn('testNamePattern', config)
        self.assertNotIn('exclude:', config)


class TriggerOverlapTests(unittest.TestCase):
    def test_main_ci_does_not_also_trigger_extended(self):
        root = Path(__file__).resolve().parent.parent
        critical = (root / '.github/workflows/ci.yml').read_text()
        extended = (root / '.github/workflows/ci-extended.yml').read_text()
        self.assertIn('branches: [main]', critical)
        self.assertIn('branches: [release/account-pool-0.4.x]', extended)
        self.assertNotIn('branches: [main', extended)
        # Manual and fallback plans retain all required platform/plugin checks.
        full = plan([], full=True)
        self.assertEqual(len(active_rows(full)), len(PLUGINS) * 2)
        self.assertTrue(full['op'])
        self.assertTrue(full['archive'])


if __name__ == '__main__':
    unittest.main()
