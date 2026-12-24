"""Validate public acceptance evidence without executing or printing submitted data."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sys


BOUNDARIES = {
    'network': {'boundary'},
    'auth': {'access'},
    'limits': {'usage'},
    'model': {'turn', 'tool', 'resume', 'stream'},
    'ui': {'action', 'visible'},
    'database': {'readback'},
    'host': {'installed'},
}
COMMIT = re.compile(r'[0-9a-f]{40}')
FENCE = re.compile(r'^```live-acceptance[ \t]*\n(.*?)^```[ \t]*$', re.MULTILINE | re.DOTALL)
PLACEHOLDERS = {'', '-', 'unknown', 'todo', 'skipped', 'none', 'null', 'n/a'}


class Blocked(ValueError):
    """Use only fixed messages and schema field names in diagnostics."""

    status = 'BLOCKED'


class ObservedFailure(Blocked):
    status = 'FAIL'


def require(condition, message):
    if not condition:
        raise Blocked(message)


def distinct_keys(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), 'duplicate JSON key')
    return obj


def invalid_number(_):
    raise Blocked('non-JSON number')


def nonempty(value):
    return isinstance(value, str) and value.strip().casefold() not in PLACEHOLDERS


def require_text(obj, *names):
    require(isinstance(obj, dict) and all(nonempty(obj.get(key)) for key in names),
            'provide text for ' + ', '.join(names))


def labels(values):
    require(isinstance(values, list) and values and all(map(nonempty, values)),
            'provide a nonempty list of names')
    require(len(set(values)) == len(values), 'duplicate list item')
    return set(values)


def observed_at(observation):
    require_text(observation, 'at', 'source')
    stamp = datetime.fromisoformat(observation['at'])
    require(stamp.tzinfo and stamp <= datetime.now(timezone.utc), 'use a past timestamp with time zone')
    return stamp


def check_run(run, previous, scenarios, steps):
    require_text(run, 'independent', 'data', 'preflight')
    require(run.get('mode') == 'live', 'live execution required')
    stamp = observed_at(run)
    require(stamp > observed_at(previous), 'observations out of order')
    require(run['source'].strip() not in {previous['source'].strip(), run['independent'].strip()},
            'use separate observations and independent sources')
    require(labels(run.get('steps')) == steps, 'steps do not cover the declared route')
    results = run.get('results')
    require(isinstance(results, dict) and results.keys() == scenarios, 'scenario set changed')
    if 'fail' in results.values():
        raise ObservedFailure('observed failure')
    require(all(value == 'pass' for value in results.values()), 'every scenario must pass')


def check_limits(limits):
    require_text(limits, 'mode', 'basis')
    if limits['mode'] == 'observe-only':
        require(limits.get('enforced') is False, 'observation cannot enforce a limit')
        return
    require(limits['mode'] == 'measured', 'specify measured or observe-only limits')
    require_text(limits, 'period', 'margin')
    require(type(limits.get('samples')) is int and limits['samples'] > 0, 'provide a positive sample count')


def validate(record, head, *, ready=None, rules=False, require_live=False):
    require_text(record, 'scope', 'head')
    require(COMMIT.fullmatch(record['head']) and record['head'] == head, 'candidate SHA mismatch')
    if rules or 'models' in record:
        models = record.get('models')
        require(isinstance(models, dict) and all(map(nonempty, models)) and all(map(nonempty, models.values()))
                and len({name.strip().casefold() for name in models}) >= 2,
                'rule changes require evidence from two distinct models')

    if record['scope'] == 'local':
        require(not require_live and ready is None, 'this change requires a live receipt')
        require(record.keys() <= {'scope', 'head', 'reason', 'data', 'result', 'source', 'models'},
                'unexpected fields in local evidence')
        require_text(record, 'reason', 'data', 'result', 'source')
        require(record['result'].strip().casefold() not in {'fail', 'failed', 'blocked', 'pending'},
                'local verification incomplete')
        return

    require(record['scope'] == 'live', 'specify local or live scope')
    require(record.keys() <= {'scope', 'head', 'models', 'route', 'boundaries', 'expected',
                              'baseline', 'limits', 'candidate', 'delivery'}, 'unknown live receipt field')
    require_text(record, 'route')
    boundaries = labels(record.get('boundaries'))
    require(boundaries <= BOUNDARIES.keys(), 'unknown boundary')
    steps = {'user', 'result'}
    for boundary in boundaries:
        steps.update(BOUNDARIES[boundary])
    if 'limits' in boundaries or 'limits' in record:
        check_limits(record.get('limits'))
    scenarios = labels(record.get('expected'))
    baseline = record.get('baseline')
    require_text(baseline, 'failure')
    candidate = record.get('candidate')
    check_run(candidate, baseline, scenarios, steps)
    if ready is not None or 'delivery' in record:
        delivery = record.get('delivery')
        require_text(delivery, 'target', 'revision')
        require(COMMIT.fullmatch(delivery['revision']) and (ready is None or delivery['revision'] == ready),
                'installed SHA mismatch')
        check_run(delivery, candidate, scenarios, steps)


def pr_input(event):
    pr = json.loads(event.read_bytes(), object_pairs_hook=distinct_keys)['pull_request']
    body = pr['body']
    require(isinstance(body, str), 'invalid PR body')
    require(body.count('```live-acceptance') == 1, 'provide one receipt (docs/live-acceptance.md)')
    blocks = FENCE.findall(body.replace('\r\n', '\n'))
    require(len(blocks) == 1, 'invalid live-acceptance fence (docs/live-acceptance.md)')
    return blocks[0], pr['head']['sha']


def requirements(changed):
    """Use the NUL-delimited diff, including the old side of renames."""
    raw = changed.read_bytes()
    require(raw.endswith(b'\0'), 'missing or malformed change list')
    paths = raw[:-1].split(b'\0')
    require(all(paths), 'empty file name')
    rules = live = False
    for path in paths:
        name = path.rsplit(b'/', 1)[-1]
        if name in (b'AGENTS.md', b'CLAUDE.md', b'SKILL.md') or path.startswith((b'rules/', b'.agents/rules/')):
            rules = True
        if path.startswith(b'plugins/') and not path.endswith((b'.md', b'.test.ts', b'.test.tsx')):
            live = True
        if path.startswith(b'scripts/upgrade-'):
            live = True
    return rules, live


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--event', type=Path)
    source.add_argument('--receipt', type=Path)
    parser.add_argument('--changed-files', type=Path, help='git diff --name-only -z --no-renames output')
    parser.add_argument('--head', help='expected PR head for --receipt')
    parser.add_argument('--ready', help='also require a live delivery for this installed commit')
    parser.add_argument('--rules', action='store_true', help='require cross-model evidence')
    args = parser.parse_args()
    try:
        if args.event:
            data, head = pr_input(args.event)
            require(args.head is None or args.head == head, 'event head mismatch')
        else:
            data, head = args.receipt.read_bytes(), args.head
        rules, live = requirements(args.changed_files) if args.changed_files else (False, False)
        validate(json.loads(data, object_pairs_hook=distinct_keys, parse_constant=invalid_number), head, ready=args.ready,
                 rules=rules or args.rules, require_live=live)
    except Blocked as error:
        print(f'{error.status}: {error}', file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError):
        print('BLOCKED: unreadable or malformed receipt', file=sys.stderr)
        return 1
    print('Receipt structure verified. Review the underlying evidence separately.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
