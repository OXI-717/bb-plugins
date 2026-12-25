import contextlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import catalog_audit
import catalog_bindings as b
from catalog_collect import SourceCommandError
from catalog_compliance import snapshot

DAY = 86_400_000
NOW = 1_800_000_000_000
LIVE, OLD, GONE, OTHER = 'thr_live000001', 'thr_archived01', 'thr_missing001', 'thr_archived02'


def automation(identifier='auto_example', *, enabled=True, runs=1, last='succeeded', **execution):
    return dict(project=dict(id='proj_example', name='PRIVATE PROJECT'),
                automation=dict(id=identifier, projectId='proj_example', name='PRIVATE NAME', enabled=enabled,
                                runCount=runs, lastRunStatus=last, execution=dict(dict(mode='script'), **execution)))


class FakeBB:
    """Answers the exact read commands; anything else is an error."""
    def __init__(self, *automations):
        self.automations = list(automations)
        self.threads = {LIVE: None, OLD: NOW - 4 * DAY, OTHER: NOW - DAY}
        self.roles, self.permanent, self.history = {}, [], {}
        self.settings = dict(enableArchivedFileCleanup=True, clearArchivedFilesAfterDays='14', dryRun=False,
                             keepThreadIds='[]')
        self.fail, self.calls, self.titles = set(), [], {}

    def __call__(self, argv, **_):
        words = argv[1:]
        self.calls.append(words)
        name = ' '.join(w for w in words[:5] if not w.startswith('-'))
        for broken in self.fail:
            if name.startswith(broken):
                raise SourceCommandError('bb ' + broken, 'exit 1')
        if name.startswith('plugin rpc'):
            return json.dumps(dict(automations=self.automations))
        if name.startswith('thread list'):
            asked = [words[i + 1] for i, w in enumerate(words) if w == '--thread']
            return json.dumps([dict(id=i, title=self.titles.get(i, 'PRIVATE TITLE'), archivedAt=self.threads[i], pinnedAt=None)
                               for i in asked if i in self.threads])
        if name.startswith('thread show'):
            raise SourceCommandError('bb thread show', 'exit 1', code='thread_not_found')
        if name.startswith('oxi-thread-list role list'):
            return json.dumps(dict(roles=self.roles, threadIds=list(self.roles)))
        if name.startswith('auto-archive permanent list'):
            return json.dumps(self.permanent)
        if name.startswith('plugin config auto-archive'):
            return json.dumps(dict(ok=True, values=self.settings))
        if name.startswith('automation runs'):
            return json.dumps(dict(runs=[dict(id=str(i), status=s) for i, s in enumerate(self.history[words[2]])]))
        raise AssertionError(words)


class ScanCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def script(self, text, interpreter='python3', **extra):
        path = self.root / f'script-{len(list(self.root.iterdir()))}'
        path.write_text(text)
        return dict(interpreter=interpreter, storedScriptPath=str(path), **extra)

    def scan(self, bb, cache=None, now=NOW):
        return b.scan('bb', cache or {}, now, run=bb)

    def uses(self, *automations):
        cache = self.scan(FakeBB(*automations))
        return [(r['where'], r['field'], r['use'], r['thread']) for r in cache['parts']['bindings']['records']]


