import unittest
from catalog_compliance import REQUIRED, evaluate, snapshot, identity

class ComplianceTests(unittest.TestCase):
    def setUp(self):
        self.cfg = dict(host='sample', hosts=['sample'], registry=[], exclusions=[], sources=['native'],
                        staleAfterMs=60000, sourceId='coverage', name='Inventory', owner='operator', reminderMs=100)
        self.inv = {'sample': dict(observedAt=1000, coverage=[dict(scheduler='systemd',scope='user',ok=True)],
                                  observations=[dict(scheduler='systemd',scope='user',unit='example.service')])}
        self.sources = {'native': dict(lastSuccessAt=1000, staleAfterMs=60000, error=None)}
    def test_unknown_dedup_reminder_and_recovery(self):
        f = evaluate(self.cfg, self.inv, self.sources, 1000)
        self.assertEqual([v['kind'] for v in f.values()], ['unregistered'])
        a, state = snapshot(self.cfg, f, {}, 1000)
        self.assertEqual(len(a['runs']), 1)
        b, state = snapshot(self.cfg, f, state, 1001)
        self.assertEqual(b['runs'], [])
        c, state = snapshot(self.cfg, f, state, 1100)
        self.assertEqual(len(c['runs']), 1)
        d, state = snapshot(self.cfg, {}, state, 1101)
        self.assertEqual(d['runs'][0]['status'], 'succeeded')
        self.assertEqual(d['tasks'][0]['state'], 'paused')
    def test_access_loss_does_not_recover_unknown(self):
        f = evaluate(self.cfg, self.inv, self.sources, 1000)
        _, state = snapshot(self.cfg, f, {}, 1000)
        lost = evaluate(self.cfg, {}, self.sources, 1001)
        snap, _ = snapshot(self.cfg, lost, state, 1001)
        self.assertFalse(any(r['status']=='succeeded' for r in snap['runs']))
        self.assertEqual(len(snap['tasks']),2)
    def test_exclusions_are_scoped_and_reasoned(self):
        self.cfg['exclusions']=[dict(host='other',scheduler='systemd',scope='user',units=['example.service'],reason='vendor')]
        self.assertEqual(len(evaluate(self.cfg,self.inv,self.sources,1000)),1)
        self.cfg['exclusions'][0]['host']='sample'
        self.assertEqual(evaluate(self.cfg,self.inv,self.sources,1000),{})
    def test_registry_missing_metadata_and_failed_source(self):
        self.cfg['registry']=[dict(host='sample',scheduler='systemd',scope='user',unit='example.service')]
        self.sources['native']['error']='unavailable'
        self.assertEqual({f['kind'] for f in evaluate(self.cfg,self.inv,self.sources,1000).values()}, {'coverage','noncompliant'})


class RegressionTests(ComplianceTests):
    def test_recovered_not_reopened_by_lost_coverage(self):
        f=evaluate(self.cfg,self.inv,self.sources,1000)
        _,state=snapshot(self.cfg,f,{},1000)
        _,state=snapshot(self.cfg,{},state,1001)
        lost=evaluate(self.cfg,{},self.sources,1002)
        result,_=snapshot(self.cfg,lost,state,1002)
        recovered=[t for t in result['tasks'] if t['id'] in state]
        self.assertEqual([t['state'] for t in recovered],['paused'])
    def test_empty_coverage_cannot_recover(self):
        f=evaluate(self.cfg,self.inv,self.sources,1000)
        _,state=snapshot(self.cfg,f,{},1000)
        self.inv['sample'].update(coverage=[],observations=[])
        lost=evaluate(self.cfg,self.inv,self.sources,1001)
        result,_=snapshot(self.cfg,lost,state,1001)
        self.assertFalse(any(r['status']=='succeeded' for r in result['runs']))
    def test_expected_scope_missing_is_unknown(self):
        self.cfg['coverageRequirements']={'sample':[dict(scheduler='cron',scope='root')]}
        f=evaluate(self.cfg,self.inv,self.sources,1000)
        self.assertIn('coverage',[v['kind'] for v in f.values()])
    def test_unrelated_scope_does_not_prevent_recovery(self):
        f=evaluate(self.cfg,self.inv,self.sources,1000)
        _,state=snapshot(self.cfg,f,{},1000)
        self.inv['sample']['observations']=[]
        self.inv['sample']['coverage'].append(dict(scheduler='cron',scope='root',ok=False))
        result,_=snapshot(self.cfg,evaluate(self.cfg,self.inv,self.sources,1001),state,1001)
        self.assertTrue(any(r['status']=='succeeded' for r in result['runs']))

