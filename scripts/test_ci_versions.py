import copy
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from ci_plan import PLUGINS


class ReleaseVectorTests(unittest.TestCase):
    def test_release_scope_excludes_unrelated_changes(self):
        from ci_versions import scoped_release
        packages = ('vpn-guard', 'oxi-thread-list')
        versions = {'marketplace.json'} | {
            f'plugins/{name}/{file}' for name in packages
            for file in ('package.json', 'package-lock.json')}
        paths = versions | {'plugins/vpn-guard/CHANGELOG.md'}
        self.assertTrue(scoped_release(paths, versions))
        self.assertFalse(scoped_release(paths, set()))
        for extra in ('plugins/vpn-guard/server.ts', 'plugins/oxi-op/CHANGELOG.md', 'shared/code.ts'):
            self.assertFalse(scoped_release(paths | {extra}, versions))

    def test_actual_release_vector_and_fail_closed_variants(self):
        source = Path(__file__).resolve().parent.parent
        relative = ['plugins/account-pool-balanced/package.json',
                    'plugins/account-pool-balanced/package-lock.json', 'marketplace.json']
        vpn_files = ['plugins/vpn-guard/package.json', 'plugins/vpn-guard/package-lock.json']
        tree_files = ['plugins/oxi-thread-list/package.json', 'plugins/oxi-thread-list/package-lock.json']
        originals = {p: json.loads((source / p).read_text()) for p in relative + vpn_files + tree_files}
        # Fixture release vector is 0.4.87 -> 0.4.88 regardless of the checked-out version.
        package, lock, market = (originals[p] for p in relative)
        package['version'] = lock['version'] = lock['packages']['']['version'] = '0.4.87'
        next(p for p in market['plugins'] if p['id'] == 'account-pool-balanced')['source']['git']['range'] = '^0.4.87'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def git(*args):
                p = subprocess.run(['git', *args], cwd=root, capture_output=True, text=True, timeout=20)
                if p.returncode:
                    raise RuntimeError(p.stderr)
                return p.stdout.strip()
            git('init', '-q')
            (root / '.gitignore').write_text('.gh-account\noutput\n')
            if (source / '.gh-account').exists():
                (root / '.gh-account').write_bytes((source / '.gh-account').read_bytes())
            def write(docs):
                for rel, data in docs.items():
                    p = root / rel
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text(json.dumps(data))
            def commit():
                git('add', '-A')
                git('-c', 'user.name=Synthetic', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
                return git('rev-parse', 'HEAD')
            write(originals)
            ui = root / 'plugins/account-pool-balanced/app.tsx'
            ui.write_text('// initial fixture\n')
            base = commit()
            git('tag', 'account-pool-balanced/v0.4.87')
            git('tag', 'vpn-guard/v0.0.98')
            git('tag', 'oxi-thread-list/v0.0.76')
            for case in ['multi', 'multi-lock', 'version', 'dependency', 'lock', 'inventory', 'unknown', 'deleted', 'malformed', 'duplicate', 'wrong-path', 'other-plugin', 'schema-type', 'field-type', 'other-metadata-only', 'accumulated-release']:
                with self.subTest(case=case):
                    docs = copy.deepcopy(originals)
                    package, lock, market = (docs[p] for p in relative)
                    package['version'] = lock['version'] = lock['packages']['']['version'] = '0.4.88'
                    next(p for p in market['plugins'] if p['id'] == 'account-pool-balanced')['source']['git']['range'] = '^0.4.88'
                    if case == 'schema-type':
                        market['schemaVersion'] = True
                    if case == 'field-type':
                        package['private'] = 1
                    if case == 'dependency':
                        package['dependencies']['new-synthetic-dependency'] = '1.0.0'
                    if case == 'lock':
                        lock['packages']['node_modules/synthetic'] = {'version': '1.0.0'}
                    if case == 'inventory':
                        market['plugins'].pop()
                    if case == 'unknown':
                        package['newField'] = True
                    if case.startswith('multi'):
                        docs[tree_files[0]]['version'] = '0.0.77'
                        docs[tree_files[1]]['version'] = '0.0.77'
                        docs[tree_files[1]]['packages']['']['version'] = '0.0.77'
                        next(p for p in market['plugins'] if p['id'] == 'oxi-thread-list')['source']['git']['range'] = '^0.0.77'
                        if case == 'multi-lock':
                            docs[tree_files[1]]['packages']['']['version'] = '0.0.76'
                        for plugin in ('account-pool-balanced', 'vpn-guard', 'oxi-thread-list'):
                            (root / 'plugins' / plugin / 'CHANGELOG.md').write_text('Release notes')
                    if case in ('other-metadata-only', 'accumulated-release', 'multi', 'multi-lock'):
                        if case == 'other-metadata-only':
                            docs = copy.deepcopy(originals)
                        docs[vpn_files[0]]['version'] = '0.0.99'
                        docs[vpn_files[1]]['version'] = '0.0.99'
                        docs[vpn_files[1]]['packages']['']['version'] = '0.0.99'
                        next(p for p in docs['marketplace.json']['plugins'] if p['id'] == 'vpn-guard')['source']['git']['range'] = '^0.0.99'
                    write(docs)
                    ui.write_text('// initial fixture\n' if case in ('other-metadata-only', 'multi', 'multi-lock') else '// changed ' + case + '\n')
                    package_file = root / relative[0]
                    if case == 'deleted':
                        package_file.unlink()
                    if case == 'malformed':
                        package_file.write_text('{broken')
                    if case == 'duplicate':
                        package_file.write_text('{"version":"0.4.88","version":"0.4.88"}')
                    if case == 'wrong-path':
                        wrong = root / '.claude-plugin/marketplace.json'
                        wrong.parent.mkdir(exist_ok=True)
                        wrong.write_text('{}')
                    if case == 'other-plugin':
                        other = root / 'plugins/vpn-guard/app.tsx'
                        other.parent.mkdir(parents=True, exist_ok=True)
                        other.write_text('// fixture')
                    head = commit()
                    output = root / 'output'
                    tag = {'multi': 'oxi-thread-list/v0.0.77', 'version': 'account-pool-balanced/v0.4.88',
                           'accumulated-release': 'vpn-guard/v0.0.99'}.get(case)
                    for event in (['pull_request', 'main', 'push'] if tag else ['pull_request']):
                        if event == 'push':
                            git('tag', tag)
                        output.write_text('')
                        subprocess.run(['python3', str(source / 'scripts/ci_plan.py')], cwd=root,
                                       env={**os.environ, 'EVENT_NAME': 'push' if event == 'main' else event,
                                            'PUSH_BEFORE': base, 'DIFF_BASE': base,
                                            'DIFF_HEAD': head, 'GITHUB_OUTPUT': str(output),
                                            'GIT_REF': 'refs/heads/main' if event == 'main' else 'refs/tags/' + (tag or '')},
                                       check=True, capture_output=True, timeout=30)
                        plan = {k: json.loads(v) for k, v in (line.split('=', 1) for line in output.read_text().splitlines())}
                        expected = {'version': ['account-pool-balanced'], 'other-metadata-only': ['vpn-guard'],
                                    'multi': ['account-pool-balanced', 'vpn-guard']}.get(case, PLUGINS)
                        rows = [row for row in plan['matrix']['include'] if row['run']]
                        self.assertEqual(plan['pool'], 'account-pool-balanced' in expected)
                        self.assertEqual([row['plugin'] for row in rows],
                                         [plugin for plugin in expected if plugin != 'account-pool-balanced'])
                        # Of these cases only 'multi' leaves the code as it was.
                        self.assertEqual(plan['pool_tests'], plan['pool'] and case != 'multi')
                        self.assertTrue(all(row['os'] == 'ubuntu-latest' for row in rows))
                        self.assertEqual([row['plugin'] for row in plan['mac_matrix']['include']], expected)
                        self.assertEqual(plan['upgrade_mac'], case != 'other-metadata-only')
                        self.assertEqual(plan['upgrade'], case != 'other-metadata-only')
                        self.assertEqual(plan['cursor'], case not in
                                         {'version', 'other-plugin', 'other-metadata-only', 'accumulated-release', 'multi'})
                        if expected != PLUGINS:
                            self.assertEqual(plan['session_tree'], case == 'multi')
                            for flag in ('op', 'op_mac', 'archive', 'provider_icons'):
                                self.assertFalse(plan[flag])
                    if case == 'version':
                        # The PR base may advance independently. Compare JSON at the
                        # actual merge-base, never at the current base branch tip.
                        git('checkout', '--detach', base)
                        diverged = copy.deepcopy(originals)
                        diverged[relative[0]]['baseBranchOnlyField'] = True
                        write(diverged)
                        side = commit()
                        output.write_text('')
                        subprocess.run(['python3', str(source / 'scripts/ci_plan.py')], cwd=root,
                                       env={**os.environ, 'EVENT_NAME': 'pull_request',
                                            'DIFF_BASE': side, 'DIFF_HEAD': head,
                                            'GITHUB_OUTPUT': str(output)},
                                       check=True, capture_output=True, timeout=30)
                        result = dict(line.split('=', 1) for line in output.read_text().splitlines())
                        self.assertEqual((result['pool'], result['pool_tests']), ('true', 'true'))
                    # Branch from the original base; each case is a fresh release diff.
                    git('checkout', '--detach', base)
