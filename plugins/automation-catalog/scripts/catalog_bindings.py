"""Optional check of thread bindings in enabled BB automations; read-only, no models.

Only automation IDs, binding places, variable names and thread IDs leave this
module. Prompt, script and variable contents are examined in memory and dropped.
An unavailable read keeps earlier records and never adds new ones.
"""
import datetime
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import time
import tokenize

from catalog_collect import SourceCommandError, SourceCommandTimeout, command

MIN_INTERVAL_MS = 3_600_000
BUDGET_SECONDS = 75          # The whole audit shares one publisher timeout.
COMMAND_SECONDS = 25
MAX_SCRIPT_BYTES = 1_000_000
MAX_CONFIRMATIONS = 10
HISTORY_LIMIT = 100
MIN_RUNS, MIN_FAILURE_RATE = 20, 0.9
PARTS = ('bindings', 'roles', 'failing')
DAY_MS = 86_400_000

THREAD = re.compile(r'(?<![A-Za-z0-9_])thr_[A-Za-z0-9]{10}(?![A-Za-z0-9_])')
DECISION_LINK = re.compile(r'@thread:thr_\w+(?:#msg=\w+)?|\bthr_\w+#msg=\w+')
STORAGE_PATH = re.compile(r'thread-storage[/\\]+$')
API_PATH = re.compile(r'threads?/$')
NOT_PRODUCTION = re.compile(r'\bassert\w*|\bexpect\s*\(|\bexamples?\b|\bfixtures?\b|\be\.g\.|\bпример\w*|\bнапример\b', re.I)
READ_COMMAND = re.compile(r'\bbb thread (?:show|output|events|read|list)\b[^\n]*$', re.I)
SOURCE_CUE = re.compile(r'\b(?:read|see|sources?|reference|refer|based on|history)\b|\bсм\.|'
                        r'\b(?:смотри|прочти|прочита\w*|читай|изучи|сверься|источник\w*|основани\w*|контекст\w*)', re.I)
ADDRESS_CUE = re.compile(r'\b(?:tell|send|notify|reply|report to|post|deliver)\b|--(?:to|thread|target\S*)\b|'
                         r'\b(?:отправ\w*|переда\w*|сообщи(?:те|ть)?|напиши|ответ\w*|достав\w*|уведом\w*|верни)\b', re.I)
VARIABLE = re.compile(r'[A-Za-z_][A-Za-z0-9_]{0,63}')


def without_python_comments(source):
    """Blank comments and bare string expressions, which are documentation."""
    lines = source.splitlines(keepends=True)
    kept, statement, drop = tokenize, True, []
    tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
    for index, token in enumerate(tokens):
        if token.type == kept.COMMENT:
            drop.append(token)
        elif token.type == kept.STRING and statement and tokens[index + 1].type in (kept.NEWLINE, kept.COMMENT):
            drop.append(token)
        if token.type not in (kept.COMMENT, kept.NL):
            statement = token.type in (kept.NEWLINE, kept.INDENT, kept.DEDENT)
    for token in reversed(drop):
        (first, start), (last, end) = token.start, token.end
        for number in range(first, last + 1):
            line = lines[number - 1]
            left, right = (start if number == first else 0), (end if number == last else len(line.rstrip('\n')))
            lines[number - 1] = line[:left] + ' ' * (right - left) + line[right:]
    return ''.join(lines)


def without_comments(source, interpreter):
    """Quote state is per line, so an apostrophe in a here-document cannot hide later code."""
    interpreter = Path(str(interpreter or '')).name
    if interpreter.startswith('python'):
        try:
            return without_python_comments(source)
        except (tokenize.TokenError, SyntaxError, IndexError):
            pass
    slashes = interpreter.startswith(('node', 'bun', 'deno', 'tsx', 'js'))
    result, block = [], False
    for line in source.splitlines():
        out, quote, index = [], None, 0
        while index < len(line):
            char, pair = line[index], line[index:index + 2]
            if block:
                if pair == '*/':
                    block, index = False, index + 1
            elif quote:
                out.append(char)
                if char == '\\':
                    index += 1
                    out.append(line[index:index + 1])
                elif char == quote:
                    quote = None
            elif slashes and pair == '//' or not slashes and char == '#' and (index == 0 or line[index - 1].isspace()):
                break
            elif slashes and pair == '/*':
                block, index = True, index + 1
            else:
                quote = char if char in '"\'`' else None
                out.append(char)
            index += 1
        result.append(''.join(out))
    return '\n'.join(result)


