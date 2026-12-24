"""Validate selected required checks without weakening publication scans."""
import json
import os
import re


def validate(needs):
    # The protected matrix always runs, including its compatibility rows.
    for name in ('plan', 'public-hygiene', 'secrets', 'session-tree', 'check', 'pool-check'):
        if needs.get(name, {}).get('result') != 'success':
            raise ValueError(f'Required check did not succeed: {name}')
    selected = needs['plan']['outputs']
    if selected.get('check') != 'true':
        raise ValueError('Missing required Linux matrix')
    smoke = json.loads(selected['ui_smoke'])
    if not isinstance(smoke, list) or not all(isinstance(p, str) and
                                             re.fullmatch('[a-z0-9][a-z0-9-]*', p) for p in smoke):
        raise ValueError('Invalid UI smoke selection')
    allowed = ('success',) if smoke else ('success', 'skipped')
    if needs.get('ui-smoke', {}).get('result') not in allowed:
        raise ValueError('UI smoke did not succeed')
    for name, output in [('pool-build', 'pool'), ('pool-tests', 'pool_tests'), ('upgrade-script', 'upgrade'),
                         ('auto-archive', 'archive'), ('oxi-op', 'op'),
                         ('cursor-gateway', 'cursor'),
                         ('provider-icons', 'provider_icons')]:
        value = selected[output]
        if value not in ('true', 'false'):
            raise ValueError(f'Invalid selection: {output}')
        allowed = ('success',) if value == 'true' else ('success', 'skipped')
        if needs.get(name, {}).get('result') not in allowed:
            raise ValueError(f'Selected check did not succeed: {name}')


if __name__ == '__main__':
    validate(json.loads(os.environ['RESULTS']))
