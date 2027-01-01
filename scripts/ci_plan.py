"""Conservative CI selection from the Git ranges provided by Actions."""
import json
import os
from pathlib import Path
import re
import subprocess
from ci_reuse import range_tested
from ci_versions import coherent_version_paths, git, metadata_paths, scoped_release, version_only

PLUGINS = ['account-pool-balanced', 'automation-catalog', 'vpn-guard', 'oxi-projects',
           'model-connections', 'federation-pilot', 'pool-maintenance', 'oxi-browser',
           'account-pool-route']
REQUIRED_CHECK_PLUGINS = {'account-pool-balanced', 'automation-catalog'}
# The hub uses portable Node HTTP APIs. Its server suite uses injected host
# services or localhost. Host entrypoints and their own suites stay on Mac.
PORTABLE = {'balancer', 'account-policy', 'project-policy', 'purpose-affinity',
            'provider-budget', 'codex-budget', 'zai-budget', 'usage-error', 'hub'}
# OP's native task integration fixture loads these Pooler modules directly.
OP_POOL_MODULES = {'native-sessions', 'native-probe-wire', 'native-management-wire', 'native-accounts', 'native-quota-wire',
                   'native-unlock-rpc', 'contracts', 'project-policy', 'network-errors',
                   'native-admission', 'native-settings', 'balancer', 'account-policy', 'weekly-budget', 'progressive-cap',
                   'native-guard', 'guard-network', 'linked-signal', 'native-model-groups', 'native-pause', 'native-pause-outcomes', 'native-queue-trace'}


POOL = 'plugins/account-pool-balanced/'
CURSOR_WRAPPER = POOL + 'scripts/cursor-route.py'
CURSOR_TEST = 'scripts/test_cursor_route.py'
# The Python harness runs the launcher against a fake HTTP server.
# BB and standalone Cursor HTTP contracts are exercised by the Pool package.
CURSOR_UNRELATED_PYTHON = {
    POOL + 'scripts/claude-host-doctor.py',
    POOL + 'scripts/test_claude_host_doctor.py',
}
TAG_VERSION = re.compile(r'([a-z0-9-]+)/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)')
KNOWN_PLUGINS = set(PLUGINS) | {'oxi-op', 'auto-archive', 'oxi-thread-list', 'oxi-provider-icons'}
SMOKE_PLUGINS = sorted(p.parent.parent.name for p in
                       (Path(__file__).resolve().parents[1] / 'plugins').glob('*/preview/smoke.json'))
UI_SMOKE_WORKFLOWS = {'.github/workflows/ci-extended.yml'}
GUARD_UI = {'copy.ts', 'change-copy.ts', 'protection-changes.ts', 'event-copy.ts', 'status-requests.ts', 'thread-title-reader.ts',
            'ui-fixture.ts', 'contract.ts', 'automation-contract.ts', 'event-journal.ts',
            'remote-evidence.ts', 'passive-state.ts', 'vpn-evidence.ts', 'ui-language.ts'}
POOL_UI = {'reset-credit-status.ts', 'native-account-view.ts', 'narrow-header.ts', 'ui-language.ts', 'copy.ts', 'use-copy.ts', 'server-text.ts',
           'src/account-policy.ts', 'src/balancer.ts',
           'src/codex-budget.ts', 'src/contracts.ts', 'src/model-rules.ts', 'src/model-access-wire.ts',
           'src/project-policy.ts', 'src/quota.ts', 'src/weekly-budget.ts',
           'src/rpc.ts', 'src/realtime.ts', 'src/native-quota-wire.ts', 'src/native-model-groups.ts',
           'src/native-management-wire.ts', 'src/native-chats-wire.ts', 'src/native-probe-wire.ts',
           'src/codex-reset-wire.ts', 'src/subscription-wire.ts',
           'src/progressive-cap.ts',
           'src/google-ultra-wire.ts', 'src/host-login-wire.ts', 'src/agy-account-wire.ts',
           'use-host-login.ts', 'src/agy-accounts.ts', 'src/agy-machines-fixture.ts'}
CATALOG_UI = {'copy.ts', 'use-copy.ts', 'ui-language.ts', 'src/catalog-types.ts', 'src/audit-types.ts'}