def is_overridden(before, name):
    """True only when the ID is the built-in fallback of this configured variable.

    Only os.environ, os.getenv, process.env and shell expansion read the environment;
    the same key in any other mapping is not affected by the variable.
    """
    name = re.escape(name)
    getter = r'(?<![\w.])(?:os\.)?(?:environ\.get|getenv)'
    lookup = (rf'(?:(?<![\w.])(?:os\.environ|environ|process\.env)\[["\']{name}["\']\]'
              rf'|(?<![\w.])process\.env\.{name}|{getter}\(\s*["\']{name}["\']\s*\))')
    return bool(re.search(rf'{lookup}\s*(?:\|\||\?\?|\bor\b)\s*["\'`][^"\'`]*$', before)
                or re.search(rf'{getter}\(\s*["\']{name}["\']\s*,\s*["\'][^"\']*$', before)
                or re.search(rf'\$\{{{name}:?[-=][^}}]*$', before))


def uses(text, where, overridden=()):
    """Yield (thread, storage|address|reference) for one field; never the text itself."""
    text = DECISION_LINK.sub(' ', text)
    for line in text.splitlines():
        for match in THREAD.finditer(line):
            before, after = line[:match.start()], line[match.end():]
            near = before[-80:] if where == 'prompt' else line
            if where in ('prompt', 'script') and NOT_PRODUCTION.search(near):
                continue
            if where == 'script' and any(is_overridden(before, name) for name in overridden):
                continue  # The configured variable replaces this built-in default.
            if STORAGE_PATH.search(before):
                yield match[0], 'storage'
            elif READ_COMMAND.search(before):
                yield match[0], 'reference'
            elif where == 'prompt':
                source = max((m.start() for m in SOURCE_CUE.finditer(near)), default=-1)
                address = max((m.start() for m in ADDRESS_CUE.finditer(near)), default=-1)
                yield match[0], ('reference' if source > address or after.startswith('/') else 'address')
            elif before.endswith(('/', '\\')) and not API_PATH.search(before):
                continue  # A directory label, not an address and not thread storage.
            else:
                yield match[0], 'address'


def automation_uses(automation):
    """All distinct uses in one automation, and whether its stored script was readable."""
    execution = automation.get('execution') or {}
    env = execution.get('env') if isinstance(execution.get('env'), dict) else {}
    fields = [('target', key, value) for key, value in execution.items()
              if key.endswith('ThreadId') and isinstance(value, str)]
    fields += [('env', key if VARIABLE.fullmatch(key) else 'variable', str(value)) for key, value in env.items()]
    directory = execution.get('workingDirectory')
    if directory:
        path = directory.get('path') if isinstance(directory, dict) else directory
        fields.append(('workingDirectory', 'workingDirectory', str(path or '')))
    fields.append(('prompt', 'prompt', str(execution.get('prompt') or '')))
    readable = True
    path = execution.get('storedScriptPath')
    if execution.get('mode') == 'script' and path:
        try:
            script = Path(path)
            if not script.is_file() or script.stat().st_size > MAX_SCRIPT_BYTES:
                raise OSError
            fields.append(('script', 'script', without_comments(
                script.read_text(errors='replace'), execution.get('interpreter'))))
        except OSError:
            readable = False
    found = {}
    names = [name for name, value in env.items() if value]
    for where, field, text in fields:
        for thread, use in uses(text, where, names):
            found[(where, field, use, thread)] = None
    return list(found), readable


