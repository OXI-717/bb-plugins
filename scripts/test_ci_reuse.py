import unittest
from unittest.mock import patch
import ci_plan
import ci_reuse
from ci_plan import POOL, SMOKE_PLUGINS, event_plan


def run(sha, event='pull_request', branch='feature', conclusion='success'):
    return {'head_sha': sha, 'event': event, 'head_branch': branch, 'conclusion': conclusion}


class FakeGitHub:
    """Two squash merges, c1 and c2, from the tested heads h1 and h2."""

    def __init__(self):
        self.pulls = {c: [{'merge_commit_sha': c, 'merged_at': 'now', 'base': {'ref': 'main'},
                           'head': {'sha': h}}] for c, h in [('c1', 'h1'), ('c2', 'h2')]}
        self.trees = {'h1': 't1', 'h2': 't2'}
        self.runs = [run('h1'), run('h2')]

    def __call__(self, path):
        if path.endswith('/pulls'):
            return self.pulls[path.split('/')[1]]
        if path.startswith('git/commits/'):
            return {'tree': {'sha': self.trees[path.split('/')[2]]}}
        # Ignore the filters to prove that the caller checks the answer.
        return {'workflow_runs': self.runs}


def fake_git(command, *args):
    if command == 'log':
        return 'c2 t2\nc1 t1'
    return 'base'


class ReuseTests(unittest.TestCase):
    def reuses(self, github, base='base'):
        with patch.object(ci_reuse, 'git', fake_git):
            return ci_reuse.range_tested(base, 'c2', github)

    def test_every_commit_needs_its_own_run(self):
        github = FakeGitHub()
        self.assertTrue(self.reuses(github))
        github.runs = [run('h2')]
        self.assertFalse(self.reuses(github))
        github.runs = [run('h1', conclusion='failure'), run('h2')]
        self.assertFalse(self.reuses(github))

    def test_run_must_cover_the_same_content(self):
        github = FakeGitHub()
        github.trees['h2'] = 'other'
        self.assertFalse(self.reuses(github))
        # A successful run of main for the commit itself also covers it.
        github.runs.append(run('c2', 'push', 'main'))
        self.assertTrue(self.reuses(github))
        github.runs[-1] = run('c2', 'push', 'account-pool-balanced/v0.0.1')
        self.assertFalse(self.reuses(github))

    def test_pull_request_must_be_the_one_merged_to_main(self):
        for field, value in [('merge_commit_sha', 'c9'), ('merged_at', None), ('base', {'ref': 'other'})]:
            with self.subTest(field=field):
                github = FakeGitHub()
                github.pulls['c2'][0][field] = value
                self.assertFalse(self.reuses(github))

    def test_missing_answers_run_the_checks(self):
        def offline(path):
            raise OSError('offline')
        self.assertFalse(self.reuses(offline))
        self.assertFalse(self.reuses(lambda path: {}))
        for base in (None, '', '0' * 40):
            self.assertFalse(self.reuses(FakeGitHub(), base))


class PlanTests(unittest.TestCase):
    def test_proven_push_keeps_only_the_permanent_checks(self):
        with patch.object(ci_plan, 'linear_diff', return_value=[POOL + 'app.tsx']), \
             patch.object(ci_plan, 'coherent_version_paths', return_value=set()), \
             patch.object(ci_plan, 'tag_baseline', return_value='refs/tags/account-pool-balanced/v0.0.1'):
            for ref in ('refs/heads/main', 'refs/tags/account-pool-balanced/v0.0.2'):
                with self.subTest(ref=ref), patch.object(ci_plan, 'range_tested', return_value=True):
                    result = event_plan('push', ref, 'HEAD', '', 'base')
                    self.assertFalse(result['pool'] or result['pool_tests'] or result['upgrade'])
                    self.assertEqual(result['ui_smoke'], [])
                    self.assertTrue(result['check'])
                with self.subTest(ref=ref, proven=False), patch.object(ci_plan, 'range_tested', return_value=False):
                    result = event_plan('push', ref, 'HEAD', '', 'base')
                    self.assertTrue(result['pool'] and result['pool_tests'] and result['ui_smoke'])

    def test_pull_requests_and_manual_runs_never_reuse(self):
        with patch.object(ci_plan, 'git', return_value='base'), \
             patch.object(ci_plan, 'changed_paths', return_value=[POOL + 'src/hub.ts']), \
             patch.object(ci_plan, 'range_tested', side_effect=AssertionError):
            self.assertTrue(event_plan('pull_request', '', 'HEAD', 'base', '')['pool_tests'])
            manual = event_plan('workflow_dispatch', 'refs/heads/main', 'HEAD', '', '')
            self.assertTrue(manual['pool_tests'])
            self.assertEqual(manual['ui_smoke'], SMOKE_PLUGINS)

    def test_only_a_version_change_skips_the_pooler_tests(self):
        bump = {POOL + 'package.json', POOL + 'package-lock.json', 'marketplace.json'}
        for extra, tests in [([], False), ([POOL + 'CHANGELOG.md'], False), ([POOL + 'src/hub.ts'], True)]:
            with self.subTest(extra=extra), patch.object(ci_plan, 'git', return_value='base'), \
                 patch.object(ci_plan, 'changed_paths', return_value=[*bump, *extra]), \
                 patch.object(ci_plan, 'coherent_version_paths', return_value=bump):
                result = event_plan('pull_request', '', 'HEAD', 'base', '')
                self.assertTrue(result['pool'])
                self.assertEqual(result['pool_tests'], tests)


if __name__ == '__main__':
    unittest.main()