class CoverageEscalationTests(ComplianceTests):
    def test_scheduler_to_host_loss_never_recovers_scheduler(self):
        self.inv['sample']['coverage'][0]['ok']=False
        self.inv['sample']['observations']=[]
        f=evaluate(self.cfg,self.inv,self.sources,1000)
        _,state=snapshot(self.cfg,f,{},1000)
        lost=evaluate(self.cfg,{},self.sources,1001)
        result,_=snapshot(self.cfg,lost,state,1001)
        self.assertFalse(any(r['status']=='succeeded' for r in result['runs']))

class ExplicitRegistrationDuringOutageTests(unittest.TestCase):
    def test_registry_decision_is_not_reopened_by_source_outage(self):
        from catalog_compliance import snapshot, identity
        config={'staleAfterMs':60000,'host':'test-host','hosts':['test-host'],'sourceId':'test','name':'test','owner':'owner','registry':[dict(host='test-host',scheduler='systemd',scope='user',unit='known.service',name='known',owner='owner',project='project',purpose='purpose',source='source',limits='limits',stop='stop',rollback='rollback')],'exclusions':[]}
        ident=identity('test-host','systemd','user','known.service')
        old={'old':{'active':True,'lastEvent':1,'finding':{'kind':'unregistered','identity':ident,'summary':'not registered','host':'test-host'}}}
        failure={'coverage':{'kind':'coverage','identity':'test-host','summary':'offline','host':'test-host'}}
        result,state=snapshot(config,failure,old,100)
        self.assertFalse(state['old']['active'])
        self.assertTrue(any(t['state']=='blocked' for t in result['tasks']))


class RequiredPresenceTests(unittest.TestCase):
    def setUp(self):
        self.config = dict(host='test-host', hosts=['test-host'], sourceId='audit',
                           name='Inventory', owner='Operator', staleAfterMs=60000)
        self.row = dict(host='test-host', scheduler='systemd', scope='user', unit='example.timer',
                        expectedPresent=True)
        self.config['registry'] = [self.row]
        self.host = dict(observedAt=1000, observations=[],
                         coverage=[dict(scheduler='systemd', scope='user', ok=True)])
        self.inventory = {'test-host': self.host}

    def findings(self, sources=None, **kwargs):
        return evaluate(self.config, self.inventory, sources or {}, 1001, **kwargs)

    def kinds(self, sources=None, **kwargs):
        return {f['kind'] for f in self.findings(sources, **kwargs).values()}

    def test_required_presence_is_opt_in_and_independent_of_enablement(self):
        self.assertEqual(self.kinds(), {'missing-required'})
        self.row.pop('expectedPresent')
        self.assertEqual(self.kinds(), set())
        self.row['expectedPresent'] = True
        self.row.update({field: 'registered' for field in
                         ('name', 'owner', 'project', 'purpose', 'source', 'limits', 'stop', 'rollback')})
        self.host['observations'] = [dict(scheduler='systemd', scope='user',
                                          unit='example.timer', enabled=False)]
        self.assertEqual(self.kinds(), set())

    def test_unavailable_or_omitted_scope_does_not_infer_absence(self):
        for coverage in [
            [dict(scheduler='systemd', scope='user', ok=False)],
            [dict(scheduler='systemd', scope='system', ok=True)],
            [dict(scheduler='systemd', scope='user', ok=True),
             dict(scheduler='systemd', scope='user', ok=False)],
        ]:
            with self.subTest(coverage=coverage):
                self.host['coverage'] = coverage
                self.assertEqual(self.kinds(), {'coverage'})
        self.host['observedAt'] = -60000
        self.assertEqual(self.kinds(), {'coverage'})

    def test_coverage_loss_holds_finding_until_confirmed_return(self):
        first, state = snapshot(self.config, self.findings(), {}, 1001)
        self.assertEqual([(t['state'], r['status']) for t, r in zip(first['tasks'], first['runs'])],
                         [('blocked', 'failed')])
        finding_id = first['tasks'][0]['id']
        self.host['coverage'] = [dict(scheduler='systemd', scope='system', ok=True)]
        lost, state = snapshot(self.config, self.findings(), state, 1002)
        self.assertTrue(state[finding_id]['active'])
        self.assertFalse(any(r['taskId'] == finding_id for r in lost['runs']))
        self.host['coverage'] = [dict(scheduler='systemd', scope='user', ok=True)]
        self.host['observations'] = [dict(scheduler='systemd', scope='user', unit='example.timer')]
        returned, state = snapshot(self.config, self.findings(), state, 1003)
        self.assertFalse(state[finding_id]['active'])
        self.assertTrue(any(r['taskId'] == finding_id and r['status'] == 'succeeded'
                            for r in returned['runs']))

    def test_bb_presence_uses_only_fresh_authoritative_source(self):
        self.row.update(scheduler='bb', scope='project-example', unit='auto_example')
        self.config['bbInventorySource'] = 'local-bb'
        source = dict(lastSuccessAt=1000, staleAfterMs=60000, error=None)
        native = {'local-bb': source}
        self.inventory.clear()  # Target machine can be offline while the native schedule still exists.
        present = dict(scheduler='bb', sourceId='local-bb', id='auto_example',
                       projectId='project-example', host='unknown', state='paused', missing=False)
        self.assertEqual(self.kinds(native, catalog_tasks=[present]), {'coverage'})
        for row in [dict(present, missing=True), dict(present, sourceId='other-bb'),
                    dict(present, projectId='other-project')]:
            self.assertEqual(self.kinds(native, catalog_tasks=[row]), {'coverage', 'missing-required'})
        findings = self.findings(native, catalog_tasks=[])
        _, state = snapshot(self.config, findings, {}, 1001)
        finding_id = next(key for key, row in findings.items() if row['kind'] == 'missing-required')
        self.host['observedAt'] = 1001
        self.inventory['test-host'] = self.host
        for unavailable in ({}, {'local-bb':dict(source, error='unreachable')},
                            {'local-bb':dict(source, lastSuccessAt=-60000)}):
            problems = self.findings(unavailable, catalog_tasks=[])
            self.assertEqual({row['kind'] for row in problems.values()}, {'coverage'})
            _, after = snapshot(self.config, problems, state, 1002)
            self.assertTrue(after[finding_id]['active'])
        self.assertEqual(self.kinds(native), {'coverage'})  # No authoritative task payload provided.


