"""Find out whether a commit range already passed CI with the same content."""
import json
import os
import re
import subprocess
import sys
import urllib.request
from ci_versions import git

MAX_COMMITS = 40


def github(path):
    url = '{}/repos/{}/{}'.format(os.environ['GITHUB_API_URL'], os.environ['GITHUB_REPOSITORY'], path)
    request = urllib.request.Request(url, headers={
        'Accept': 'application/vnd.github+json', 'Authorization': 'Bearer ' + os.environ['GH_TOKEN']})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def passed(api, sha, event):
    runs = api(f'actions/workflows/ci.yml/runs?head_sha={sha}&event={event}&status=success')['workflow_runs']
    # Tag runs are pushes too. Only a run of main covers the push range.
    return any(run['head_sha'] == sha and run['event'] == event and run['conclusion'] == 'success'
               and (event == 'pull_request' or run['head_branch'] == 'main') for run in runs)


def commit_tested(api, commit, tree):
    for pull in api(f'commits/{commit}/pulls'):
        if pull['merge_commit_sha'] != commit or not pull['merged_at'] or pull['base']['ref'] != 'main':
            continue
        head = pull['head']['sha']
        # The merge must not have changed a single file since the tested head.
        if api(f'git/commits/{head}')['tree']['sha'] == tree and passed(api, head, 'pull_request'):
            return True
    return passed(api, commit, 'push')


def range_tested(base, head, api=github):
    """True only when every commit after base has a successful CI run."""
    if not base or re.fullmatch('0+', base):
        return False
    try:
        if git('merge-base', base, head) != git('rev-parse', '--verify', base + '^{commit}'):
            return False
        rows = git('log', '--first-parent', '--format=%H %T', f'{base}..{head}').splitlines()
        if not 0 < len(rows) <= MAX_COMMITS:
            return False
        for row in rows:
            commit, tree = row.split()
            if not commit_tested(api, commit, tree):
                print(f'No successful CI run for {commit}, running the selected checks', file=sys.stderr)
                return False
        return True
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
        # No answer means no proof. Do not print it, it may quote the request.
        print(f'Previous CI runs are unavailable ({type(error).__name__})', file=sys.stderr)
        return False
