#!/usr/bin/env python3
"""Check the unified candidate against both public branch tips, without installation.

Use --tree HEAD to check committed files instead of the working copy.
An optional private --inventory JSON list of {id, version} adds installed floors;
it is read in place and never emitted or copied into the repository.
"""
import argparse
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]


def read(path, tree=None):
    if tree:
        result = subprocess.run(['git', 'show', f'{tree}:{path}'], cwd=ROOT,
                                capture_output=True, text=True, timeout=15)
        return result.stdout if result.returncode == 0 else ''
    p = ROOT / path
    return p.read_text() if p.exists() else ''


def version(value):
    return tuple(map(int, value.lstrip('^~v').split('.')))


def has_selection_check(source):
    # These are adjacent RPC arguments. Later releases added optional arguments.
    return re.search(r',\s*selection\s*,\s*checkNativeStopped\s*[,)]', source) is not None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tree')
    parser.add_argument('--main-ref')
    parser.add_argument('--release-ref')
    parser.add_argument('--inventory')
    args = parser.parse_args()
    for ref in (args.tree, args.main_ref, args.release_ref):
        if ref is not None and (not ref or ref.startswith('-') or not read('marketplace.json', ref)):
            parser.error('requested Git revision has no readable marketplace')
    refs = (args.main_ref or 'origin/main', args.release_ref or 'origin/release/account-pool-0.4.x')
    failures = []
    catalog = json.loads(read('marketplace.json', args.tree))
    inventory = {}
    if args.inventory:
        inventory = {p['id']: p['version'] for p in json.loads(Path(args.inventory).read_text())}
    for entry in catalog['plugins']:
        plugin = entry['id']
        if not re.fullmatch('[a-z][a-z0-9-]*', plugin):
            parser.error('invalid plugin ID')
        path = f'plugins/{plugin}/package.json'
        current = json.loads(read(path, args.tree))['version']
        floors = [inventory[plugin]] if plugin in inventory else []
        for ref in refs:
            source = read(path, ref)
            if source:
                floors.append(json.loads(source)['version'])
        if plugin == 'account-pool-balanced':
            floors.append('0.4.92')
        if plugin == 'vpn-guard':
            floors.append('0.1.25')
        if any(version(current) < version(floor) for floor in floors):
            failures.append(f'{plugin}: package below required floor')
        if version(entry['source']['git']['range']) < version(current):
            failures.append(f'{plugin}: marketplace below package')
        lock = json.loads(read(f'plugins/{plugin}/package-lock.json', args.tree))
        if lock['version'] != current or lock['packages']['']['version'] != current:
            failures.append(f'{plugin}: lock version mismatch')
    # Cross-branch seams: Grok must coexist with release-only native probes,
    # manual selection, diagnostics and the newer VPN observation grace.
    server = 'plugins/account-pool-balanced/src/server.ts'
    checks = {
        'plugins/account-pool-balanced/src/host.ts': ['grokHome:', 'nativeProbeCapabilities:', 'nativeProbe:'],
        server: ['egress,grokLogin,nativeAccountsWithQuota', 'nativeSessions.probe(',
            'registerUsageSource(bb, hub, false, nativeQuota)'],
        'plugins/account-pool-balanced/src/cli.ts': ['grokLogin', 'nativePreflight'],
        'plugins/account-pool-balanced/app.tsx': ['"grok-login"', '<NativeAccountRow', 'thread.switchAccount'],
        'plugins/account-pool-balanced/src/grok-acp-home.ts': ['ensureGrokAcpHome'],
        'plugins/account-pool-balanced/src/loop-delay.ts': [''],
        'plugins/vpn-guard/observation-grace.test.ts': [''],
        'plugins/oxi-thread-list/package.json': ['bb-plugin-oxi-thread-list'],
        'AGENTS.md': ['pull requests target `main`', 'GitHub releases from `main`', 'matching package version', 'standard updater'],
    }
    for path, needles in checks.items():
        source = read(path, args.tree)
        if not source or any(needle not in source for needle in needles):
            failures.append(f'{path}: missing integration behavior')
        elif path == server and not has_selection_check(source):
            failures.append(f'{path}: missing selection and native stop check wiring')
    rules = read('AGENTS.md', args.tree).splitlines()
    bullets = [line for line in rules if line.startswith('- ')]
    if len(bullets) != len(set(bullets)):
        failures.append('AGENTS.md: duplicate rules')
    if failures:
        print('\n'.join(failures))
        return 1
    print('OK: both branch features, package/lock/catalog floors and release rules preserved')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