class BBInventoryCoverageTests(unittest.TestCase):
    """A fresh authoritative BB inventory may stand in for observed BB registry rows."""

    def setUp(self):
        self.config = dict(host='test-host', hosts=['test-host'], sourceId='audit',
                           name='Inventory', owner='Operator', staleAfterMs=60000,
                           registry=[], exclusions=[],
                           sources=['bb-main'], bbInventorySource='bb-main')
        self.sources = {'bb-main': dict(lastSuccessAt=1000, staleAfterMs=60000, error=None)}
        self.present = dict(scheduler='bb', sourceId='bb-main', id='auto_example',
                            projectId='project-example', host='unknown', state='paused', missing=False)
        self.inventory = dict(observedAt=1000,
                              coverage=[dict(scheduler='bb', scope='project-example', ok=True)],
                              observations=[dict(scheduler='bb', scope='project-example', unit='auto_example')])
        self.inventories = {'test-host': self.inventory}

    def kinds(self, catalog_tasks=(), **overrides):
        config = dict(self.config, **overrides)
        return {f['kind'] for f in evaluate(config, self.inventories, self.sources, 1000,
                                            catalog_tasks=list(catalog_tasks)).values()}

    def old_state(self):
        finding = dict(kind='unregistered', host='test-host', summary='No registry record',
                       classificationUnknown=True,
                       identity=identity('test-host', 'bb', 'project-example', 'auto_example'))
        return {'saved': dict(active=True, lastEvent=900, finding=finding)}

    def test_default_keeps_unregistered_bb_duplicates(self):
        self.assertEqual(self.kinds(), {'unregistered'})
        self.assertEqual(self.kinds(bbInventoryCoversObserved=False), {'unregistered'})
        self.assertEqual(self.kinds(bbInventoryCoversObserved='yes'), {'unregistered'})

    def test_fresh_inventory_covers_observed_entry(self):
        self.assertEqual(self.kinds(bbInventoryCoversObserved=True, catalog_tasks=[self.present]), set())

    def test_absent_or_inconsistent_entry_stays_unregistered(self):
        for tasks in [[], [dict(self.present, missing=True)], [dict(self.present, sourceId='other')],
                      [dict(self.present, id='other_auto')], [dict(self.present, projectId='other')]]:
            with self.subTest(tasks=tasks):
                self.assertEqual(self.kinds(bbInventoryCoversObserved=True, catalog_tasks=tasks),
                                 {'unregistered'})

    def test_unavailable_or_stale_source_is_fail_closed(self):
        stale = dict(lastSuccessAt=-60000, staleAfterMs=60000, error=None)
        stale_failing = dict(lastSuccessAt=-60000, staleAfterMs=60000, error='unreachable')
        never_succeeded = dict(lastSuccessAt=None, staleAfterMs=60000, error='unreachable')
        for tasks, sources in [([self.present], {'bb-main': stale}),
                               ([self.present], {'bb-main': stale_failing}),
                               ([self.present], {'bb-main': never_succeeded}),
                               ([self.present], {}), (None, self.sources)]:
            with self.subTest(tasks=tasks, sources=sources):
                config = dict(self.config, bbInventoryCoversObserved=True)
                findings = evaluate(config, self.inventories, sources, 1000, catalog_tasks=tasks)
                self.assertEqual({f['kind'] for f in findings.values()}, {'coverage', 'unregistered'})
                self.assertIn('bb-main', [f['identity'] for f in findings.values() if f['kind'] == 'coverage'])

    def test_transient_source_error_within_stale_window_avoids_false_unregistered_wave(self):
        config = dict(self.config, bbInventoryCoversObserved=True)
        transient = {'bb-main': dict(lastSuccessAt=1000, staleAfterMs=60000, error='unreachable')}
        findings = evaluate(config, self.inventories, transient, 1000, catalog_tasks=[self.present])
        self.assertEqual({f['kind'] for f in findings.values()}, {'coverage'})
        self.assertEqual([f['identity'] for f in findings.values()], ['bb-main'])
        # A genuinely absent observed BB entry is still reported as unregistered.
        absent_inv = {
            'test-host': dict(
                self.inventory,
                observations=[
                    dict(scheduler='bb', scope='project-example', unit='auto_example'),
                    dict(scheduler='bb', scope='project-example', unit='auto_unknown'),
                ],
            )
        }
        mixed = evaluate(config, absent_inv, transient, 1000, catalog_tasks=[self.present])
        self.assertEqual({f['kind'] for f in mixed.values()}, {'coverage', 'unregistered'})
        self.assertEqual([f['identity'] for f in mixed.values() if f['kind'] == 'unregistered'],
                         [identity('test-host', 'bb', 'project-example', 'auto_unknown')])
        # Previously open BB cards stay unresolved during a transient coverage error.
        held_result, held_state = snapshot(config, findings, self.old_state(), 1000)
        self.assertTrue(held_state['saved']['active'])
        self.assertFalse(any(r['taskId'] == 'saved' and r['status'] == 'succeeded' for r in held_result['runs']))
        # Source recovery emits only one recovery run (for the coverage card), not an event storm.
        after_blip, state_during_blip = snapshot(config, findings, {}, 1000)
        self.assertEqual(len(after_blip['runs']), 1)
        recovered = evaluate(config, self.inventories, self.sources, 1005, catalog_tasks=[self.present])
        self.assertEqual(recovered, {})
        recovery_snap, state_after = snapshot(config, recovered, state_during_blip, 1005)
        self.assertEqual([r['status'] for r in recovery_snap['runs']], ['succeeded'])
        self.assertTrue(all(not entry['active'] for entry in state_after.values()))

    def test_registered_rows_keep_metadata_checks(self):
        row = dict(host='test-host', scheduler='bb', scope='project-example', unit='auto_example')
        self.config['registry'] = [row]
        self.assertEqual(self.kinds(bbInventoryCoversObserved=True, catalog_tasks=[self.present]),
                         {'noncompliant'})
        row.update({field: 'documented' for field in REQUIRED})
        self.assertEqual(self.kinds(bbInventoryCoversObserved=True, catalog_tasks=[self.present]), set())

    def test_required_bb_entries_are_unchanged(self):
        row = dict(host='test-host', scheduler='bb', scope='project-example', unit='auto_example',
                   expectedPresent=True,
                   **{field: 'documented' for field in REQUIRED})
        self.config['registry'] = [row]
        for covers in (False, True):
            overrides = dict(bbInventoryCoversObserved=covers) if covers else {}
            self.assertEqual(self.kinds(catalog_tasks=[self.present], **overrides), set())
            self.assertEqual(self.kinds(catalog_tasks=[], **overrides), {'missing-required'})

    def test_covered_entry_recovers_previous_card(self):
        config = dict(self.config, bbInventoryCoversObserved=True)
        findings = evaluate(config, self.inventories, self.sources, 1000, catalog_tasks=[self.present])
        self.assertEqual(findings, {})
        result, state = snapshot(config, findings, self.old_state(), 1000)
        self.assertTrue(any(r['status'] == 'succeeded' for r in result['runs']))
        self.assertFalse(state['saved']['active'])
        self.assertTrue(any(t['state'] == 'paused' for t in result['tasks']))

    def test_stale_source_keeps_observed_entry_open(self):
        config = dict(self.config, bbInventoryCoversObserved=True)
        stale = {'bb-main': dict(lastSuccessAt=-60000, staleAfterMs=60000, error=None)}
        findings = evaluate(config, self.inventories, stale, 1000, catalog_tasks=[self.present])
        self.assertEqual({f['kind'] for f in findings.values()}, {'coverage', 'unregistered'})
        result, state = snapshot(config, findings, self.old_state(), 1000)
        self.assertFalse(any(r['status'] == 'succeeded' for r in result['runs']))
        self.assertTrue(state['saved']['active'])

    def test_lost_source_or_host_holds_previous_card_unresolved(self):
        config = dict(self.config, bbInventoryCoversObserved=True)
        stale = {'bb-main': dict(lastSuccessAt=-60000, staleAfterMs=60000, error=None)}
        for inventories in ({'test-host': dict(self.inventory, observations=[])}, {}):
            with self.subTest(inventories=inventories):
                findings = evaluate(config, inventories, stale, 1000, catalog_tasks=[])
                self.assertIn('coverage', {f['kind'] for f in findings.values()})
                result, _ = snapshot(config, findings, self.old_state(), 1000)
                self.assertFalse(any(r['status'] == 'succeeded' for r in result['runs']))
                self.assertTrue(all(t['state'] == 'blocked' for t in result['tasks']))

    def test_unrelated_stale_source_does_not_block_bb_recovery(self):
        config = dict(self.config, bbInventoryCoversObserved=True, sources=['bb-main', 'unrelated-cron'])
        sources = {
            'bb-main': dict(lastSuccessAt=1000, staleAfterMs=60000, error=None),
            'unrelated-cron': dict(lastSuccessAt=-60000, staleAfterMs=60000, error=None),
        }
        findings = evaluate(config, self.inventories, sources, 1000, catalog_tasks=[self.present])
        self.assertEqual([f['identity'] for f in findings.values()], ['unrelated-cron'])
        result, state = snapshot(config, findings, self.old_state(), 1000)
        self.assertFalse(state['saved']['active'])
        self.assertTrue(any(r['taskId'] == 'saved' and r['status'] == 'succeeded' for r in result['runs']))
        self.assertTrue(any(t['id'] == 'saved' and t['state'] == 'paused' for t in result['tasks']))
        self.assertTrue(any(t['id'] != 'saved' and t['state'] == 'blocked' for t in result['tasks']))


