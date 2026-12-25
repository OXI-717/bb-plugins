"""Run the configured inventory comparison as part of catalog_sync, without models."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

from catalog_collect import SourceCommandError, command
from catalog_compliance import evaluate, snapshot
from catalog_inventory import discover
from catalog_remote_inventory import remote


def notify_required_findings(bb, findings, runs):
    missing = {key for key, finding in findings.items() if finding['kind'] == 'missing-required'}
    count = sum(run['status'] == 'failed' and run['taskId'] in missing for run in runs)
    if not count:
        return None
    try:
        result = subprocess.run([bb, 'push-notifications', 'send', '--json',
                                 '--title', 'Automation Catalog: required jobs missing',
                                 '--body', f'{count} finding(s) to review in Automation Catalog.'],
                                capture_output=True, text=True, timeout=15)
        reply = json.loads(result.stdout)
        if result.returncode == 0 and reply.get('ok') is True:
            channels = reply.get('channels')
            if isinstance(channels, list):
                channels = [c for c in ('web', 'desktop', 'mobile') if c in channels]
                if channels:
                    return dict(status='accepted', channels=channels)
        if isinstance(reply.get('error'), dict) and reply['error'].get('code') == 'not_delivered':
            return dict(status='no-channel')
    except (OSError, ValueError, AttributeError, subprocess.TimeoutExpired):
        pass
    # No immediate retry: a timeout can happen after delivery was initiated.
    return dict(status='unconfirmed')


def binding_findings(config, path, bb, now, state, *, save):
    """Findings, parts whose absences prove nothing, and a short status for the cycle log."""
    import catalog_bindings
    cache_path = path.with_name('binding-cache.json')
    interval = config.get('bindingIntervalMs', catalog_bindings.MIN_INTERVAL_MS)
    prefix = 'binding:failing:'
    opened = [old['finding']['identity'].removeprefix(prefix) for old in state.values()
              if old.get('active') and old['finding']['identity'].startswith(prefix)]
    cache, read = catalog_bindings.current(bb, cache_path, now, interval, opened=opened)
    if read and save:
        write_private(cache_path, cache)
    found = catalog_bindings.findings(cache, config['host'])
    unverified = {part for part in catalog_bindings.PARTS if not catalog_bindings.is_complete(cache, part)}
    problems = cache.get('notChecked', [])
    status = 'cached' if not read else 'partial' if problems else 'checked'
    return found, unverified, dict(status=status, findings=len(found), notChecked=problems)


def write_private(path, value):
    temporary = path.with_suffix('.tmp')
    temporary.touch(mode=0o600)
    temporary.write_text(json.dumps(value))
    temporary.chmod(0o600)
    os.replace(temporary, path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--publish', action='store_true')
    args = parser.parse_args()
    config = json.loads(args.config.read_text())
    if len(config['hosts']) > 32 or len(config.get('remoteHosts', [])) > 2:
        raise ValueError('Bounded host selection required')
    if not 60000 <= config['staleAfterMs'] <= 604800000 or config.get('reminderMs', 86400000) < 60000:
        raise ValueError('Invalid freshness or reminder bound')
    if not 1 <= config.get('maxEventsPerCycle', 20) <= 100:
        raise ValueError('Invalid event rate bound')
    if 'resolvedRetentionMs' in config and (
            type(config['resolvedRetentionMs']) is not int or config['resolvedRetentionMs'] < 60_000):
        raise ValueError('Invalid resolved retention bound')
    if any('expectedPresent' in row and type(row['expectedPresent']) is not bool
           for row in config['registry']):
        raise ValueError('expectedPresent must be boolean')
    if type(config.get('bbInventoryCoversObserved', False)) is not bool:
        raise ValueError('bbInventoryCoversObserved must be boolean')
    if config.get('bbInventoryCoversObserved') is True and (
            not config.get('bbInventorySource')
            or config['bbInventorySource'] not in config.get('sources', [])):
        raise ValueError('Covered BB observations need an authoritative bbInventorySource')
    if any(row.get('expectedPresent') is True and row['scheduler'] == 'bb' for row in config['registry']):
        if not config.get('bbInventorySource') or config['bbInventorySource'] not in config.get('sources', []):
            raise ValueError('Required BB records need an authoritative bbInventorySource')
    if type(config.get('bindingAudit', False)) is not bool:
        raise ValueError('bindingAudit must be boolean')
    interval = config.get('bindingIntervalMs', 3_600_000)
    if type(interval) is not int or not 3_600_000 <= interval <= 604_800_000:
        raise ValueError('bindingIntervalMs must be between an hour and a week')
    bb = os.environ.get('BB_CLI') or 'bb'
    state_path = args.config.with_name('audit-state.json')
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    # Runs before the large inventories are loaded, so the memory peaks do not add up.
    bindings = (binding_findings(config, args.config, bb, int(time.time()*1000), state, save=args.publish)
                if config.get('bindingAudit') is True else None)
    inventories = {config['host']: dict(discover(), observedAt=int(time.time()*1000))}
    for host, path in config.get('inventoryFiles', {}).items():
        if host == config['host']:
            raise ValueError('Remote inventory must not override local discovery')
        try:
            inventories[host] = json.loads(Path(path).read_text())
        except (OSError, ValueError):
            pass  # Explicit expected host becomes coverage-unknown, never PASS.
    for host in config.get('remoteHosts', []):
        try:
            inventories[host] = remote(host, bb)
        except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired):
            pass
    # An unavailable catalog stops here: no recovery snapshot is published.
    catalog = json.loads(command([bb,'plugin','rpc','call','automation-catalog','catalog_list','--json'],
                                 limit=4_000_000))
    now = int(time.time()*1000)
    sources = {s['id']:s for s in catalog['sources']}
    for task in catalog['tasks']:
        if task['scheduler'] != 'bb' or task.get('missing'):
            continue
        host = config.get('hostAliases', {}).get(task['host'], task['host'])
        if host not in config['hosts']:
            continue
        inv = inventories.setdefault(host, dict(observedAt=now, coverage=[dict(scheduler='host', scope='all', ok=False)], observations=[]))
        inv['observations'].append(dict(scheduler='bb', scope=task.get('projectId') or 'unknown', unit=task['id']))
    findings = evaluate(config, inventories, sources, now, catalog_tasks=catalog['tasks'])
    if bindings:
        findings.update(bindings[0])
    payload, new_state = snapshot(config,findings,state,now,unverified_bindings=bindings[1] if bindings else ())
    if not args.publish:
        print(json.dumps(payload))
        return 0
    with tempfile.TemporaryDirectory() as directory:
        target=Path(directory)/'snapshot.json'
        target.write_text(json.dumps(payload));target.chmod(0o600)
        ack=json.loads(command([bb,'plugin','rpc','call','automation-catalog','catalog_publish','--input-file',str(target),'--json']))
        if ack.get('ok') is False or ack.get('isError'):
            raise SourceCommandError('bb plugin rpc call automation-catalog catalog_publish', 'rejected')
    # Advance dedup state only after durable publication acknowledgement.
    write_private(state_path, new_state)
    report = dict(findings=len(findings), events=len(payload['runs']), published=True)
    if bindings:
        report['bindings'] = bindings[2]
    if config.get('notifyMissingRequired') is True:
        notification = notify_required_findings(bb, findings, payload['runs'])
        if notification is not None:
            report['notification'] = notification
    print(json.dumps(report))
    return 0


if __name__=='__main__':
    main()