def smoke_plugins(paths, version_paths=()):
    version_set = set(version_paths)
    if any(p.startswith('scripts/ui-smoke/') or p in UI_SMOKE_WORKFLOWS for p in paths):
        return SMOKE_PLUGINS
    selected = set()
    for path in paths:
        root, _, rest = path.partition('/')
        plugin, _, file = rest.partition('/')
        if root != 'plugins' or plugin not in SMOKE_PLUGINS:
            continue
        is_test = file.endswith(('.test.ts', '.test.tsx'))
        pool_ui = file in POOL_UI or (file.startswith('ui/') and file.endswith('.ts') and not is_test)
        catalog_ui = file in CATALOG_UI or (file.startswith(('components/', 'lib/')) and file.endswith('.ts') and not is_test)
        dep_change = file in ('package.json', 'package-lock.json') and path not in version_set
        build_config = (file in ('tsconfig.json', 'components.json')
                        or bool(re.fullmatch(r'(?:tsconfig|tailwind\.config|postcss\.config)\.[^/]+', file)))
        if (file.startswith(('preview/', 'app/', 'playwright')) or file.endswith('.css')
                or (file.endswith('.tsx') and not is_test)
                or dep_change or build_config
                or (plugin == 'account-pool-balanced' and pool_ui)
                or (plugin == 'automation-catalog' and catalog_ui)
                or (plugin == 'vpn-guard' and file in GUARD_UI)):
            selected.add(plugin)
    return sorted(selected)


def cursor_required(paths, version_paths=()):
    if metadata_paths(paths) - set(version_paths):
        return True
    for path in paths:
        if path in version_paths or path.startswith('scripts/ui-smoke/'):
            continue
        if path == CURSOR_TEST:
            return True
        if (path.startswith(POOL + 'scripts/') and path.endswith('.py')
                and path not in CURSOR_UNRELATED_PYTHON):
            return True
        if path.endswith('.md') and not path.startswith('.github/'):
            continue
        parts = path.split('/')
        if len(parts) > 2 and parts[0] == 'plugins' and parts[1] in KNOWN_PLUGINS:
            continue
        return True
    return False


def mac_required(path):
    # The settings suite covers a macOS timing regression in Codex device login.
    if path == POOL + 'app.test.tsx':
        return True
    if path == POOL + 'src/server.test.ts':
        return False
    name = Path(path).name
    if any(word in name for word in ('browser', 'host', 'launcher', 'native', 'device')):
        return True
    if path.startswith('plugins/account-pool-balanced/docs/'):
        return False
    if path.endswith(('.md', '.css', '.tsx')):
        return False
    if path.startswith('plugins/account-pool-balanced/src/'):
        return name.removesuffix('.ts').removesuffix('.test') not in PORTABLE
    return True


def plan(paths, full=False, version_paths=()):
    cursor = full or cursor_required(paths, version_paths)
    selected = set()
    mac = set()
    op = archive = session_tree = provider_icons = False
    for path in paths:
        if path == CURSOR_TEST or path.startswith('scripts/ui-smoke/'):
            continue
        # A proven range-only catalog edit is covered by its package files.
        # Route each package normally, including plugins outside the matrix.
        if path == 'marketplace.json' and path in version_paths:
            continue
        parts = path.split('/')
        if path.endswith('.md') and not path.startswith('.github/'):
            continue
        if len(parts) > 2 and parts[0] == 'plugins' and parts[1] in PLUGINS:
            plugin = parts[1]
            selected.add(plugin)
            if plugin != 'account-pool-balanced' or mac_required(path):
                mac.add(plugin)
            if plugin == 'account-pool-balanced':
                op |= path in {POOL + 'src/' + name + '.ts' for name in OP_POOL_MODULES}
        elif path.startswith('plugins/oxi-op/'):
            op = True
        elif path.startswith('plugins/auto-archive/'):
            archive = True
        elif path.startswith('plugins/oxi-thread-list/'):
            session_tree = True
        elif path.startswith('plugins/oxi-provider-icons/'):
            provider_icons = True
        else:
            # Includes workflow/planner/shared/lockfile changes and deleted paths.
            full = True
    if full:
        selected, mac = set(PLUGINS), set(PLUGINS)
        op = archive = session_tree = provider_icons = True
    pool = 'account-pool-balanced' in selected
    # Pool has its own Linux jobs, which include its protected context.
    # Only Linux runs in CI. Keep the two legacy Mac context names as
    # inactive rows until branch protection no longer requires them.
    matrix = [{'os': 'ubuntu-latest', 'plugin': plugin, 'run': plugin in selected}
              for plugin in PLUGINS if plugin != 'account-pool-balanced'
              and (plugin in selected or plugin in REQUIRED_CHECK_PLUGINS)]
    matrix.extend({'os': 'macos-latest', 'plugin': plugin, 'run': False}
                  for plugin in PLUGINS if plugin in REQUIRED_CHECK_PLUGINS)
    mac_matrix = [{'os': 'macos-latest', 'plugin': plugin} for plugin in PLUGINS if plugin in mac]
    return {'matrix': {'include': matrix}, 'check': bool(matrix), 'pool': pool, 'pool_tests': pool,
            'mac_matrix': {'include': mac_matrix}, 'mac_check': bool(mac_matrix),
            'op': op, 'op_mac': op,
            'archive': archive, 'cursor': cursor, 'session_tree': session_tree,
            'provider_icons': provider_icons, 'ui_smoke': smoke_plugins(paths, version_paths),
            'ui_engines': ['chromium', 'webkit']}