class BindingDetectionTests(ScanCase):
    def test_target_variable_directory_prompt_and_script_are_checked(self):
        self.assertEqual(self.uses(automation(targetThreadId=OLD)), [('target', 'targetThreadId', 'address', OLD)])
        self.assertEqual(self.uses(automation(env={'WATCH': OLD})), [('env', 'WATCH', 'address', OLD)])
        self.assertEqual(self.uses(automation(prompt=f'Send the result to {OLD}.')),
                         [('prompt', 'prompt', 'address', OLD)])
        self.assertEqual(self.uses(automation(**self.script(f'TARGET = "{OLD}"\n'))),
                         [('script', 'script', 'address', OLD)])
        self.assertEqual(self.uses(automation(workingDirectory=dict(type='path', path=f'/data/thread-storage/{OLD}/x'))),
                         [('workingDirectory', 'workingDirectory', 'storage', OLD)])

    def test_live_targets_and_disabled_automations_are_silent(self):
        self.assertEqual(self.uses(automation(targetThreadId=LIVE, env={'STATE': f'/data/thread-storage/{LIVE}'}),
                                   automation('auto_off', enabled=False, targetThreadId=OLD)), [])

    def test_missing_thread_is_confirmed_by_a_second_read(self):
        bb = FakeBB(automation(targetThreadId=GONE))
        record, = self.scan(bb)['parts']['bindings']['records']
        self.assertEqual((record['thread'], record['status']), (GONE, 'missing'))
        self.assertIn(['thread', 'show', GONE, '--json'], bb.calls)
        bb.fail = {'thread show'}
        self.assertEqual(self.scan(bb)['parts']['bindings']['records'], [])

    def test_comments_decision_links_checks_and_examples_are_not_bindings(self):
        python = f'''"""Docs mention {OLD}."""
# see {OLD}
VALUE = 1  # {OLD}
def f():
    """Also {OLD}."""
    assert VALUE != "{OLD}"
NOTE = "decision @thread:{OLD}#msg=12 and @thread:{OLD}"
HELP = "example: {OLD}"
'''
        node = f'// {OLD}\n/* {OLD}\n {OLD} */\nconst u = "https://example.invalid"; // {OLD}\nexpect("{OLD}");\n'
        shell = f'#!/bin/bash\n# {OLD}\necho "it # stays" # {OLD}\n'
        self.assertEqual(self.uses(
            automation('auto_a', **self.script(python)), automation('auto_b', **self.script(node, 'node')),
            automation('auto_c', **self.script(shell, 'bash')),
            automation('auto_d', prompt=f'Approved in @thread:{OLD}#msg=7. For example {OLD}.')), [])

    def test_code_next_to_comments_is_still_checked(self):
        self.assertEqual(self.uses(
            automation('auto_a', **self.script(f'URL = "a#b"; T = "{OLD}"  # note\n')),
            automation('auto_b', **self.script(f'const u = "https://x"; const t = "{OLD}"; // note\n', 'node')),
            automation('auto_c', **self.script(f'run "#1" --thread {OLD} # note\n', 'bash'))),
            [('script', 'script', 'address', OLD)] * 3)

    def test_default_overridden_by_a_configured_variable_is_not_a_binding(self):
        code = f'const t = process.env.CORE_THREAD || "{OLD}";\n'
        self.assertEqual(self.uses(automation(env={'CORE_THREAD': LIVE}, **self.script(code, 'node'))), [])
        self.assertEqual(self.uses(automation(**self.script(code, 'node'))), [('script', 'script', 'address', OLD)])

    def test_only_a_fallback_of_the_configured_variable_is_overridden(self):
        env = {'TOKEN': 'x', 'CORE': LIVE}
        for interpreter, line in (
                ('python3', f'send("{OLD}", token=os.environ["TOKEN"])'), ('python3', f'send(os.environ["TOKEN"], "{OLD}")'),
                ('node', f'send(process.env.TOKEN, "{OLD}")'), ('node', f'process.env.TOKEN && send("{OLD}")'),
                ('bash', f'TOKEN="$TOKEN" send --thread {OLD}'), ('bash', f'CORE={OLD}'),
                ('node', f'const a = process.env.CORE || "{LIVE}", b = "{OLD}"')):
            with self.subTest(line=line):
                self.assertEqual(self.uses(automation(env=env, **self.script(line + '\n', interpreter))),
                                 [('script', 'script', 'address', OLD)])
        for interpreter, line in (
                ('node', f"const t = process.env.CORE ?? '{OLD}'"), ('node', f'const t = process.env["CORE"] || "{OLD}"'),
                ('python3', f'T = os.environ.get("CORE", "{OLD}")'), ('python3', f"T = os.getenv('CORE') or '{OLD}'"),
                ('bash', f'T="${{CORE:-{OLD}}}"'), ('bash', f'S=${{CORE:=/data/thread-storage/{OLD}/x}}')):
            with self.subTest(line=line):
                self.assertEqual(self.uses(automation(env=env, **self.script(line + '\n', interpreter))), [])

    def test_only_a_real_environment_read_makes_a_fallback_overridden(self):
        for interpreter, line in (
                ('python3', f'T = config.get("CORE", "{OLD}")'), ('python3', f"T = config.get('CORE') or '{OLD}'"),
                ('python3', f'T = self.environ.get("CORE", "{OLD}")'), ('python3', f'T = env["CORE"] or "{OLD}"'),
                ('node', f'const t = settings.env.CORE || "{OLD}"'), ('node', f"const t = map.get('CORE') ?? '{OLD}'")):
            with self.subTest(line=line):
                self.assertEqual(self.uses(automation(env={'CORE': LIVE}, **self.script(line + '\n', interpreter))),
                                 [('script', 'script', 'address', OLD)])
        for line in (f'T = environ.get("CORE", "{OLD}")', f'T = getenv("CORE", "{OLD}")',
                     f'T = os.environ["CORE"] or "{OLD}"'):
            with self.subTest(line=line):
                self.assertEqual(self.uses(automation(env={'CORE': LIVE}, **self.script(line + '\n'))), [])

    def test_id_as_a_directory_label_outside_thread_storage_is_not_a_binding(self):
        self.assertEqual(self.uses(automation(env={'STATE': f'/data/monitor/{OLD}'})), [])
        self.assertEqual(self.uses(automation(env={'URL': f'https://bb.invalid/api/threads/{OLD}/messages'})),
                         [('env', 'URL', 'address', OLD)])

    def test_prompt_source_mention_is_weaker_than_an_address(self):
        for prompt in (f'Read {OLD} first.', f'Deploy the branches (see {OLD}/plan.md).', f'Прочитай итог {OLD}.',
                       f'Источник: {OLD}', f'Run bb thread show {OLD} --json'):
            with self.subTest(prompt=prompt):
                self.assertEqual(self.uses(automation(prompt=prompt)), [('prompt', 'prompt', 'reference', OLD)])
        for prompt in (f'Read the plan, then send it to {OLD}.', f'Прочитай план и передай {OLD}.', f'Work in {OLD}'):
            with self.subTest(prompt=prompt):
                self.assertEqual(self.uses(automation(prompt=prompt)), [('prompt', 'prompt', 'address', OLD)])

    def test_roles_need_the_permanent_list_and_a_live_thread(self):
        bb = FakeBB(automation())
        bb.threads['thr_live000002'] = None
        bb.roles = {LIVE: 'conductor', 'thr_live000002': 'orchestrator', OLD: 'orchestrator'}
        bb.permanent = [LIVE]
        self.assertEqual(self.scan(bb)['parts']['roles']['records'],
                         [dict(thread='thr_live000002', role='orchestrator')])

    def test_constant_failure_needs_twenty_runs_and_ninety_percent(self):
        for failed, other, expected in ((18, 2, 1), (17, 3, 0), (19, 0, 0), (90, 10, 1)):
            with self.subTest(failed=failed, other=other):
                bb = FakeBB(automation(runs=500, last='failed'))
                bb.history['auto_example'] = ['running'] + ['failed'] * failed + ['skipped'] * other
                records = self.scan(bb)['parts']['failing']['records']
                self.assertEqual(len(records), expected)
        self.assertEqual(records, [dict(automation='auto_example', failed=90, total=100)])

    def test_history_is_read_only_for_candidates_and_already_open_findings(self):
        bb = FakeBB(automation('auto_ok', runs=500), automation('auto_new', runs=5, last='failed'))
        bb.history['auto_ok'] = ['succeeded'] + ['failed'] * 99
        self.scan(bb)
        self.assertFalse(any(c[:2] == ['automation', 'runs'] for c in bb.calls))
        cache = dict(parts=dict(failing=dict(at=1, records=[dict(automation='auto_ok', failed=99, total=100)])))
        self.assertEqual(self.scan(bb, cache)['parts']['failing']['records'],
                         [dict(automation='auto_ok', failed=99, total=100)])


