/** The machine's command as this plugin sees it, for tests and the preview stand. It keeps its accounts in a file beside itself.
 * `state.json`: {exits, accounts: {id: {state, exit, email?}}, check?: {item: code}, refuse?: {action: code}, input?, client?,
 * signedIn?: it asks nothing of an account that is signed in}. */
export const AGY_COMMAND = `#!/usr/bin/env python3
import json, os, re, select, sys
here = os.path.dirname(os.path.abspath(__file__)); store = here + '/state.json'
def load():
    with open(store) as file: return json.load(file)
def save(state):
    with open(store + '.new', 'w') as file: json.dump(state, file)
    os.rename(store + '.new', store)
def say(**answer): print(json.dumps(answer), flush=True)
def no(code): say(ok=False, code=code); sys.exit(70)
action, words, state = sys.argv[1], sys.argv[2:], load()
with open(here + '/calls', 'a') as file: file.write(json.dumps([sys.argv[1:], sorted(os.environ)]) + '\\n')
if action in state.get('refuse', {}): no(state['refuse'][action])
accounts = state['accounts']
if action == 'describe':
    taken = {account['exit'] for account in accounts.values()}
    say(ok=True, contract=state.get('contract', 2), client=state.get('client', {'version': '1.0.0', 'state': 'ok'}), later='unknown field',
        exits=[{'id': id, 'label': label, 'free': id not in taken} for id, label in state['exits'].items()],
        accounts=[{'id': id, 'state': account['state'], 'exit': account['exit']} for id, account in accounts.items()])
    sys.exit(0)
id = words[0]
if not re.fullmatch('[a-z0-9-]{3,40}', id): no('bad-request')
if action == 'create':
    exit = words[words.index('--exit') + 1]
    if exit not in state['exits']: no('unknown-exit')
    if id in accounts:
        if accounts[id]['exit'] != exit: no('other-data')
    elif any(account['exit'] == exit for account in accounts.values()): no('exit-busy')
    else: accounts[id] = {'state': 'empty', 'exit': exit}; save(state)
    say(ok=True); sys.exit(0)
if id not in accounts: no('unknown-account')
account = accounts[id]
if action == 'check':
    signed = account['state'] in ('signed-in', 'legacy')
    items = {'login': 'ok' if signed else 'sign-in-needed', 'exit': 'ok', 'models': 'ok' if signed else 'sign-in-needed', 'hooks': 'ok'}
    say(ok=True, email=account.get('email') if signed else None, **{**items, **state.get('check', {})}); sys.exit(0)
if account['state'] == 'legacy': no('legacy')
if action == 'repair':
    state.pop('check', None); save(state); say(ok=True); sys.exit(0)
if action == 'remove-empty':
    if account['state'] != 'empty': no('signed-in')
    del accounts[id]; save(state); say(ok=True); sys.exit(0)
assert action == 'login'
if words[1:] not in ([], ['--again']): no('bad-request')
if state.get('signedIn') and not words[1:] and account['state'] == 'signed-in': say(ok=True); sys.exit(0)
kind = state.get('input', 'code')
back = 'https://sign-in.example.com/callback' if kind == 'code' else 'http://127.0.0.1:41234/callback'
print('a word of the client itself', flush=True)
say(event='url', input=kind, url='https://accounts.google.com/o/oauth2/v2/auth?state=state-one&redirect_uri=' + back.replace(':', '%3A').replace('/', '%2F'))
typed = sys.stdin.readline().strip()
if not typed: no('cancelled')
# Google's client takes the end of its input for a cancel, also while it works.
if select.select([0], [], [], 0.3)[0]: no('cancelled')
code = typed.split('code=')[-1]
with open(here + '/typed', 'w') as file: file.write(typed)
if code == 'wrong-code': no('code-rejected')
if code == 'many-plans': no('plan-choice')
if code == 'lost-exit': no('exit-unavailable')
if code == 'new-word': no('something-new')
# The code names who signs in: 'code-for-anna' is anna@example.com.
state = load()
state['accounts'][id].update(state='signed-in', email=code.split('-for-')[-1] + '@example.com'); save(state); say(ok=True)
`;