def changed_paths(base, head):
    out = subprocess.run(['git', 'diff', '--no-renames', '--name-only', '-z',
                          base, head, '--'], check=True, capture_output=True, timeout=30)
    return [os.fsdecode(path) for path in out.stdout.split(b'\0') if path]


def linear_diff(base, head):
    if not base:
        return None
    try:
        if git('merge-base', base, head) == git('rev-parse', '--verify', base + '^{commit}'):
            return changed_paths(base, head)
    except subprocess.SubprocessError:
        # A missing object or an unreadable range must retain the full plan.
        pass
    return None


def tag_baseline(ref, head):
    tag = ref.removeprefix('refs/tags/')
    match = TAG_VERSION.fullmatch(tag)
    if not match:
        return None
    plugin = match[1]
    if plugin not in KNOWN_PLUGINS:
        return None
    version = tuple(map(int, match.groups()[1:]))
    try:
        target = git('rev-parse', '--verify', ref + '^{commit}')
        if target != git('rev-parse', '--verify', head + '^{commit}'):
            return None
        tags = git('tag', '--merged', target, '--list', plugin + '/v*').splitlines()
        previous = []
        for candidate in tags:
            match = TAG_VERSION.fullmatch(candidate)
            if match:
                previous.append((tuple(map(int, match.groups()[1:])), candidate))
        lower = [item for item in previous if item[0] < version]
        if lower:
            return 'refs/tags/' + max(lower)[1]
    except subprocess.SubprocessError:
        pass
    return None


def full_plan_with_ui():
    result = plan([], full=True)
    result['ui_smoke'] = SMOKE_PLUGINS
    return result


def event_plan(event, ref, head, pr_base, push_before, dispatch_full=True):
    if event == 'push':
        # A merge keeps the content that its pull request has tested. A tag
        # needs that proof for every commit since the previous release.
        base = push_before if ref == 'refs/heads/main' else tag_baseline(ref, head)
        if range_tested(base, head):
            return plan([])
    result = range_plan(event, ref, head, pr_base, push_before, dispatch_full)
    if event == 'push' and ref == 'refs/heads/main':
        result['ui_smoke'] = SMOKE_PLUGINS
    return result


def range_plan(event, ref, head, pr_base, push_before, dispatch_full):
    if event == 'workflow_dispatch' and not dispatch_full:
        # Manual partial run: the selected commit vs its first parent.
        base = head + '^1'
        paths = linear_diff(base, head)
        if paths is None:
            return full_plan_with_ui()
    elif event == 'push' and ref == 'refs/heads/main':
        base = push_before
        paths = linear_diff(base, head)
        if paths is None:
            return full_plan_with_ui()
    elif event == 'pull_request':
        if not pr_base:
            raise SystemExit('Missing pull request base')
        base = git('merge-base', pr_base, head)
        paths = changed_paths(base, head)
    elif event == 'push' and ref.startswith('refs/tags/'):
        base = tag_baseline(ref, head)
        paths = linear_diff(base, head)
        if paths is None:
            return full_plan_with_ui()
    else:
        return full_plan_with_ui()

    versions = coherent_version_paths(paths, base, head, KNOWN_PLUGINS)
    full = bool(metadata_paths(paths)) and not scoped_release(paths, versions)
    result = plan(paths, full=full, version_paths=versions)
    # Cursor only depends on the gateway inputs and unverified metadata.
    result['cursor'] = cursor_required(paths, versions)
    # The same code has passed on main. Its types and build are still checked.
    result['pool_tests'] = result['pool'] and not version_only(paths, versions)
    if event == 'pull_request':
        # Main and the tag reuse this result, so a release needs WebKit here.
        # Its UI may have reached main earlier with Chromium only.
        released = {path.split('/')[1] for path in metadata_paths(paths) if path.startswith('plugins/')}
        result['ui_smoke'] = sorted(set(result['ui_smoke']) | released & set(SMOKE_PLUGINS))
        if not released:
            result['ui_engines'] = ['chromium']
    return result


if __name__ == '__main__':
    result = event_plan(os.environ.get('EVENT_NAME', ''), os.environ.get('GIT_REF', ''),
                        os.environ.get('DIFF_HEAD', 'HEAD'), os.environ.get('DIFF_BASE', ''),
                        os.environ.get('PUSH_BEFORE', ''),
                        dispatch_full=os.environ.get('DISPATCH_FULL') != 'false')
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        for key, value in result.items():
            output.write(f'{key}={json.dumps(value, separators=(",", ":"))}\n')
