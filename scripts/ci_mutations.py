"""Run a small set of deterministic CI and Cursor regression mutations."""
from dataclasses import dataclass
from importlib import import_module
import io
from pathlib import Path
import sys
from types import ModuleType
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
PLANNER = 'scripts/ci_plan.py'
GATE = 'scripts/ci_release_gate.py'
WORKFLOW = '.github/workflows/ci.yml'
WRAPPER = 'plugins/account-pool-balanced/scripts/cursor-route.py'


@dataclass(frozen=True)
class Mutation:
    name: str
    path: str
    original: str
    replacement: str
    test: str


MUTATIONS = (
    Mutation('UI-only changes lose browser checks', PLANNER,
             "file.endswith('.tsx') and not is_test", 'False',
             'test_ci_plan.PlanTests.test_browser_scope_is_independent_of_full_package_checks'),
    Mutation('Pool UI contract edits lose browser checks', PLANNER,
             "'src/codex-budget.ts', 'src/contracts.ts', 'src/model-rules.ts',", '',
             'test_ci_plan.PlanTests.test_runtime_ui_imports_are_covered_by_smoke_selector'),
    Mutation('Transitive Pool UI runtime dependency loses browser checks', PLANNER,
             "'src/weekly-budget.ts',", '',
             'test_ci_plan.PlanTests.test_runtime_ui_imports_are_covered_by_smoke_selector'),
    Mutation('Catalog UI helper edits lose browser checks', PLANNER,
             "file.startswith(('components/', 'lib/')) and file.endswith('.ts') and not is_test", 'False',
             'test_ci_plan.PlanTests.test_catalog_browser_scope'),
    Mutation('Browser workflow edits lose browser checks', PLANNER,
             "or p in UI_SMOKE_WORKFLOWS", '',
             'test_ci_plan.PlanTests.test_browser_scope_is_independent_of_full_package_checks'),
    Mutation('Main push loses full browser smoke', PLANNER,
             "if event == 'push' and ref == 'refs/heads/main':\n        result['ui_smoke'] = SMOKE_PLUGINS",
             "if False:\n        result['ui_smoke'] = SMOKE_PLUGINS",
             'test_ci_plan.PlanTests.test_event_plan_gates_browser_smoke_by_ui_changes'),
    Mutation('Server-only release tag still runs WebKit browser smoke', PLANNER,
             "if event == 'push' and ref == 'refs/heads/main':\n        result['ui_smoke'] = SMOKE_PLUGINS",
             "if event != 'pull_request':\n        result['ui_smoke'] = SMOKE_PLUGINS",
             'test_ci_plan.PlanTests.test_event_plan_gates_browser_smoke_by_ui_changes'),
    Mutation('Manual full workflow_dispatch loses browser checks', PLANNER,
             "def full_plan_with_ui():\n    result = plan([], full=True)\n    result['ui_smoke'] = SMOKE_PLUGINS\n    return result",
             "def full_plan_with_ui():\n    return plan([], full=True)",
             'test_ci_plan.PlanTests.test_event_plan_gates_browser_smoke_by_ui_changes'),
    Mutation('Preview compiler config edits lose browser checks', PLANNER,
             "or dep_change or build_config", 'or dep_change',
             'test_ci_plan.PlanTests.test_pool_browser_scope'),
    Mutation('Merged content without a green run skips its tests', 'scripts/ci_reuse.py',
             "            if not commit_tested(api, commit, tree):", "            if False:",
             'test_ci_reuse.ReuseTests.test_every_commit_needs_its_own_run'),
    Mutation('A merge that changed files reuses the pull request run', 'scripts/ci_reuse.py',
             "['tree']['sha'] == tree and", "['tree']['sha'] and",
             'test_ci_reuse.ReuseTests.test_run_must_cover_the_same_content'),
    Mutation('An unreachable API counts as a green run', 'scripts/ci_reuse.py',
             "file=sys.stderr)\n        return False\n", "file=sys.stderr)\n        return True\n",
             'test_ci_reuse.ReuseTests.test_missing_answers_run_the_checks'),
    Mutation('A release with code changes skips the Pooler tests', PLANNER,
             "result['pool'] and not version_only(paths, versions)", "result['pool'] and not versions",
             'test_ci_reuse.PlanTests.test_only_a_version_change_skips_the_pooler_tests'),
    Mutation('A failed Pooler shard passes the protected check', WORKFLOW,
             'true/success|false/skipped) ;; *) exit 1', 'true/*|false/skipped) ;; *) exit 1',
             'test_ci_plan.RequiredContextTests.test_pool_context_reports_its_selected_jobs'),
    Mutation('A Pooler shard is lost', WORKFLOW, 'shard: [1, 2, 3, 4]', 'shard: [1, 2, 3]',
             'test_ci_plan.RequiredContextTests.test_pool_shards_cover_the_whole_suite'),
    Mutation('Version-only release bump still triggers browser checks', PLANNER,
             "and path not in version_set", '',
             'test_ci_plan.PlanTests.test_pool_browser_scope'),
    Mutation('skipped browser checks count as success', GATE,
             "('success',) if smoke else ('success', 'skipped')", "('success', 'skipped')",
             'test_ci_plan.ReleaseGateTests.test_selected_skips_fail_and_unselected_skips_pass'),
    Mutation('required Mac contexts run blocking tests', PLANNER,
             "'plugin': plugin, 'run': False", "'plugin': plugin, 'run': True",
             'test_ci_plan.RequiredContextTests.test_only_linux_runs_in_protected_matrix'),
    Mutation('independent Mac matrix loses a package', PLANNER,
             'for plugin in PLUGINS if plugin in mac]', "for plugin in PLUGINS if plugin in mac and plugin != 'vpn-guard']",
             'test_ci_plan.RequiredContextTests.test_partial_mac_dispatch_selects_only_affected_suites'),
    Mutation('independent OP checks no longer run', PLANNER,
             "'op_mac': op", "'op_mac': False",
             'test_ci_plan.RequiredContextTests.test_partial_mac_dispatch_selects_only_affected_suites'),
    Mutation('multi-plugin releases revert to full coverage', 'scripts/ci_versions.py',
             '    if version_only(paths, versions):', '    if len(versions) == 3 and version_only(paths, versions):',
             'test_ci_versions.ReleaseVectorTests.test_release_scope_excludes_unrelated_changes'),
    Mutation('mixed changes use the release shortcut', 'scripts/ci_versions.py',
             '    if version_only(paths, versions):', '    if versions:',
             'test_ci_versions.ReleaseVectorTests.test_release_scope_excludes_unrelated_changes'),
    Mutation('Linux package matrix can be deselected', GATE,
             "if selected.get('check') != 'true':", 'if False:',
             'test_ci_plan.ReleaseGateTests.test_linux_jobs_block_independently_of_mac'),
    Mutation('selected OP checks can be skipped', GATE,
             "('oxi-op', 'op'),", '',
             'test_ci_plan.ReleaseGateTests.test_linux_jobs_block_independently_of_mac'),
    Mutation('extended checks start a Mac runner', '.github/workflows/ci-extended.yml',
             '        os: [ubuntu-latest]\n        plugin:', '        os: [ubuntu-latest, macos-latest]\n        plugin:',
             'test_ci_plan.WorkflowContractTests.test_extended_matrices_are_linux_only'),
    Mutation('Mac checks run on push again', '.github/workflows/macos-post-merge.yml',
             '  workflow_dispatch:', '  push:\n  workflow_dispatch:',
             'test_ci_plan.WorkflowContractTests.test_mac_runners_require_manual_dispatch'),
    Mutation('Mac checks block pull requests again', '.github/workflows/macos-post-merge.yml',
             '  workflow_dispatch:', '  pull_request:\n  workflow_dispatch:',
             'test_ci_plan.WorkflowContractTests.test_mac_runners_require_manual_dispatch'),
    Mutation('Mac gateway runs on a schedule', '.github/workflows/cursor-macos.yml',
             '  workflow_dispatch:', "  schedule:\n    - cron: '0 1 * * *'\n  workflow_dispatch:",
             'test_ci_plan.WorkflowContractTests.test_mac_runners_require_manual_dispatch'),
    Mutation('Mac upgrade loses its rehearsal', '.github/workflows/macos-post-merge.yml',
             'scripts/upgrade-pool.sh --sandbox', 'scripts/upgrade-pool.sh --help',
             'test_ci_plan.WorkflowContractTests.test_manual_mac_retains_package_and_auxiliary_commands'),
    Mutation('unrelated Pool server edits run Cursor', PLANNER,
             "if path == CURSOR_TEST:\n            return True",
             "if path == CURSOR_TEST or path == POOL + 'src/server.ts':\n            return True",
             'test_ci_plan.PlanTests.test_quota_pr_does_not_run_the_python_gateway_or_session_tree'),
    Mutation('Cursor launcher edits lose the gateway suite', PLANNER,
             'and path not in CURSOR_UNRELATED_PYTHON):',
             'and path not in CURSOR_UNRELATED_PYTHON and path != CURSOR_WRAPPER):',
             'test_ci_plan.PlanTests.test_cursor_suite_is_independent_of_upgrade_rehearsal'),
    Mutation('unknown shared inputs lose the gateway suite', PLANNER,
             "if len(parts) > 2 and parts[0] == 'plugins' and parts[1] in KNOWN_PLUGINS:\n            continue\n        return True",
             "if len(parts) > 2 and parts[0] == 'plugins' and parts[1] in KNOWN_PLUGINS:\n            continue\n        return False",
             'test_ci_plan.PlanTests.test_unknown_shared_and_workflow_changes_fail_closed'),
    Mutation('cosmetic changes rehearse upgrade again', PLANNER,
             "if path != CURSOR_WRAPPER and (not path.endswith(('.css', '.tsx')) or path == POOL + 'pool-update-panel.tsx'):",
             'if path != CURSOR_WRAPPER:',
             'test_ci_plan.PlanTests.test_cosmetic_pool_change_keeps_package_check_without_upgrade_rehearsal'),
    Mutation('Pool release drops the upgrade rehearsal', PLANNER,
             '                    upgrade = True', '                    upgrade = False',
             'test_ci_plan.PlanTests.test_upgrade_rehearsal_keeps_installer_backend_and_release_inputs'),
    Mutation('portable Pool hub changes require a Mac', PLANNER,
             "'usage-error', 'hub'}", "'usage-error'}",
             'test_ci_plan.PlanTests.test_portable_pool_server_change_runs_linux_rehearsal_and_keeps_mac_context'),
    Mutation('unselected checks allocate a Mac anyway', WORKFLOW,
             "runs-on: ${{ matrix.run && matrix.os || 'ubuntu-latest' }}",
             'runs-on: ${{ matrix.os }}',
             'test_ci_plan.RequiredContextTests.test_workflow_names_and_step_gates'),
    Mutation('Session Tree edits lose their package checks', PLANNER,
             "elif path.startswith('plugins/oxi-thread-list/'):\n            session_tree = True",
             "elif path.startswith('plugins/oxi-thread-list/'):\n            session_tree = False",
             'test_ci_plan.PlanTests.test_session_tree_depends_on_its_plugin_or_unknown_shared_inputs'),
    Mutation('selected jobs may skip the release gate', GATE,
             "allowed = ('success',) if value == 'true' else ('success', 'skipped')",
             "allowed = ('success', 'skipped')",
             'test_ci_plan.ReleaseGateTests.test_selected_skips_fail_and_unselected_skips_pass'),
    Mutation('release gate ignores the Linux gateway', GATE,
             "('cursor-gateway', 'cursor'),", '',
             'test_ci_plan.ReleaseGateTests.test_selected_skips_fail_and_unselected_skips_pass'),
    Mutation('critical gateway waits for Mac again', WORKFLOW,
             '        os: [ubuntu-latest]\n', '        os: [ubuntu-latest, macos-latest]\n',
             'test_ci_plan.WorkflowContractTests.test_cursor_gate_and_extended_keep_linux'),
    Mutation('manual gateway hides failures', '.github/workflows/cursor-macos.yml',
             '    runs-on: macos-latest', '    runs-on: macos-latest\n    continue-on-error: true',
             'test_ci_plan.WorkflowContractTests.test_cursor_mac_runs_on_manual_dispatch'),
    Mutation('Projects loses its separate UI tests', WORKFLOW,
             '        run: npx vitest run\n', '        run: echo removed\n',
             'test_ci_plan.WorkflowContractTests.test_projects_suite_and_repository_checks_run_once_per_scope'),
    Mutation('Projects loses its Node tests', WORKFLOW,
             '        run: npm test\n      - name: Project UI and integration tests',
             '        run: echo removed\n      - name: Project UI and integration tests',
             'test_ci_plan.WorkflowContractTests.test_projects_suite_and_repository_checks_run_once_per_scope'),
    Mutation('Cursor dispatch loses the pool endpoint', WRAPPER,
             'return [executable, *passthrough, "--agent-endpoint", endpoint]',
             'return [executable, *passthrough]',
             'test_cursor_route.CursorRouteTest.test_explicit_endpoint_cannot_bypass_pool'),
    Mutation('pooled Cursor uses the persistent credential store', WRAPPER,
             'result["AGENT_CLI_CREDENTIAL_STORE"] = "memory"',
             'result["AGENT_CLI_CREDENTIAL_STORE"] = "system"',
             'test_cursor_route.CursorRouteTest.test_custom_config_still_keeps_pooled_auth_in_memory'),
)