class RemovalEstimateTests(ScanCase):
    def removal(self, **settings):
        bb = FakeBB(automation(env={'STATE': f'/data/thread-storage/{OLD}/state'}))
        bb.settings.update(settings)
        if settings.get('unavailable'):
            bb.fail = {'plugin config'}
        cache = self.scan(bb)
        finding, = b.findings(cache, 'host').values()
        return cache['parts']['bindings']['records'][0]['removal'], finding['summary']

    def test_estimated_date_uses_the_configured_retention(self):
        value, text = self.removal()
        self.assertEqual(value, NOW + 10 * DAY)
        self.assertIn('2027-01-25 08:00 UTC at the earliest, unless the thread is marked permanent', text)

    def test_pin_prefix_in_the_title_protects_the_files(self):
        bb = FakeBB(automation(env={'STATE': f'/data/thread-storage/{OLD}/state'}))
        bb.titles[OLD] = '\U0001f4cc PRIVATE TITLE'
        cache = self.scan(bb)
        self.assertEqual(cache['parts']['bindings']['records'][0]['removal'], 'protected')
        self.assertNotIn('PRIVATE', json.dumps(cache))

    def test_unknown_or_disabled_cleanup_never_invents_a_date(self):
        for expected, words, settings in (
                ('unknown', 'date is unknown', dict(unavailable=True)),
                ('unknown', 'date is unknown', dict(clearArchivedFilesAfterDays='soon')),
                ('off', 'cleanup is off', dict(enableArchivedFileCleanup=False)),
                ('off', 'cleanup is off', dict(dryRun=True)),
                ('protected', 'protected', dict(keepThreadIds=json.dumps([OLD])))):
            with self.subTest(settings=settings):
                value, text = self.removal(**settings)
                self.assertEqual(value, expected)
                self.assertIn(words, text)


