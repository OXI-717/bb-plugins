import unittest
from unittest.mock import Mock
import catalog_systemd as s
from catalog_collect import task_base

ID = 'a' * 32
SUMMARY = 'Latest retained service execution; earlier invocations may be unavailable.'
TIMER = 'LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nTimersCalendar=OnCalendar=hourly\nNextElapseUSecRealtime=Fri 2026-11-06 17:00:00 UTC'
SERVICE = f'LoadState=loaded\nActiveState=inactive\nResult=success\nInvocationID={ID}\nExecMainCode=1\nExecMainStatus=0\nExecMainStartTimestamp=Fri 2026-11-06 16:00:00 UTC\nExecMainExitTimestamp=Fri 2026-11-06 16:00:01 UTC'
SELECTION = {'system:example.timer': {'name': 'Example cleanup', 'service': 'example.service'}}

class SystemdTests(unittest.TestCase):
    def test_timer_uses_only_two_systemctl_calls_and_reports_outcome(self):
        read = Mock(side_effect=[TIMER, SERVICE])
        tasks, runs = s.collect('worker', SELECTION, read, task_base)
        self.assertEqual(tasks[0]['state'], 'active')
        self.assertEqual(runs[0]['status'], 'succeeded')
        self.assertEqual(runs[0]['exitCode'], 0)
        self.assertEqual(runs[0]['summary'], SUMMARY)
        self.assertEqual(runs[0]['id'], 'systemd:' + ID)
        self.assertTrue(tasks[0]['nextRunAt'] > runs[0]['finishedAt'])
        invoked = [call.args[0] for call in read.call_args_list]
        self.assertEqual(len(invoked), 2)
        self.assertEqual([argv[:3] for argv in invoked], [
            ['systemctl', 'show', 'example.timer'],
            ['systemctl', 'show', 'example.service'],
        ])
        self.assertFalse(any('sudo' in argv or 'journalctl' in argv for argv in invoked))

    def test_never_infers_execution_from_enabled_timer(self):
        read = Mock(side_effect=[TIMER, 'LoadState=loaded\nResult=success\nExecMainStatus=0'])
        tasks, runs = s.collect('worker', SELECTION, read, task_base)
        self.assertEqual(runs, [])
        self.assertEqual(tasks[0]['history'], 'not-recorded')
        self.assertEqual(read.call_count, 2)

    def test_failure_and_pause_are_distinct(self):
        read = Mock(side_effect=[TIMER.replace('enabled', 'disabled').replace('active', 'inactive'),
                                SERVICE.replace('Result=success', 'Result=exit-code').replace('ExecMainStatus=0','ExecMainStatus=2')])
        tasks, runs = s.collect('worker', SELECTION, read, task_base)
        self.assertEqual(tasks[0]['state'], 'paused')
        self.assertEqual(runs[0]['status'], 'failed')
        self.assertEqual(runs[0]['exitCode'], 2)
        self.assertEqual(runs[0]['summary'], SUMMARY)
        self.assertEqual(read.call_count, 2)

    def test_rejects_wildcards_and_command_injection(self):
        for key in ('system:*.timer', 'system:foo.timer;id', 'example.timer'):
            read = Mock()
            with self.assertRaises(ValueError):
                s.collect('worker', {key: {'name': 'Bad'}}, read, task_base)
            read.assert_not_called()

    def test_new_invocation_does_not_reuse_previous_completion(self):
        live = SERVICE.replace('ActiveState=inactive', 'ActiveState=activating').replace('16:00:01 UTC', '15:00:01 UTC')
        read = Mock(side_effect=[TIMER, live])
        _, runs = s.collect('worker', SELECTION, read, task_base)
        self.assertEqual(runs[0]['status'], 'running')
        self.assertIsNone(runs[0]['finishedAt'])
        self.assertEqual(runs[0]['summary'], SUMMARY)
        self.assertEqual(read.call_count, 2)

    def test_unknown_timestamp_is_unknown(self):
        self.assertIsNone(s.timestamp('n/a'))
        self.assertIsNone(s.timestamp('Fri 2026-11-06 16:00:00 Invalid/Zone'))

if __name__ == '__main__':
    unittest.main()

class StandaloneTests(unittest.TestCase):
    def test_long_running_service_uses_one_systemctl_call_and_no_invented_schedule(self):
        live=SERVICE.replace('ActiveState=inactive','ActiveState=active').replace('ExecMainExitTimestamp=Fri 2026-11-06 16:00:01 UTC','ExecMainExitTimestamp=')
        read = Mock(side_effect=[live])
        tasks,runs=s.collect('worker',{'user:example.service':{'name':'Example service'}},read,task_base)
        self.assertEqual(tasks[0]['state'],'active')
        self.assertIsNone(tasks[0]['schedule'])
        self.assertIsNone(tasks[0]['nextRunAt'])
        self.assertEqual(runs[0]['status'],'running')
        self.assertEqual(runs[0]['summary'],SUMMARY)
        invoked = [call.args[0] for call in read.call_args_list]
        self.assertEqual(len(invoked), 1)
        self.assertEqual(invoked[0][:4], ['systemctl', '--user', 'show', 'example.service'])
    def test_timer_companion_cannot_be_separate_card(self):
        with self.assertRaises(ValueError):
            s.collect('worker',{'system:example.timer':{'name':'Example'},'system:example.service':{'name':'Duplicate'}},Mock(),task_base)