def run_test(test, source_path=None, source=None):
    module_name, test_name = test.split('.', 1)
    read_text = Path.read_text

    def read_source(path, *args, **kwargs):
        return source if path.resolve() == source_path else read_text(path, *args, **kwargs)

    with patch.dict(sys.modules), patch.object(Path, 'read_text', read_source):
        sys.modules.pop(module_name, None)
        modified = None
        if source_path is not None and source_path.suffix == '.py':
            modified = ModuleType(source_path.stem)
            modified.__file__ = str(source_path)
            exec(compile(source, str(source_path), 'exec'), modified.__dict__)
            sys.modules[modified.__name__] = modified
        tests = import_module(module_name)
        if source_path == ROOT / WRAPPER:
            tests.route = modified
        suite = unittest.defaultTestLoader.loadTestsFromName(test_name, tests)
        output = io.StringIO()
        result = unittest.TextTestRunner(stream=output).run(suite)
        return result, output.getvalue()


def main():
    failed = []
    for mutation in MUTATIONS:
        source_path = ROOT / mutation.path
        source = source_path.read_text()
        if source.count(mutation.original) != 1:
            failed.append(f'{mutation.name}: mutation anchor must occur once')
            continue
        clean, report = run_test(mutation.test)
        if not clean.wasSuccessful() or clean.testsRun != 1 or clean.skipped:
            failed.append(f'{mutation.name}: baseline failed or was skipped\n{report}')
            continue
        mutated, report = run_test(mutation.test, source_path,
                                   source.replace(mutation.original, mutation.replacement, 1))
        if mutated.testsRun != 1 or mutated.errors or not mutated.failures:
            failed.append(f'{mutation.name}: expected an assertion failure\n{report}')
            continue
        print(f'DETECTED {mutation.name}')
    for failure in failed:
        print(f'FAIL {failure}', file=sys.stderr)
    print(f'{len(MUTATIONS) - len(failed)}/{len(MUTATIONS)} mutations detected')
    return bool(failed)


if __name__ == '__main__':
    sys.exit(main())