class Reader:
    """Sequential bounded reads: one CLI process at a time keeps the memory peak flat."""
    def __init__(self, bb, run, budget):
        self.bb, self.run, self.problems = bb, run, []
        self.deadline = time.monotonic() + budget

    def problem(self, text):
        if text not in self.problems:
            self.problems.append(text)

    def raw(self, *words):
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise SourceCommandError('binding check', 'time budget exhausted')
        return json.loads(self.run([self.bb, *words], timeout=min(COMMAND_SECONDS, left)))

    def read(self, valid, *words):
        """A valid reply or None. Failure is remembered, never treated as empty data."""
        try:
            reply = self.raw(*words)
            if valid(reply):
                return reply
            self.problem('unexpected reply: ' + ' '.join(words[:2]))
        except (SourceCommandError, SourceCommandTimeout) as error:
            self.problem(f'{error.operation}: {error.failure}')
        except (OSError, ValueError):
            self.problem('unreadable reply: ' + ' '.join(words[:2]))
        return None

    def threads(self, ids):
        """ID -> metadata, 'missing' after confirmation, or absent when not verified."""
        ids, known = sorted(ids), {}
        for offset in range(0, len(ids), 200):
            batch = ids[offset:offset + 200]
            rows = self.read(lambda r: isinstance(r, list) and all(isinstance(t, dict) and 'archivedAt' in t for t in r),
                             'thread', 'list', '--include-archived', '--include-hidden', '--json', '--limit', '200',
                             *(word for i in batch for word in ('--thread', i)))
            if rows is None:
                return None
            known.update({t['id']: dict(archivedAt=t['archivedAt'], protected=(
                bool(t.get('pinnedAt')) or str(t.get('title') or '').startswith('\U0001f4cc')))
                          for t in rows if t.get('id') in batch})
        absent = [i for i in ids if i not in known]
        if len(absent) > MAX_CONFIRMATIONS:
            self.problem('thread list: too many absent threads')
            return known
        for identifier in absent:
            try:
                self.raw('thread', 'show', identifier, '--json')
                self.problem('bb thread show: inconsistent with thread list')
            except SourceCommandError as error:
                if error.code == 'thread_not_found':
                    known[identifier] = 'missing'
                else:
                    self.problem(f'{error.operation}: {error.failure}')
            except (SourceCommandTimeout, OSError, ValueError):
                self.problem('bb thread show: not confirmed')
        return known


def removal_estimate(thread, identifier, settings):
    """Earliest cleanup time in ms, or why there is no date. Never a guess."""
    try:
        if settings['enableArchivedFileCleanup'] is not True or settings['dryRun'] is not False:
            return 'off'
        keep = settings.get('keepThreadIds') or '[]'
        if thread['protected'] or identifier in (json.loads(keep) if isinstance(keep, str) else keep):
            return 'protected'
        days = float(settings['clearArchivedFilesAfterDays'])
        if 0 < days < 36_500:
            return int(thread['archivedAt'] + days * DAY_MS)
    except (KeyError, TypeError, ValueError):
        pass
    return 'unknown'


def previous_records(cache, part):
    return list((cache.get('parts', {}).get(part) or {}).get('records', []))


def carried_over(previous, found, threads):
    """Earlier findings of threads not verified now, at the places where they are used now.

    The finding belongs to the thread, so moving the ID to another field does not close it.
    A thread known only as a source to read does not become an address before it is verified.
    """
    known = {}
    for row in previous:
        known.setdefault(row['thread'], []).append(row)
    records = {}
    for row in found:
        rows = known.get(row['thread'])
        if row['thread'] in threads or not rows:
            continue
        if all(old['use'] == 'reference' for old in rows):
            row = dict(row, use='reference')
        record = dict(row, status=rows[0]['status'])
        if row['use'] == 'storage':
            record['removal'] = next((old['removal'] for old in rows if 'removal' in old), 'unknown')
        records[tuple(row.values())] = record
    return list(records.values())


def is_complete(cache, part):
    """Whether absence from this part is evidence: every use was verified or carried over."""
    return (cache.get('parts', {}).get(part) or {}).get('complete') is True


