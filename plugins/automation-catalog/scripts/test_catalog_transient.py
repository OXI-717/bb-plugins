"""One-off classification needs positive systemd evidence, never a name prefix."""
import copy
import tempfile
import unittest

from catalog_inventory import discover, systemd_execution
from catalog_compliance import evaluate, snapshot


def metadata(**changes):
    return {**dict(Id='sample.service', LoadState='loaded', Transient='yes', Restart='no',
                TriggeredBy='', InvocationID='a' * 32, ActiveState='failed', Result='exit-code',
                ExecMainCode='1', ExecMainStatus='70',
                ExecMainStartTimestamp='Thu 2026-11-19 01:00:00 UTC',
                ExecMainExitTimestamp='Thu 2026-11-19 01:00:02 UTC'), **changes}


def row(data=None):
    return dict(scheduler='systemd', scope='system', unit='sample.service', systemd=data or metadata())


class TransientTests(unittest.TestCase):
    def setUp(self):
        self.config = dict(host='worker', hosts=['worker'], registry=[], exclusions=[], sources=[],
                           staleAfterMs=60000, sourceId='coverage', name='Inventory', owner='operator')
        self.inventory = dict(observedAt=1000, coverage=[dict(scheduler='systemd', scope='system', ok=True)],
                              observations=[row()])

    def evaluate(self):
        return evaluate(self.config, {'worker': self.inventory}, {}, 1000)

    def transient_exclusion(self, **changes):
        return dict(host='worker', scheduler='systemd', scope='system',
                    prefixes=['sample.'], reason='Ephemeral test jobs', transientOnly=True) | changes

    def test_matching_transient_exclusion_suppresses_execution(self):
        for selector in (dict(prefixes=['sample.']), dict(prefixes=[], units=['sample.service'])):
            with self.subTest(selector=selector):
                self.config['exclusions'] = [self.transient_exclusion(**selector)]
                findings = self.evaluate()
                result, state = snapshot(self.config, findings, {}, 1000)
                self.assertEqual(findings, {})
                self.assertEqual(result['tasks'], [])
                self.assertEqual(result['runs'], [])
                self.assertEqual(state, {})

    def test_transient_exclusion_requires_positive_evidence(self):
        self.config['exclusions'] = [self.transient_exclusion()]
        observations = [row(metadata(**changes)) for changes in (
            dict(Transient='no'), dict(Restart='always'), dict(TriggeredBy='sample.timer'),
            dict(InvocationID=''), dict(LoadState='not-found'),
        )]
        missing = row()
        del missing['systemd']
        for observation in [*observations, missing]:
            with self.subTest(observation=observation):
                self.inventory['observations'] = [observation]
                self.assertEqual([f['kind'] for f in self.evaluate().values()], ['unregistered'])

    def test_malformed_transient_flag_does_not_become_an_ordinary_exclusion(self):
        self.config['exclusions'] = [self.transient_exclusion(transientOnly='true')]
        self.inventory['observations'] = [row(metadata(Transient='no'))]
        self.assertEqual([f['kind'] for f in self.evaluate().values()], ['unregistered'])

    def test_transient_exclusion_does_not_resolve_unregistered_during_coverage_loss(self):
        self.inventory['observations'] = [row(metadata(Transient='no'))]
        _, previous = snapshot(self.config, self.evaluate(), {}, 1000)
        self.config['exclusions'] = [self.transient_exclusion()]
        findings = evaluate(self.config, {}, {}, 1001)
        result, state = snapshot(self.config, findings, previous, 1001)
        self.assertEqual([r['status'] for r in result['runs']], ['failed'])
        self.assertTrue(all(state[key]['active'] for key in previous))

    def test_nonmatching_and_ordinary_exclusions_keep_execution_evidence(self):
        for rule in (self.transient_exclusion(prefixes=['other-']),
                     self.transient_exclusion(transientOnly=False)):
            with self.subTest(rule=rule):
                self.config['exclusions'] = [rule]
                findings = self.evaluate()
                self.assertEqual([f['kind'] for f in findings.values()], ['execution'])
                result, state = snapshot(self.config, findings, {}, 1000)
                retained, _ = snapshot(self.config, {}, state, 1001)
                self.assertEqual([r['exitCode'] for r in result['runs']], [70])
                self.assertEqual(retained['tasks'][0]['state'], 'failed')
                self.assertEqual(retained['runs'], [])

    def test_saved_execution_is_removed_without_publishing_runs(self):
        for budget in (0, 1):
            with self.subTest(budget=budget):
                self.config.update(exclusions=[], maxEventsPerCycle=budget)
                _, previous = snapshot(self.config, self.evaluate(), {}, 1000)
                original = copy.deepcopy(previous)
                self.config.update(exclusions=[self.transient_exclusion()], maxEventsPerCycle=1)
                result, state = snapshot(self.config, {}, previous, 1001)
                self.assertEqual(result['tasks'], [])
                self.assertEqual(result['runs'], [])
                self.assertEqual(state, {})
                self.assertEqual(previous, original)

    def test_saved_execution_does_not_hide_new_unregistered_finding(self):
        self.config['maxEventsPerCycle'] = 0
        _, previous = snapshot(self.config, self.evaluate(), {}, 1000)
        self.config.update(exclusions=[self.transient_exclusion()], maxEventsPerCycle=1)
        del self.inventory['observations'][0]['systemd']
        result, state = snapshot(self.config, self.evaluate(), previous, 1001)
        self.assertEqual(result['tasks'][0]['scheduler'], 'inventory-audit')
        self.assertEqual([r['exitCode'] for r in result['runs']], [1])
        self.assertEqual(next(iter(state.values()))['finding']['kind'], 'unregistered')
        self.assertFalse(next(iter(state.values())).get('executionEvidence'))

    def test_saved_execution_overflow_survives_exclusion(self):
        first, previous = snapshot(self.config, self.evaluate(), {}, 1000)
        key = first['tasks'][0]['id']
        previous[key]['executionOverflow'] = True
        self.config['exclusions'] = [self.transient_exclusion()]
        result, state = snapshot(self.config, self.evaluate(), previous, 1001)
        self.assertEqual(result['tasks'][0]['state'], 'blocked')
        self.assertIn('overflow', result['tasks'][0]['description'].lower())
        self.assertTrue(state[key]['executionOverflow'])
        self.assertEqual(result['runs'], [])

    def test_registry_takes_precedence_over_transient_exclusion(self):
        first, previous = snapshot(self.config, self.evaluate(), {}, 1000)
        self.config['exclusions'] = [self.transient_exclusion()]
        for expected in (False, True):
            with self.subTest(expected=expected):
                self.config['registry'] = [dict(host='worker', scheduler='systemd', scope='system',
                                                unit='sample.service', expectedPresent=expected)]
                self.inventory['observations'] = [row()]
                findings = self.evaluate()
                self.assertEqual([f['kind'] for f in findings.values()], ['noncompliant'])
                self.inventory['observations'] = []
                findings = self.evaluate()
                self.assertEqual([f['kind'] for f in findings.values()], ['missing-required'] if expected else [])
                result, state = snapshot(self.config, findings, previous, 1001)
                self.assertIn(first['tasks'][0]['id'], state)
                self.assertTrue(any(t['scheduler'] == 'systemd' for t in result['tasks']))

    def test_invalid_transient_exclusion_preserves_execution(self):
        rules = [self.transient_exclusion(**changes) for changes in (
            dict(reason='   '), dict(host='other'), dict(scope='user'), dict(scheduler='cron'),
            dict(prefixes=[]), dict(prefixes=['']), dict(prefixes='sample.'),
        )]
        missing_reason = self.transient_exclusion()
        del missing_reason['reason']
        for rule in [*rules, missing_reason]:
            with self.subTest(rule=rule):
                self.config['exclusions'] = []
                _, previous = snapshot(self.config, self.evaluate(), {}, 1000)
                self.config['exclusions'] = [rule]
                self.assertEqual([f['kind'] for f in self.evaluate().values()], ['execution'])
                result, state = snapshot(self.config, {}, previous, 1001)
                self.assertEqual(result['tasks'][0]['state'], 'failed')
                self.assertEqual(set(state), set(previous))

    def test_metadata_allowlist_and_command_bound(self):
        calls = []
        def run(argv):
            calls.append(argv)
            if 'show' in argv:
                return '\n'.join(k+'='+v for k,v in {**metadata(), 'Environment':'PRIVATE', 'ExecStart':'PRIVATE'}.items())
            if 'list-unit-files' in argv:
                return 'sample@.service disabled disabled\n'
            if argv[0] == 'systemctl':
                return 'sample.service loaded failed failed\n'
            return ''
        with tempfile.TemporaryDirectory() as root:
            result = discover(run, system='Linux', etc=root)
        observed = [r for r in result['observations'] if r['scheduler']=='systemd' and r['unit']=='sample.service']
        self.assertEqual(len(observed), 2)
        self.assertTrue(all(systemd_execution(r)['exitCode']==70 for r in observed))
        self.assertNotIn('PRIVATE', str(result))
        self.assertTrue(all(len(c)<75 for c in calls))
        self.assertTrue(all('sample@.service' not in c for c in calls if 'show' in c))

    def test_legacy_missing_or_unsafe_properties_still_unregistered(self):
        original = metadata()
        for key,value in [('Transient','no'), ('Restart','always'), ('TriggeredBy','sample.timer'),
                          ('InvocationID',''), ('Id','foreign.service'), ('LoadState','not-found'),
                          ('ExecMainStartTimestamp','')]:
            for data in ({**original,key:value}, {k:v for k,v in original.items() if k!=key}):
                with self.subTest(key=key,data=data):
                    self.inventory['observations']=[row(data)]
                    self.assertEqual(next(iter(self.evaluate().values()))['kind'],'unregistered')
        self.inventory['observations']=[dict(scheduler='systemd',scope='system',unit='one-off-looking.service')]
        self.assertEqual(next(iter(self.evaluate().values()))['kind'],'unregistered')

    def test_metadata_budget_expiry_keeps_unclassified_identities(self):
        from unittest.mock import patch
        from catalog_inventory import systemd_metadata
        calls=[]
        with patch('catalog_inventory.time.monotonic', return_value=10):
            data=systemd_metadata(lambda argv:calls.append(argv), ['systemctl'], ['sample.service'], deadline=9)
        self.assertEqual(data,{})
        self.assertEqual(calls,[])

    def test_failed_metadata_read_preserves_identity_and_coverage(self):
        def run(argv):
            if 'show' in argv:raise RuntimeError('denied')
            return 'sample.service loaded failed failed\n' if argv[0]=='systemctl' else ''
        with tempfile.TemporaryDirectory() as root:
            result=discover(run,system='Linux',etc=root)
        self.assertTrue(all('systemd' not in r for r in result['observations']))
        self.assertEqual(len([r for r in result['observations'] if r['scheduler']=='systemd']),2)

    def test_existing_key_no_exclusion_no_fake_success(self):
        legacy=copy.deepcopy(self.inventory)
        legacy['observations'][0].pop('systemd')
        findings=evaluate(self.config,{'worker':legacy},{},1000)
        _,previous=snapshot(self.config,findings,{},1000)
        current=self.evaluate()
        self.assertEqual(set(current),set(findings))
        snap,state=snapshot(self.config,current,previous,1001)
        task=snap['tasks'][0];run=snap['runs'][0]
        self.assertEqual(task['state'],'failed')
        self.assertEqual(task['scheduleKind'],'once')
        self.assertEqual(task['executionId'],run['id'])
        self.assertEqual(run['exitCode'],70)
        self.assertEqual(run['status'],'failed')
        self.assertLess(run['startedAt'],run['finishedAt'])
        self.assertNotEqual(run['startedAt'],1001)
        repeated,_=snapshot(self.config,current,state,1002)
        self.assertEqual(repeated['runs'],[])
        missing,_=snapshot(self.config,{},state,1003)
        self.assertEqual(missing['tasks'][0]['state'],'failed')
        self.assertEqual(missing['runs'],[])
        self.assertIn('Retained evidence',missing['tasks'][0]['description'])

    def test_zero_unknown_signal_and_new_invocation(self):
        for changes,expected in [({'ExecMainStatus':'0','Result':'success','ActiveState':'inactive'},'succeeded'),
                                 ({'ExecMainExitTimestamp':'','ActiveState':'inactive'},'unknown'),
                                 ({'ExecMainStatus':'0','Result':'','ActiveState':'inactive'},'unknown'),
                                 ({'ExecMainExitTimestamp':'','ActiveState':'active'},'running'),
                                 ({'ExecMainCode':'2','ExecMainStatus':'15','Result':'signal'},'failed')]:
            actual=systemd_execution(row({**metadata(),**changes}))
            self.assertEqual(actual['status'],expected)
        snap,state=snapshot(self.config,self.evaluate(),{},1000)
        self.inventory['observations'][0]['systemd']['InvocationID']='b'*32
        second,_=snapshot(self.config,self.evaluate(),state,1001)
        self.assertNotEqual(snap['runs'][0]['id'],second['runs'][0]['id'])

    def test_registry_and_required_presence_still_apply(self):
        self.config['registry']=[dict(host='worker',scheduler='systemd',scope='system',unit='sample.service')]
        self.assertEqual(next(iter(self.evaluate().values()))['kind'],'noncompliant')

    def test_running_disappearance_preserves_history_but_current_state_unknown(self):
        self.inventory['observations'][0]['systemd'].update(ExecMainExitTimestamp='', ActiveState='active')
        first,state=snapshot(self.config,self.evaluate(),{},1000)
        later,_=snapshot(self.config,{},state,1001)
        self.assertEqual(first['runs'][0]['status'],'running')
        self.assertEqual(later['tasks'][0]['state'],'unknown')
        self.assertEqual(later['tasks'][0]['executionId'],first['tasks'][0]['executionId'])
        self.assertEqual(later['runs'],[])

    def test_delayed_terminal_survives_disappearance_new_and_previously_running(self):
        for prior_running in (False,True):
            state={}
            if prior_running:
                self.inventory['observations'][0]['systemd'].update(ExecMainExitTimestamp='',ActiveState='active')
                _,state=snapshot(self.config,self.evaluate(),{},999)
            self.inventory['observations'][0]['systemd']=metadata()
            self.config['maxEventsPerCycle']=0
            first,state=snapshot(self.config,self.evaluate(),state,1000)
            self.assertEqual(first['runs'],[])
            self.assertEqual(len(state),1)
            self.config['maxEventsPerCycle']=1
            later,state=snapshot(self.config,{},state,1001)
            self.assertEqual(len(later['tasks']),1)
            self.assertEqual(later['runs'][0]['status'],'failed')
            self.assertEqual(later['runs'][0]['exitCode'],70)
            repeated,_=snapshot(self.config,{},state,1002)
            self.assertEqual(repeated['runs'],[])

    def test_metadata_loss_retains_classification_and_terminal_binding(self):
        first,state=snapshot(self.config,self.evaluate(),{},1000)
        self.inventory['observations'][0].pop('systemd')
        later,_=snapshot(self.config,self.evaluate(),state,1001)
        self.assertEqual(later['tasks'][0]['scheduler'],'systemd')
        self.assertEqual(later['tasks'][0]['executionId'],first['tasks'][0]['executionId'])
        self.assertEqual(later['tasks'][0]['state'],'failed')
        self.assertEqual(later['runs'],[])
        self.assertIn('unconfirmed',later['tasks'][0]['description'])
        # Fresh positive evidence of a persistent service invalidates the new classification.
        self.inventory['observations'][0]['systemd']={**metadata(),'Transient':'no'}
        persistent,_=snapshot(self.config,self.evaluate(),state,1001)
        self.assertEqual(persistent['tasks'][0]['scheduler'],'inventory-audit')
        # Newly required jobs still pass through registry validation.
        self.inventory['observations'][0].pop('systemd')
        self.config['registry']=[dict(host='worker',scheduler='systemd',scope='system',unit='sample.service',expectedPresent=True)]
        required,_=snapshot(self.config,self.evaluate(),state,1001)
        self.assertIn('noncompliant',required['tasks'][0]['name'])

    def test_positive_persistent_evidence_restores_registry_checks(self):
        _,state=snapshot(self.config,self.evaluate(),{},1000)
        self.inventory['observations'][0]['systemd']['Transient']='no'
        later,_=snapshot(self.config,self.evaluate(),state,1001)
        self.assertEqual(later['tasks'][0]['scheduler'],'inventory-audit')
        self.assertEqual(later['tasks'][0]['state'],'blocked')

    def test_pending_invocation_survives_name_reuse_and_persistent_reclassification(self):
        for persistent in (False,True):
            self.inventory['observations'][0]['systemd']=metadata()
            self.config['maxEventsPerCycle']=0
            first,state=snapshot(self.config,self.evaluate(),{},1000)
            if persistent:
                self.inventory['observations'][0]['systemd']['Transient']='no'
            else:
                self.inventory['observations'][0]['systemd'].update(InvocationID='b'*32,ExecMainStatus='0',Result='success',ActiveState='inactive')
            self.config['maxEventsPerCycle']=2
            later,state=snapshot(self.config,self.evaluate(),state,1001)
            a=[r for r in later['runs'] if r['id']=='systemd:'+'a'*32]
            self.assertEqual(len(a),1)
            self.assertEqual(a[0]['exitCode'],70)
            self.assertEqual(a[0]['observedAt'],1000)
            self.assertEqual(a[0]['status'],'failed')
            self.assertEqual(a[0]['taskId'],first['tasks'][0]['id'])
            repeated,_=snapshot(self.config,self.evaluate(),state,1002)
            self.assertFalse(any(r['id']==a[0]['id'] for r in repeated['runs']))

    def test_terminal_same_invocation_cannot_be_downgraded_by_partial_snapshot(self):
        for budget in (0,1):
            self.inventory['observations'][0]['systemd']=metadata()
            self.config['maxEventsPerCycle']=budget
            _,state=snapshot(self.config,self.evaluate(),{},1000)
            self.inventory['observations'][0]['systemd'].update(ExecMainExitTimestamp='',ExecMainStatus='0',Result='success',ActiveState='active')
            self.config['maxEventsPerCycle']=2
            later,_=snapshot(self.config,self.evaluate(),state,1001)
            self.assertEqual(later['tasks'][0]['state'],'failed')
            if budget==0:
                self.assertEqual(later['runs'][0]['exitCode'],70)
            else:
                self.assertEqual(later['runs'],[])

    def test_bounded_pending_evidence_has_visible_overflow(self):
        self.config['maxEventsPerCycle']=0
        state={}
        for i in range(17):
            self.inventory['observations'][0]['systemd']=metadata(InvocationID=f'{i:032x}')
            result,state=snapshot(self.config,self.evaluate(),state,1000+i)
        value=next(iter(state.values()))
        self.assertLessEqual(len(value['executionEvidence']),16)
        self.assertTrue(value['executionOverflow'])
        self.assertEqual(result['tasks'][0]['state'],'blocked')
        self.assertIn('overflow',result['tasks'][0]['description'].lower())
        self.inventory['observations'][0]['systemd']['Transient']='no'
        self.config['maxEventsPerCycle']=100
        _,state=snapshot(self.config,self.evaluate(),state,2000)
        later,_=snapshot(self.config,{},state,2001)
        self.assertEqual(later['tasks'][0]['state'],'blocked')
        self.assertFalse(any(r['status']=='succeeded' for r in later['runs']))

    def test_budget_defers_without_losing_event(self):
        self.config['maxEventsPerCycle']=0
        snap,state=snapshot(self.config,self.evaluate(),{},1000)
        self.assertEqual(snap['runs'],[])
        self.config['maxEventsPerCycle']=1
        snap,_=snapshot(self.config,self.evaluate(),state,1001)
        self.assertEqual(len(snap['runs']),1)


if __name__=='__main__':unittest.main()