class SourceBlipTests(ScanCase):
    def broken_state(self):
        bb = FakeBB(automation(targetThreadId=OLD, runs=500, last='failed'),
                    automation('auto_script', **self.script(f'T = "{OTHER}"\n')))
        bb.roles, bb.history['auto_example'] = {LIVE: 'conductor'}, ['failed'] * 30
        return bb

    def test_unavailable_reads_keep_previous_records_and_add_none(self):
        bb = self.broken_state()
        first = self.scan(bb)
        self.assertEqual({k: len(v['records']) for k, v in first['parts'].items()},
                         dict(bindings=2, roles=1, failing=1))
        self.assertEqual(first['notChecked'], [])
        for broken, held in (('plugin rpc', {'bindings', 'failing'}), ('thread list', {'bindings', 'roles'}),
                             ('oxi-thread-list', {'roles'}), ('auto-archive', {'roles'}),
                             ('automation runs', {'failing'})):
            with self.subTest(broken=broken):
                bb.fail = {broken}
                again = self.scan(bb, first, NOW + 1)
                for part in held:
                    self.assertEqual(again['parts'][part]['records'], first['parts'][part]['records'])
                self.assertIn(f'bb {broken}: exit 1', again['notChecked'])
                fresh = self.scan(bb)
                for part in held:
                    self.assertEqual(fresh['parts'].get(part, dict(records=[]))['records'], [])

    def test_empty_or_malformed_inventory_is_not_a_recovery(self):
        bb = self.broken_state()
        first = self.scan(bb)
        for reply in ([], [dict(automation=None)], None):
            bb.automations = reply
            self.assertEqual(self.scan(bb, first)['parts']['bindings'], first['parts']['bindings'])

    def test_disabling_every_automation_clears_their_records(self):
        bb = self.broken_state()
        first = self.scan(bb)
        for entry in bb.automations:
            entry['automation']['enabled'] = False
        again = self.scan(bb, first)
        self.assertEqual((again['parts']['bindings']['records'], again['parts']['failing']['records']), ([], []))
        self.assertEqual(again['parts']['roles']['records'], first['parts']['roles']['records'])
        self.assertEqual(again['notChecked'], [])

    def test_unconfirmed_role_thread_keeps_only_its_previous_record(self):
        bb = self.broken_state()
        bb.roles['thr_live000002'] = 'orchestrator'
        first = self.scan(bb)
        self.assertEqual([r['thread'] for r in first['parts']['roles']['records']], [LIVE])
        del bb.threads[LIVE]
        bb.fail = {'thread show'}
        self.assertEqual(self.scan(bb, first)['parts']['roles']['records'], first['parts']['roles']['records'])
        bb.permanent = [LIVE]
        self.assertEqual(self.scan(bb, first)['parts']['roles']['records'], [])
        bb.permanent, bb.fail = [], set()
        self.assertEqual(self.scan(bb, first)['parts']['roles']['records'], [])

    def test_unverified_thread_keeps_its_finding_after_moving_to_another_field(self):
        bb = FakeBB(automation(workingDirectory=f'/data/thread-storage/{OLD}/x'), automation('auto_other'))
        first = self.scan(bb)
        removal = first['parts']['bindings']['records'][0]['removal']
        del bb.threads[OLD]
        bb.fail = {'thread show'}
        for moved in (automation(env={'STATE': f'/data/thread-storage/{OLD}/x'}),
                      automation('auto_other', env={'STATE': f'/data/thread-storage/{OLD}/x'})):
            with self.subTest(automation=moved['automation']['id']):
                bb.automations = [moved]
                again = self.scan(bb, first)['parts']['bindings']
                self.assertEqual(again['records'], [dict(
                    automation=moved['automation']['id'], where='env', field='STATE', use='storage', thread=OLD,
                    status='archived', removal=removal)])
                self.assertTrue(again['complete'])
        bb.automations = [automation(targetThreadId=OLD)]
        record, = self.scan(bb, first)['parts']['bindings']['records']
        self.assertEqual((record['use'], record['status'], 'removal' in record), ('address', 'archived', False))
        # A source mention is not promoted to an address before the thread is verified.
        mention = [dict(first['parts']['bindings']['records'][0], use='reference')]
        weak = dict(first, parts=dict(bindings=dict(at=NOW, records=mention, complete=True)))
        self.assertEqual([r['use'] for r in self.scan(bb, weak)['parts']['bindings']['records']], ['reference'])
        # A thread without an earlier finding stays unknown, and a removed binding is gone.
        self.assertEqual(self.scan(bb)['parts']['bindings']['records'], [])
        bb.automations = [automation(targetThreadId=LIVE)]
        self.assertEqual(self.scan(bb, first)['parts']['bindings']['records'], [])

    def test_unreadable_script_holds_only_its_own_records(self):
        bb = self.broken_state()
        first = self.scan(bb)
        Path(bb.automations[1]['automation']['execution']['storedScriptPath']).unlink()
        bb.automations[0]['automation']['execution'].pop('targetThreadId')
        again = self.scan(bb, first)
        self.assertEqual([r['automation'] for r in again['parts']['bindings']['records']], ['auto_script'])
        self.assertIn('script: unreadable', again['notChecked'])

    def test_deadline_stops_reads_without_dropping_records(self):
        bb = self.broken_state()
        first = self.scan(bb)
        calls = len(bb.calls)
        again = b.scan('bb', first, NOW, run=bb, budget=0)
        self.assertEqual(again['parts'], first['parts'])
        self.assertEqual(len(bb.calls), calls)
        self.assertTrue(again['notChecked'])