def scan(bb, cache, now, *, run=None, budget=BUDGET_SECONDS, opened=()):
    """Return a new cache. Each part keeps its previous records when it cannot be verified.

    A gap makes a part incomplete unless a complete earlier part supplied its records.
    `opened` lists automations with an open failure card, in case the cache was lost.
    """
    reader = Reader(bb, run or command, budget)
    parts = {part: cache['parts'][part] for part in PARTS if part in cache.get('parts', {})}
    overview = reader.read(
        lambda r: isinstance(r, dict) and isinstance(r.get('automations'), list) and r['automations'] and all(
            isinstance(e, dict) and isinstance(e.get('automation'), dict) and isinstance(e['automation'].get('id'), str)
            and isinstance(e['automation'].get('execution'), dict) for e in r['automations']),
        'plugin', 'rpc', 'call', 'automations', 'automations_overview', '--json')
    inventory_read = overview is not None
    enabled = [e['automation'] for e in overview['automations']
               if e['automation'].get('enabled') is True] if inventory_read else []
    del overview
    found, unreadable = [], set()
    for item in enabled:
        rows, readable = automation_uses(item)
        found += [dict(automation=item['id'], where=w, field=f, use=u, thread=t) for w, f, u, t in rows]
        if not readable:
            unreadable.add(item['id'])
            reader.problem('script: unreadable')
    roles = reader.read(lambda r: isinstance(r, dict) and isinstance(r.get('roles'), dict),
                        'oxi-thread-list', 'role', 'list', '--json')
    roles = None if roles is None else {i: r for i, r in roles['roles'].items() if THREAD.fullmatch(i) and r in ('conductor', 'orchestrator')}
    permanent = None if roles is None else reader.read(lambda r: isinstance(r, list) and all(isinstance(i, str) for i in r),
                                      'auto-archive', 'permanent', 'list')
    ids = {row['thread'] for row in found} | set(roles or {})
    threads = reader.threads(ids) if ids else {}

    if inventory_read and threads is not None:
        stale = {i: t for i, t in threads.items() if t == 'missing' or t['archivedAt'] is not None}
        records = [dict(row, status='missing' if stale[row['thread']] == 'missing' else 'archived')
                   for row in found if row['thread'] in stale]
        if any(row['use'] == 'storage' for row in records):
            settings = reader.read(lambda r: isinstance(r, dict) and isinstance(r.get('values'), dict),
                                   'plugin', 'config', 'auto-archive', '--json')
            for row in records:
                if row['use'] == 'storage':
                    row['removal'] = ('unknown' if row['status'] == 'missing' or settings is None else
                                      removal_estimate(stale[row['thread']], row['thread'], settings['values']))
        current = {item['id'] for item in enabled}
        previous = previous_records(cache, 'bindings')
        records += [row for row in previous if row['automation'] in current & unreadable and row['where'] == 'script']
        records += carried_over(previous, found, threads)
        gap = bool(unreadable) or any(row['thread'] not in threads for row in found)
        parts['bindings'] = dict(at=now, records=records, complete=not gap or is_complete(cache, 'bindings'))
    if roles is not None and permanent is not None and threads is not None:
        flagged = {row['thread'] for row in previous_records(cache, 'roles')}
        gap = any(i not in threads and i not in permanent for i in roles)
        parts['roles'] = dict(at=now, complete=not gap or is_complete(cache, 'roles'), records=[
            dict(thread=i, role=role) for i, role in sorted(roles.items()) if i not in permanent and (
                i in flagged if i not in threads else threads[i] != 'missing' and threads[i]['archivedAt'] is None)])
    if inventory_read:
        records, gap = failing(reader, enabled, previous_records(cache, 'failing'), opened)
        parts['failing'] = dict(at=now, records=records, complete=not gap or is_complete(cache, 'failing') and not (
            set(opened) - {row['automation'] for row in previous_records(cache, 'failing')}))
    return dict(version=1, attemptedAt=now, parts=parts, notChecked=reader.problems[:10])


def failing(reader, enabled, previous, opened):
    """Read history only where the last run failed or a finding is already open."""
    before, records, gap = {row['automation']: row for row in previous}, [], False
    known = set(before) | set(opened)
    candidates = [a for a in enabled if a['id'] in known
                  or a.get('lastRunStatus') == 'failed' and (a.get('runCount') or 0) >= MIN_RUNS]
    for item in sorted(candidates, key=lambda a: a['id'] not in known):
        reply = reader.read(lambda r: isinstance(r, dict) and isinstance(r.get('runs'), list)
                            and all(isinstance(run, dict) for run in r['runs']),
                            'automation', 'runs', item['id'], '--project', str(item.get('projectId')),
                            '--limit', str(HISTORY_LIMIT), '--json')
        if reply is None:
            gap = True
            if item['id'] in before:
                records.append(before[item['id']])
            continue
        finished = [run.get('status') for run in reply['runs'] if run.get('status') not in ('running', 'queued', 'pending')]
        failed = finished.count('failed')
        if len(finished) >= MIN_RUNS and failed >= MIN_FAILURE_RATE * len(finished):
            records.append(dict(automation=item['id'], failed=failed, total=len(finished)))
    return records, gap