class ResolvedRetentionTests(unittest.TestCase):
    """Resolved audit cards expire from audit-state after 30 days while DB history stays."""

    def setUp(self):
        self.day_ms = 86_400_000
        self.now = 1_800_000_000_000
        self.config = dict(host='test-host', hosts=['test-host'], sourceId='audit',
                           name='Inventory', owner='Operator', staleAfterMs=60_000,
                           registry=[], exclusions=[])

    def _entry(self, unit, *, active, last_event, extra=None):
        ident = identity('test-host', 'systemd', 'user', unit)
        finding = dict(kind='unregistered', host='test-host', summary='No registry record',
                       identity=ident)
        row = dict(active=active, lastEvent=last_event, finding=finding)
        if extra:
            row.update(extra)
        return row

    def test_resolved_cards_older_than_30_days_are_pruned_and_recent_retained(self):
        old_key = 'old-resolved'
        boundary_key = 'boundary-resolved'
        fresh_key = 'fresh-resolved'
        previous = {
            old_key: self._entry('old.timer', active=False, last_event=self.now - 30 * self.day_ms - 1),
            boundary_key: self._entry('boundary.timer', active=False, last_event=self.now - 30 * self.day_ms),
            fresh_key: self._entry('fresh.timer', active=False, last_event=self.now - 5 * self.day_ms),
        }
        payload, state = snapshot(self.config, {}, previous, self.now)
        self.assertNotIn(old_key, state)
        self.assertIn(boundary_key, state)
        self.assertIn(fresh_key, state)
        ids = {t['id'] for t in payload['tasks']}
        self.assertEqual(ids, {boundary_key, fresh_key})
        self.assertEqual(set(payload['source']['taskIds']), {boundary_key, fresh_key})

    def test_never_prunes_active_overflow_pending_evidence_or_invalid_timestamp(self):
        ancient = self.now - 365 * self.day_ms
        exec_item = dict(invocation='inv-1', status='failed', exitCode=1, startedAt=1, finishedAt=2)
        previous = {
            'active-old': self._entry('active.timer', active=True, last_event=ancient),
            'overflow-old': self._entry('overflow.timer', active=False, last_event=ancient,
                                        extra=dict(executionOverflow=True)),
            'pending-ev': self._entry('pending.timer', active=False, last_event=ancient,
                                      extra=dict(executionEvidence={'inv-1': dict(execution=exec_item)})),
            'missing-ts': self._entry('missing-ts.timer', active=False, last_event=None),
            'future-ts': self._entry('future-ts.timer', active=False, last_event=self.now + 60_000),
        }
        cfg = dict(self.config, maxEventsPerCycle=0)
        payload, state = snapshot(cfg, {}, previous, self.now)
        self.assertEqual(set(state.keys()), set(previous.keys()))
        self.assertEqual({t['id'] for t in payload['tasks']}, set(previous.keys()))

    def test_newly_recovered_card_is_kept_and_reappearing_pruned_finding_reuses_key(self):
        inv = {'test-host': dict(observedAt=self.now,
                                 coverage=[dict(scheduler='systemd', scope='user', ok=True)],
                                 observations=[dict(scheduler='systemd', scope='user', unit='flap.timer')])}
        first_findings = evaluate(self.config, inv, {}, self.now)
        key = next(iter(first_findings))
        _, active_state = snapshot(self.config, first_findings, {}, self.now)
        # Recover on next cycle -> must stay in tasks/state for the recovery publication
        rec_payload, rec_state = snapshot(self.config, {}, active_state, self.now + 1000)
        self.assertIn(key, rec_state)
        self.assertFalse(rec_state[key]['active'])
        self.assertTrue(any(r['taskId'] == key and r['status'] == 'succeeded' for r in rec_payload['runs']))
        # 31 days later -> pruned cleanly
        later = self.now + 31 * self.day_ms
        pruned_payload, pruned_state = snapshot(self.config, {}, rec_state, later)
        self.assertNotIn(key, pruned_state)
        self.assertEqual(pruned_payload['tasks'], [])
        # Re-appears -> same deterministic key re-opens
        inv_later = {'test-host': dict(observedAt=later + 1000,
                                       coverage=[dict(scheduler='systemd', scope='user', ok=True)],
                                       observations=[dict(scheduler='systemd', scope='user', unit='flap.timer')])}
        re_findings = evaluate(self.config, inv_later, {}, later + 1000)
        self.assertIn(key, re_findings)
        re_payload, re_state = snapshot(self.config, re_findings, pruned_state, later + 1000)
        self.assertTrue(re_state[key]['active'])
        self.assertTrue(any(t['id'] == key and t['state'] == 'blocked' for t in re_payload['tasks']))

    def test_custom_retention_and_malformed_config_fallback(self):
        previous = {'k': self._entry('custom.timer', active=False, last_event=self.now - 2 * self.day_ms)}
        _, pruned = snapshot(dict(self.config, resolvedRetentionMs=self.day_ms), {}, previous, self.now)
        self.assertNotIn('k', pruned)
        _, kept = snapshot(dict(self.config, resolvedRetentionMs='invalid'), {}, previous, self.now)
        self.assertIn('k', kept)


if __name__ == '__main__':
    unittest.main()