class FindingTests(ScanCase):
    def test_one_finding_per_cause_with_storage_first(self):
        bb = FakeBB(automation('auto_a', targetThreadId=OLD),
                    automation('auto_b', env={'STATE': f'/data/thread-storage/{OLD}/s', 'NOTIFY': OLD}),
                    automation('auto_c', prompt=f'Read {OLD}.'), automation('auto_d', prompt=f'Read {OTHER}.'))
        bb.roles = {LIVE: 'conductor'}
        found = list(b.findings(self.scan(bb), 'host').values())
        self.assertEqual([(f['identity'], f['level']) for f in found],
                         [(f'binding:thread:{OLD}', 'storage'), ('binding:roles', 'role'),
                          (f'binding:reference:{OTHER}', 'reference')])
        for part in ('auto_a (target targetThreadId)', 'auto_b (env NOTIFY)', 'auto_b (env STATE, storage)'):
            self.assertIn(part, found[0]['summary'])
        self.assertTrue(all(f['kind'] == 'binding' for f in found))

    def test_long_lists_stay_within_the_card_limit(self):
        bb = FakeBB(*(automation(f'auto_{i:04}', env={'V' * 64: OLD}) for i in range(300)))
        config = dict(host='host', hosts=['host'], sourceId='a', name='A', owner='o', staleAfterMs=60000)
        payload, _ = snapshot(config, b.findings(self.scan(bb), 'host'), {}, NOW)
        self.assertLessEqual(len(payload['tasks'][0]['description']), 2000)
        self.assertIn('more)', payload['tasks'][0]['description'])