def bounded(items, limit=1200):
    """Join names within the catalog text limit and say how many were left out."""
    shown, size = [], 0
    for index, item in enumerate(items):
        size += len(item) + 2
        if size > limit:
            return ', '.join(shown) + f' (and {len(items) - index} more)'
        shown.append(item)
    return ', '.join(shown)


def removal_text(value):
    if isinstance(value, (int, float)):
        moment = datetime.datetime.fromtimestamp(value / 1000, datetime.timezone.utc)
        return ('its files are due for removal ' + moment.strftime('%Y-%m-%d %H:%M UTC')
                + ' at the earliest, unless the thread is marked permanent')
    return {'off': 'archived file cleanup is off, no removal date',
            'protected': 'the thread is protected from cleanup'}.get(value, 'the removal date is unknown')


def findings(cache, host):
    """One finding per cause: one stale thread, one role gap, one failing automation."""
    result = {}
    def add(part, ident, level, summary):
        ident = 'binding:' + ident
        key = hashlib.sha256(ident.encode()).hexdigest()[:32]
        result[key] = dict(kind='binding', identity=ident, summary=summary, host=host, level=level, part=part)
    threads = {}
    for row in previous_records(cache, 'bindings'):
        threads.setdefault(row['thread'], []).append(row)
    def order(item):
        used = {row['use'] for row in item[1]}
        return (0 if 'storage' in used else 1 if 'address' in used else 3, item[0])
    ordered = sorted(threads.items(), key=order)
    def stale(thread, rows):
        level = ('storage', 'address', None, 'reference')[order((thread, rows))[0]]
        places = bounded(sorted({f"{r['automation']} ({r['where']} {r['field']}"
                                 + (')' if r['use'] == 'address' else f", {r['use']})") for r in rows}))
        state = 'Missing' if any(r['status'] == 'missing' for r in rows) else 'Archived'
        if level == 'storage':
            removal = next(r.get('removal') for r in rows if r['use'] == 'storage')
            summary = f'{state} thread {thread} still holds automation state; {removal_text(removal)}. Used by: {places}'
        elif level == 'address':
            summary = f'{state} thread {thread} is still an automation address. Used by: {places}'
        else:
            summary = f'{state} thread {thread} is mentioned only as a source to read, not as an address. Used by: {places}'
        add('bindings', ('reference:' if level == 'reference' else 'thread:') + thread, level, summary)
    for thread, rows in ordered:
        if order((thread, rows))[0] < 3:
            stale(thread, rows)
    roles = previous_records(cache, 'roles')
    if roles:
        add('roles', 'roles', 'role', f'{len(roles)} live thread(s) with a role are not in the permanent auto-archive list: '
            + bounded([f"{r['thread']} ({r['role']})" for r in roles]))
    for row in previous_records(cache, 'failing'):
        add('failing', 'failing:' + row['automation'], 'failing',
            f"Automation {row['automation']} keeps failing: {row['failed']} of {row['total']} recorded runs")
    for thread, rows in ordered:
        if order((thread, rows))[0] == 3:
            stale(thread, rows)
    return result


RECORD_FIELDS = dict(bindings=('automation', 'where', 'field', 'use', 'thread', 'status'),
                     roles=('thread', 'role'), failing=('automation', 'failed', 'total'))


def load_cache(path):
    """A damaged cache is the same as no cache: open cards are then held, not closed."""
    try:
        cache = json.loads(path.read_text())
        if type(cache['attemptedAt']) not in (int, float) or not isinstance(cache.get('notChecked', []), list):
            return {}
        for part, value in cache['parts'].items():
            if not isinstance(value['records'], list) or any(
                    field not in row for row in value['records'] for field in RECORD_FIELDS[part]):
                return {}
        return cache
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return {}


def current(bb, path, now, interval, *, run=None, opened=()):
    """(cache, was it read in this cycle). Failed attempts are throttled as well."""
    cache = load_cache(path)
    if cache and 0 <= now - cache['attemptedAt'] < interval:
        return cache, False
    try:
        return scan(bb, cache, now, run=run, opened=opened), True
    except Exception:  # An optional check must not stop the inventory audit.
        return dict(version=1, attemptedAt=now, parts=cache.get('parts', {}),
                    notChecked=['binding check: internal error']), True