class AuditCycleTests(ScanCase):
    def setUp(self):
        super().setUp()
        self.config = self.root / 'inventory.json'
        self.settings = dict(host='host', hosts=['host'], sourceId='audit', name='Inventory', owner='Operator',
                             staleAfterMs=60000, registry=[], bindingAudit=True)
        self.bb = FakeBB(automation(targetThreadId=OLD, prompt=f'SECRET PROMPT, see {OTHER}',
                                    env={'TOKEN': 'SECRET VALUE', 'NOTIFY': OLD}))
        self.now, self.published = NOW, []

    def cycle(self, *flags):
        self.config.write_text(json.dumps(self.settings))
        def rpc(argv, **_):
            if 'catalog_list' in argv:
                return subprocess.CompletedProcess(argv, 0, '{"sources":[],"tasks":[]}')
            self.assertIn('catalog_publish', argv)
            self.published.append(json.loads(Path(argv[argv.index('--input-file') + 1]).read_text()))
            return subprocess.CompletedProcess(argv, 0, '{"ok":true}')
        stdout = io.StringIO()
        inventory = dict(coverage=[dict(scheduler='systemd', scope='user', ok=True)], observations=[])
        with patch('sys.argv', ['audit', '--config', str(self.config), *(flags or ['--publish'])]), \
                patch('catalog_audit.discover', return_value=inventory), \
                patch('catalog_audit.subprocess.run', side_effect=rpc), \
                patch('catalog_audit.time.time', side_effect=lambda: self.now / 1000), \
                patch.object(b, 'command', side_effect=self.bb), contextlib.redirect_stdout(stdout):
            self.assertEqual(catalog_audit.main(), 0)
        return json.loads(stdout.getvalue())

    def cards(self):
        return {t['name'].split(' · ')[2]: t['state'] for t in self.published[-1]['tasks'] if ' · binding · ' in t['name']}

    def test_disabled_by_default(self):
        self.settings.pop('bindingAudit')
        self.assertNotIn('bindings', self.cycle())
        self.assertEqual((self.bb.calls, self.cards()), ([], {}))

    def test_settings_are_validated(self):
        for bad in (dict(bindingAudit='yes'), dict(bindingIntervalMs=60_000), dict(bindingIntervalMs=True)):
            with self.subTest(bad=bad):
                saved, self.settings = self.settings, dict(self.settings, **bad)
                with self.assertRaisesRegex(ValueError, 'binding'):
                    self.cycle()
                self.settings = saved

    def test_reads_happen_at_most_hourly_and_cards_stay_between_them(self):
        report = self.cycle()
        self.assertEqual(report['bindings'], dict(status='checked', findings=2, notChecked=[]))
        self.assertEqual(self.cards(), dict(address='blocked', reference='active'))
        calls = len(self.bb.calls)
        for minutes in (5, 59):
            self.now = NOW + minutes * 60_000
            self.assertEqual(self.cycle()['bindings']['status'], 'cached')
            self.assertEqual(self.cards(), dict(address='blocked', reference='active'))
        self.assertEqual(len(self.bb.calls), calls)
        self.now = NOW + 61 * 60_000
        self.cycle()
        self.assertGreater(len(self.bb.calls), calls)
        # Only the real defect enters history, once; the source mention never does.
        self.assertEqual([r['status'] for p in self.published for r in p['runs']], ['failed'])

    def test_blip_neither_closes_nor_opens_cards_and_real_fix_closes_once(self):
        self.cycle()
        self.now += 3_600_000
        self.bb.fail = {'plugin rpc'}
        self.assertEqual(self.cycle()['bindings'], dict(
            status='partial', findings=2, notChecked=['bb plugin rpc: exit 1']))
        self.assertEqual(self.cards(), dict(address='blocked', reference='active'))
        self.assertEqual(self.published[-1]['runs'], [])
        self.now += 3_600_000
        self.bb.fail, self.bb.automations = set(), [automation(targetThreadId=LIVE)]
        self.cycle()
        self.assertEqual([r['status'] for r in self.published[-1]['runs']], ['succeeded'])
        self.assertEqual(self.cards(), {})

    def test_lost_cache_during_an_outage_does_not_recover_open_cards(self):
        self.cycle()
        cache = self.config.with_name('binding-cache.json')
        self.assertEqual(cache.stat().st_mode & 0o777, 0o600)
        for damage in ('{broken', '[]', '{"attemptedAt": 1, "parts": {"bindings": {"records": "x"}}}'):
            cache.write_text(damage)
            self.now += 3_600_000
            self.bb.fail = {'plugin rpc', 'thread list'}
            self.cycle()
            self.assertEqual(self.cards(), dict(address='blocked', reference='active'))
            self.assertEqual(self.published[-1]['runs'], [])

    def test_moved_binding_of_an_unverified_thread_keeps_its_card_open(self):
        self.cycle()
        self.now += 3_600_000
        del self.bb.threads[OLD]
        self.bb.fail, self.bb.automations = {'thread show'}, [automation(env={'NEW_PLACE': OLD})]
        self.assertEqual(self.cycle()['bindings']['status'], 'partial')
        self.assertEqual((self.cards(), self.published[-1]['runs']), (dict(address='blocked'), []))

    def lose_cache(self):
        self.config.with_name('binding-cache.json').unlink()
        self.now += 3_600_000

    def test_lost_cache_and_partial_read_hold_cards_until_a_complete_read(self):
        script = self.script(f'T = "{OTHER}"\n')
        self.bb.automations = [automation(targetThreadId=OLD), automation('auto_script', **script)]
        self.bb.roles = {LIVE: 'conductor'}
        self.cycle()
        before = len(self.published[-1]['tasks'])
        self.assertEqual(before, 3)
        path = Path(script['storedScriptPath'])
        for breakage in ('threads', 'script'):
            with self.subTest(breakage=breakage):
                self.lose_cache()
                saved, content = dict(self.bb.threads), path.read_text()
                if breakage == 'threads':
                    self.bb.threads, self.bb.fail = {OTHER: NOW}, {'thread show'}
                else:
                    path.unlink()
                for _ in range(2):  # The next hourly read is incomplete as well.
                    self.assertEqual(self.cycle()['bindings']['status'], 'partial')
                    self.assertEqual(self.published[-1]['runs'], [])
                    self.assertEqual([t['state'] for t in self.published[-1]['tasks']], ['blocked'] * before)
                    self.now += 3_600_000
                self.bb.threads, self.bb.fail = saved, set()
                path.write_text(content)
                self.cycle()
        self.bb.automations = [automation(targetThreadId=LIVE)]
        self.now += 3_600_000
        self.cycle()
        self.assertEqual([r['status'] for r in self.published[-1]['runs']], ['succeeded'] * 2)

    def test_lost_cache_does_not_recover_a_failing_automation(self):
        self.bb.automations = [automation(runs=500, last='failed')]
        self.bb.history['auto_example'] = ['failed'] * 100
        self.cycle()
        self.assertEqual(self.cards(), dict(failing='blocked'))
        self.lose_cache()
        self.bb.automations = [automation(runs=501, last='succeeded')]
        self.bb.history['auto_example'] = ['succeeded'] + ['failed'] * 99
        self.cycle()
        self.assertEqual((self.cards(), self.published[-1]['runs']), (dict(failing='blocked'), []))
        self.lose_cache()
        self.bb.fail = {'automation runs'}
        self.cycle()
        self.assertEqual((self.cards(), self.published[-1]['runs']), (dict(failing='blocked'), []))

    def test_switching_off_withdraws_cards_without_a_recovery_event(self):
        self.cycle()
        self.settings['bindingAudit'] = False
        self.cycle()
        self.assertEqual((self.cards(), self.published[-1]['runs']), ({}, []))

    def test_unexpected_error_in_the_optional_check_keeps_the_audit_and_cards(self):
        self.cycle()
        self.now += 3_600_000
        with patch.object(b, 'scan', side_effect=KeyError('SECRET')):
            report = self.cycle()
        self.assertEqual(report['bindings'], dict(
            status='partial', findings=2, notChecked=['binding check: internal error']))
        self.assertEqual((self.cards(), self.published[-1]['runs']), (dict(address='blocked', reference='active'), []))

    def test_dry_run_writes_nothing(self):
        self.assertTrue(self.cycle('--config', str(self.config))['tasks'])
        self.assertEqual([p.name for p in self.root.iterdir()], ['inventory.json'])

    def test_no_private_text_reaches_snapshot_cache_or_state(self):
        self.cycle()
        text = json.dumps(self.published) + ''.join(
            p.read_text() for p in self.root.iterdir() if p != self.config)
        self.assertIn('NOTIFY', text)
        for private in ('SECRET', 'PRIVATE', 'TOKEN', 'proj_example'):
            self.assertNotIn(private, text)


if __name__ == '__main__':
    unittest.main()
