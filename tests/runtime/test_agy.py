import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

from runtime import storage
from runtime.accounts import opencode_account, subscription_billing
import runtime.plans.antigravity.agy as agy
from tests.runtime.test_readers import enable_agy, reached_barrier

NOW = int(time.time())


def iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat().replace('+00:00', 'Z')


SAMPLE = dict(status='SUCCESS', usage=dict(total_tokens=0), command=dict(name='usage', data=dict(groups=[dict(buckets=[
    dict(id='gemini-weekly', window='weekly', remaining_fraction=0.8564971089363098, reset_time=iso(NOW + 172800)),
    dict(id='gemini-5h', window='5h', remaining_fraction=0.9562636613845825, reset_time=iso(NOW + 3600)),
    dict(id='3p-weekly', window='weekly', remaining_fraction=0.7594825625419617, reset_time=iso(NOW + 518400)),
    dict(id='3p-5h', window='5h', remaining_fraction=0.8090025782585144, reset_time=iso(NOW + 7200)),
])])))
KEYS = {'claude:5h', 'claude:7d', 'gemini-pro:5h', 'gemini-pro:7d'}


class AgyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.env = dict(PATH='/usr/bin:/bin', HOME=str(self.root))
        self.grant = enable_agy(self.root)
        patch = mock.patch.dict(os.environ, XDG_STATE_HOME=str(self.root / '.local/state'))
        patch.start()
        self.addCleanup(patch.stop)

    def test_private_grant_only(self):
        self.assertTrue(agy.enabled(self.env))
        for root in ('relative', str(self.root / '../state')):
            self.assertFalse(agy.enabled(dict(self.env, XDG_STATE_HOME=root)))
        self.assertFalse(agy.enabled({}))
        with mock.patch('os.getuid', return_value=-1):
            self.assertFalse(agy.enabled(self.env))
        for raw in (b'false\n', b'true', b'true\n' + b' ' * 8192):
            self.grant.write_bytes(raw)
            self.assertFalse(agy.enabled(self.env))
        self.grant.write_bytes(b'true\n')
        self.grant.chmod(0o644)
        self.assertFalse(agy.enabled(self.env))
        self.grant.chmod(0o600)
        other = self.root / 'other'
        os.link(self.grant, other)
        self.assertFalse(agy.enabled(self.env))
        self.grant.unlink()
        self.assertFalse(agy.enabled(self.env))
        self.grant.symlink_to(other)
        self.assertFalse(agy.enabled(self.env))

    def test_disabled_ignores_cached_proof_and_queued_refresh(self):
        self.assertEqual(self.prove(), 'stored')
        settings = self.root / 'router.json'
        self.grant.write_bytes(b'false\n')
        with mock.patch('time.time', return_value=NOW):
            self.assertEqual(agy.record_limit(settings, group='claude', observed_at_ms=NOW * 1000)['state'], 'marked')
        before = opencode_account._store(settings).read_bytes()
        marker = self.root / 'called'
        command = self.fake(f'open({str(marker)!r}, "w").close()')
        opencode_account.refresh(settings, families=('antigravity',), environ=self.env, force=True, agy_command=command)
        agy.refresh(settings, environ=self.env, command=command, paused=True)
        agy.read_usage(environ=self.env, command=command)
        self.assertFalse(marker.exists())
        self.assertEqual(before, opencode_account._store(settings).read_bytes())

    def test_revocation_during_refresh_preserves_active_turn_quota_recording(self):
        self.assertEqual(self.prove(), 'stored')
        settings = self.root / 'router.json'
        opencode_account._transition(settings, 'antigravity', lambda part: {agy.FIELD: None})
        command = self.fake(f'open({str(self.grant)!r}, "w").write("false\\n")\nraise SystemExit(1)')
        self.assertEqual(agy.refresh(settings, environ=self.env, command=command), 'failed')
        self.assertFalse(agy.enabled(self.env))
        self.assertEqual(agy.record_limit(settings, group='claude', observed_at_ms=NOW * 1000)['state'], 'marked')

    def fake(self, body):
        path = self.root / 'fake'
        path.write_text('#!' + sys.executable + '\n' + body + '\n')
        path.chmod(0o700)
        return [str(path)]

    def prove(self, sample=SAMPLE, force=False, at=NOW):
        command = self.fake('print(' + repr(json.dumps(sample)) + ')')
        with mock.patch('time.time', return_value=at):
            return opencode_account.refresh(self.root / 'router.json', families=('antigravity',), force=force,
                                            environ=self.env, agy_command=command)['state']

    def candidate(self, model='claude-opus-5-5'):
        return dict(route=f'agy-acp-subscription:{model}', provider='agy-acp',
                    pool='agy-acp-subscription', account='agy-acp-account', model_id=model)

    def marker(self, now=NOW, model='claude-opus-5-5'):
        candidate = self.candidate(model)
        return subscription_billing.marker(opencode_account.billing_fact(self.root / 'router.json', candidate, now),
                                           candidate, now)

    def usage(self):
        return json.loads(opencode_account._store(self.root / 'router.json').read_text())['antigravity'][agy.FIELD]

    def test_prove_via_agy_usage_stores_account_and_meters_without_opencode_cli(self):
        self.assertEqual(self.prove(), 'stored')
        record = opencode_account._account(self.root / 'router.json', 'antigravity', NOW)
        self.assertIsNotNone(record)
        found = agy.meters(self.usage(), record, self.candidate(), NOW)
        self.assertEqual(set(found), {'5h', '7d'})
        self.assertEqual(self.usage()['reset'], NOW + 3600)
        self.assertEqual(set(opencode_account.ranking_meters(self.root / 'router.json', self.candidate(), NOW,
                                                             marker=self.marker())), {'5h', '7d'})

    def test_unused_bucket_without_reset_time_still_proves_account(self):
        fresh_account = dict(status='SUCCESS', usage=dict(total_tokens=0), command=dict(name='usage', data=dict(groups=[
            dict(buckets=[dict(id='gemini-5h', window='5h', remaining_fraction=1),
                          dict(id='3p-5h', window='5h', remaining_fraction=1)])])))
        self.assertEqual(self.prove(fresh_account), 'stored')
        self.assertIsNotNone(opencode_account._account(self.root / 'router.json', 'antigravity', NOW))

    def test_fresh_generic_account_cannot_replace_agy_proof(self):
        settings = self.root / 'router.json'
        identity = dict(key='a' * 32, generation='b' * 32)
        opencode_account._transition(settings, 'antigravity', lambda part: dict(
            identity=identity, account=dict(identity, observed_at=NOW)))
        self.assertIsNone(opencode_account.billing_fact(settings, self.candidate(), NOW))
        self.assertEqual(agy.refresh(settings, environ=self.env), 'unbound')
        self.assertEqual(self.prove(), 'stored')
        self.assertIsNotNone(self.marker())

    def test_uncertain_bucket_cannot_clear_a_live_group_pause(self):
        settings = self.root / 'router.json'
        self.assertEqual(self.prove(), 'stored')
        with mock.patch('time.time', return_value=NOW):
            self.assertEqual(agy.record_limit(settings, group='gemini-pro', observed_at_ms=NOW * 1000)['state'], 'marked')
        for case in ('no_reset', 'conflicting', 'unused'):
            with self.subTest(case=case):
                answer = copy.deepcopy(SAMPLE)
                buckets = answer['command']['data']['groups'][0]['buckets']
                if case == 'conflicting':
                    buckets[1]['remaining_fraction'] = 1
                    buckets.append(dict(buckets[1], remaining_fraction=0))
                else:
                    buckets[1].pop('reset_time')
                    buckets[1]['remaining_fraction'] = int(case == 'unused')
                self.assertEqual(self.prove(answer, force=True, at=NOW + 5), 'stored')
                self.assertEqual(opencode_account.quota_problem(settings, self.candidate('gemini-4-neon'), NOW + 5),
                                 'quota_exhausted')

    def test_exhausted_bucket_gates_only_its_group(self):
        drained = copy.deepcopy(SAMPLE)
        drained['command']['data']['groups'][0]['buckets'][3]['remaining_fraction'] = 0.0
        self.assertEqual(self.prove(drained), 'stored')
        self.assertEqual(opencode_account.quota_problem(self.root / 'router.json', self.candidate('claude-opus-5-5'), NOW),
                         'quota_exhausted')
        self.assertIsNone(opencode_account.quota_problem(self.root / 'router.json', self.candidate('gemini-4-neon'), NOW))

    def test_partial_reads_cannot_clear_a_different_exhausted_window(self):
        settings = self.root / 'router.json'
        drained = copy.deepcopy(SAMPLE)
        for bucket in drained['command']['data']['groups'][0]['buckets']:
            if bucket['window'] == '5h':
                bucket['remaining_fraction'] = 0
        self.assertEqual(self.prove(drained), 'stored')
        weekly = copy.deepcopy(SAMPLE)
        del weekly['command']['data']['groups'][0]['buckets'][1:]
        command = self.fake('print(' + repr(json.dumps(weekly)) + ')')
        with mock.patch('time.time', return_value=NOW + 65):
            self.assertEqual(agy.refresh(settings, environ=self.env, command=command, paused=True), 'stored')
        for at in (NOW + 65, NOW + 1000):
            if at > NOW + 65:
                self.assertEqual(self.prove(weekly, force=True, at=at), 'stored')
            for candidate in (self.candidate(), self.candidate('gemini-4-neon')):
                self.assertEqual(opencode_account.quota_problem(settings, candidate, at), 'quota_exhausted')
        self.assertEqual(self.prove(force=True, at=NOW + 1005), 'stored')
        self.assertIsNone(opencode_account.quota_problem(settings, self.candidate(), NOW + 1005))

    def test_unknown_reset_pause_is_not_a_meter_or_a_reason_to_shorten_a_longer_pause(self):
        drained = copy.deepcopy(SAMPLE)
        bucket = drained['command']['data']['groups'][0]['buckets'][3]
        bucket['remaining_fraction'] = 0
        for reset in (None, 'invalid', iso(NOW + 86400), iso(NOW)):
            with self.subTest(reset=reset):
                bucket['reset_time'] = reset
                _, meters, exhausted, confirmed = agy.parse_usage(drained, NOW, NOW)
                self.assertNotIn('claude:5h', meters)
                self.assertNotIn('claude', confirmed)
                self.assertEqual(exhausted, {} if reset == iso(NOW) else {'claude:5h': NOW + 14400})
        bucket['reset_time'] = None
        self.assertEqual(self.prove(drained), 'stored')
        bucket['reset_time'] = iso(NOW + 600)
        self.assertEqual(self.prove(drained, force=True, at=NOW + 5), 'stored')
        self.assertEqual(self.usage()['exhausted'], {'claude:5h': NOW + 14400})
        self.assertEqual(self.prove(force=True, at=NOW + 10), 'stored')
        self.assertEqual(self.usage()['exhausted'], {})

    def test_live_limit_without_reset_expires_four_hours_after_observation(self):
        self.assertEqual(self.prove(), 'stored')
        with mock.patch('time.time', return_value=NOW + 30):
            marked = agy.record_limit(self.root / 'router.json', group='claude', observed_at_ms=NOW * 1000)
        self.assertEqual(marked, dict(state='marked', until=NOW + 14400))

    def test_live_limit_mark_gates_group_and_fresh_refresh_clears_it(self):
        self.assertEqual(self.prove(), 'stored')
        marked = agy.record_limit(self.root / 'router.json', group='gemini-pro',
                                  observed_at_ms=NOW * 1000, retry_after_seconds=600)
        self.assertEqual(marked['state'], 'marked')
        self.assertEqual(opencode_account.quota_problem(self.root / 'router.json', self.candidate('gemini-4-neon'), NOW),
                         'quota_exhausted')
        self.assertIsNone(opencode_account.quota_problem(self.root / 'router.json', self.candidate('claude-opus-5-5'), NOW))
        # A refresh that omits gemini buckets does not clear gemini-pro's live pause mark.
        claude_only = dict(status='SUCCESS', usage=dict(total_tokens=0), command=dict(name='usage', data=dict(groups=[
            dict(buckets=[dict(id='3p-5h', window='5h', remaining_fraction=0.9, reset_time=iso(NOW + 7200))])])))
        with mock.patch('time.time', return_value=NOW + 65):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env,
                                         command=self.fake('print(' + repr(json.dumps(claude_only)) + ')'),
                                         paused=True), 'stored')
        self.assertEqual(opencode_account.quota_problem(self.root / 'router.json', self.candidate('gemini-4-neon'), NOW + 65),
                         'quota_exhausted')
        # A fresh paused refresh confirming non-zero quota for gemini-pro clears the live mark.
        command = self.fake('print(' + repr(json.dumps(SAMPLE)) + ')')
        with mock.patch('time.time', return_value=NOW + 130):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command, paused=True), 'stored')
        self.assertIsNone(opencode_account.quota_problem(self.root / 'router.json', self.candidate('gemini-4-neon'), NOW + 130))

    def test_unavailable_agy_refuses_and_ends_continuity(self):
        self.assertEqual(self.prove(), 'stored')
        bad = self.fake("""print('{"status":"UNAUTHENTICATED"}')""")
        res = opencode_account.refresh(self.root / 'router.json', families=('antigravity',), force=True,
                                       environ=self.env, agy_command=bad)
        self.assertEqual(res['state'], 'failed')
        self.assertEqual(res['families']['antigravity'], 'agy_unavailable')
        self.assertIsNone(opencode_account._account(self.root / 'router.json', 'antigravity', NOW))

    def test_transport_failure_suspends_billing_but_keeps_live_pause_on_reproof(self):
        settings = self.root / 'router.json'
        self.assertEqual(self.prove(), 'stored')
        with mock.patch('time.time', return_value=NOW):
            self.assertEqual(agy.record_limit(settings, group='claude', observed_at_ms=NOW * 1000)['state'], 'marked')
            for error in (agy.processes.ReadError('agy_timeout'), ValueError('bad json')):
                with mock.patch.object(agy, '_exchange', side_effect=error):
                    self.assertEqual(self.prove(force=True), 'failed')
                self.assertIsNone(self.marker())
                self.assertEqual(self.prove(force=True), 'stored')
                self.assertEqual(opencode_account.quota_problem(settings, self.candidate(), NOW), 'quota_exhausted')

    def test_empty_usage_suspends_billing_without_forgetting_an_exhausted_window(self):
        drained = copy.deepcopy(SAMPLE)
        drained['command']['data']['groups'][0]['buckets'][3]['remaining_fraction'] = 0
        self.assertEqual(self.prove(drained), 'stored')
        before = self.usage()['generation']
        partial = copy.deepcopy(SAMPLE)
        groups = partial['command']['data']['groups']
        buckets = groups.pop()['buckets']
        empty = copy.deepcopy(partial)
        groups.append(dict(buckets=buckets[:2]))
        for i, reply in enumerate((empty, {}, {'status': 'FAIL'}, dict(empty, usage=dict(total_tokens=1)),
                                   dict(empty, command=dict(name='usage', data={})),
                                   dict(empty, command=dict(name='usage', data=dict(groups=None))))):
            with self.subTest(reply=reply):
                at = NOW + 2 * i + 1
                self.assertEqual(self.prove(reply, force=True, at=at), 'failed')
                self.assertIsNone(self.marker(at))
                self.assertEqual(self.prove(partial, force=True, at=at + 1), 'stored')
                self.assertEqual(self.usage()['generation'], before)
                self.assertEqual(opencode_account.quota_problem(self.root / 'router.json', self.candidate(), at + 1),
                                 'quota_exhausted')

    def test_unsuccessful_background_usage_revokes_billing(self):
        self.assertEqual(self.prove(), 'stored')
        with mock.patch('time.time', return_value=NOW + 65):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, paused=True,
                                         command=self.fake("""print('{"status":"FAIL"}')""")), 'failed')
        self.assertIsNone(self.marker(NOW + 65))
        generation = self.usage()['generation']
        self.assertEqual(self.prove(force=True, at=NOW + 66), 'stored')
        self.assertEqual(self.usage()['generation'], generation)

    def test_unreadable_quota_state_cannot_verify_a_producer(self):
        with mock.patch.object(opencode_account.observations, '_read', side_effect=ValueError):
            self.assertEqual(opencode_account.quota_problem(self.root / 'router.json', self.candidate(), NOW, 'prior'),
                             'billing_unverified')

    def test_unbound_without_a_proved_account(self):
        self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=['/not-run']), 'unbound')

    def test_busy_lock_returns_busy(self):
        self.assertEqual(self.prove(), 'stored')
        with storage._locked(opencode_account._store(self.root / 'router.json'), block=False, lock=agy.LOCK):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=['/not-run']), 'busy')

    def test_due_timing(self):
        self.assertEqual(self.prove(), 'stored')
        settings = self.root / 'router.json'
        marker = self.marker()

        def set_usage(**values):
            record = json.loads(opencode_account._store(settings).read_text())['antigravity']['account']
            opencode_account._transition(settings, 'antigravity', lambda part: {agy.FIELD: dict(
                key=record['key'], generation=record['generation'], **values)})

        set_usage(started=NOW, finished=NOW + 10, ok=True, reset=NOW + 30, ranking=None)
        self.assertFalse(agy.due(settings, self.candidate(), NOW + 59, marker=marker))
        self.assertTrue(agy.due(settings, self.candidate(), NOW + 60, marker=marker))
        set_usage(started=NOW, finished=NOW + 10, ok=True, reset=NOW + 2000, ranking=None)
        self.assertFalse(agy.due(settings, self.candidate(), NOW + 899, marker=marker))
        self.prove(force=True, at=NOW + 899)
        marker = self.marker(NOW + 899)
        set_usage(started=NOW, finished=NOW + 10, ok=True, reset=NOW + 2000, ranking=None)
        self.assertTrue(agy.due(settings, self.candidate(), NOW + 900, marker=marker))
        set_usage(started=NOW, finished=NOW + 10, ok=False, reset=None, ranking=None)
        self.assertFalse(agy.due(settings, self.candidate(), NOW + 909, marker=marker))
        self.assertTrue(agy.due(settings, self.candidate(), NOW + 910, marker=marker))
        set_usage(started=NOW, finished=None, ok=False, reset=None, ranking=None)
        self.assertTrue(agy.due(settings, self.candidate(), NOW + 900, marker=marker))

    def test_unknown_group_is_never_due(self):
        self.assertEqual(self.prove(), 'stored')
        self.assertFalse(agy.due(self.root / 'router.json', self.candidate('mystery-1'), NOW,
                                 marker=self.marker(model='mystery-1')))

    def test_a_rotation_during_the_read_publishes_nothing(self):
        self.assertEqual(self.prove(), 'stored')
        store = opencode_account._store(self.root / 'router.json')
        opencode_account._transition(self.root / 'router.json', 'antigravity', lambda part: {agy.FIELD: None})
        command = self.fake('import json\np=' + repr(str(store)) + '\nv=json.load(open(p))\n'
                            'v["antigravity"]["account"]["generation"]="a"*32\n'
                            'open(p,"w").write(json.dumps(v))\nprint(' + repr(json.dumps(SAMPLE)) + ')')
        self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command), 'unbound')
        self.assertIsNone(self.usage()['ranking'])

    def test_stale_proof_at_publication_publishes_nothing(self):
        self.assertEqual(self.prove(), 'stored')
        opencode_account._transition(self.root / 'router.json', 'antigravity', lambda part: {agy.FIELD: None})
        values = agy.parse(SAMPLE, NOW, NOW + 1)
        with mock.patch('time.time', side_effect=[NOW, NOW, NOW + 900, NOW + 900]), \
                mock.patch.object(agy, 'read_usage', return_value=(True, values, {}, {'claude', 'gemini-pro'}, NOW, NOW + 1)):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env), 'unbound')
        self.assertIsNone(self.usage()['ranking'])

    def test_a_failed_read_keeps_the_previous_batch(self):
        self.assertEqual(self.prove(), 'stored')
        answer = copy.deepcopy(SAMPLE)
        answer['command']['data']['groups'][0]['buckets'][3]['reset_time'] = iso(NOW + 100)
        values = agy.parse(answer, NOW, NOW + 1)
        opencode_account._transition(self.root / 'router.json', 'antigravity', lambda part: {agy.FIELD: None})
        with mock.patch('time.time', return_value=NOW), \
                mock.patch.object(agy, 'read_usage', return_value=(True, values, {}, {'claude', 'gemini-pro'}, NOW, NOW + 1)):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env), 'stored')
        record = opencode_account._account(self.root / 'router.json', 'antigravity', NOW)
        with mock.patch('time.time', return_value=NOW + 100), \
                mock.patch.object(agy, 'read_usage', return_value=(None, {}, {}, set(), NOW + 100, NOW + 100)):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env), 'failed')
        self.assertIsNone(self.marker(NOW + 100))
        self.assertEqual(set(agy.meters(self.usage(), record, self.candidate(), NOW + 99)), {'5h', '7d'})
        self.assertEqual(set(agy.meters(self.usage(), record, self.candidate(), NOW + 100)), {'7d'})
        self.assertEqual(agy.meters(self.usage(), record, self.candidate(), NOW + 900), {})

    def test_a_killed_worker_leaves_the_cooldown(self):
        self.assertEqual(self.prove(), 'stored')
        opencode_account._transition(self.root / 'router.json', 'antigravity', lambda part: {agy.FIELD: None})
        reached = self.root / 'reached.fifo'
        os.mkfifo(reached)
        command = self.fake('import time\nopen(' + repr(str(reached)) + ', "w").write("1")\ntime.sleep(60)')
        harness = ('import sys\nfrom pathlib import Path\nfrom runtime.plans.antigravity import agy\n'
                   'print(agy.refresh(Path(sys.argv[1]), environ=dict(PATH="/usr/bin:/bin", HOME=sys.argv[2]), '
                   'command=[sys.argv[3]]))')
        root = Path(__file__).resolve().parents[2]
        worker = subprocess.Popen([sys.executable, '-B', '-c', harness, str(self.root / 'router.json'),
                                   str(self.root), command[0]], cwd=root, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, env=dict(os.environ, PYTHONPATH=str(root)))
        self.addCleanup(worker.stdout.close)
        try:
            self.assertTrue(reached_barrier(reached, lambda: worker.poll() is None))
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command), 'busy')
        finally:
            worker.kill()
            worker.wait(10)
        self.assertEqual(worker.stdout.read(), b'')
        with storage._locked(opencode_account._store(self.root / 'router.json'), block=False, lock=agy.LOCK) as held:
            self.assertIsNotNone(held)
        started = self.usage()['started']
        self.assertEqual((self.usage()['ok'], self.usage()['finished']), (False, None))
        with mock.patch('time.time', return_value=started + 800):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command), 'not_due')

    def test_sample_yields_named_meters(self):
        meters = agy.parse(SAMPLE, NOW, NOW + 2)
        self.assertEqual(set(meters), KEYS)
        meter = meters['claude:5h'].copy()
        self.assertAlmostEqual(meter.pop('used_percent'), (1 - 0.8090025782585144) * 100)
        self.assertEqual(meter, dict(earliest=NOW, latest=NOW + 2, reset_at=NOW + 7200, duration=18000, discrete=True))

    def test_refusals_yield_nothing(self):
        for path, value in [(('status',), 'FAIL'), (('usage', 'total_tokens'), 1),
                            (('command', 'name'), 'login'), (('command', 'data', 'groups'), {})]:
            answer = copy.deepcopy(SAMPLE)
            item = answer
            for key in path[:-1]:
                item = item[key]
            item[path[-1]] = value
            self.assertEqual(agy.parse(answer, NOW, NOW + 2), {})
        self.assertEqual(agy.parse([], NOW, NOW + 2), {})

    def test_buckets_are_dropped_alone(self):
        changes = [('id', 'other-5h'), ('window', 'daily'), ('remaining_fraction', 1.2),
                   ('remaining_fraction', -0.1), ('remaining_fraction', '0.5'),
                   ('reset_time', iso(NOW + 2)), ('reset_time', iso(NOW + 3 + 18000 + storage.CLOCK_MARGIN)),
                   ('reset_time', iso(NOW + 7200)[:-1])]
        for field, value in changes:
            with self.subTest(field=field, value=value):
                answer = copy.deepcopy(SAMPLE)
                answer['command']['data']['groups'][0]['buckets'][3][field] = value
                self.assertEqual(set(agy.parse(answer, NOW, NOW + 2)), KEYS - {'claude:5h'})

    def test_hostile_fractions_drop_their_bucket_alone(self):
        text = json.dumps(SAMPLE)
        literal = json.dumps(SAMPLE['command']['data']['groups'][0]['buckets'][3]['remaining_fraction'])
        self.assertEqual(text.count(literal), 1)
        for hostile in ('NaN', 'Infinity', '-Infinity', '1e400', '1' + '0' * 400, '-1' + '0' * 400, 'true', 'false',
                        'null', '"0.5"', '[0.5]', '{"value": 0.5}'):
            with self.subTest(hostile=hostile[:12]):
                answer = json.loads(text.replace(literal, hostile))
                self.assertEqual(set(agy.parse(answer, NOW, NOW + 2)), KEYS - {'claude:5h'})
                command = self.fake('print(' + repr(text.replace(literal, hostile)) + ')')
                self.assertEqual(set(agy.read_meters(environ=self.env, command=command)), KEYS - {'claude:5h'})

    def test_deeply_nested_output_is_a_failed_read(self):
        text = json.dumps(SAMPLE)
        literal = json.dumps(SAMPLE['command']['data']['groups'][0]['buckets'][3]['remaining_fraction'])
        lists, objects = '[' * 100_000 + ']' * 100_000, '{"a":' * 40_000 + '1' + '}' * 40_000
        for raw in (lists, objects):
            with self.subTest(raw=raw[:5]):
                self.assertLessEqual(len(raw), agy.MAX_OUTPUT)
                command = self.fake('import sys\nsys.stdout.write(' + repr(raw) + ')')
                self.assertEqual(agy.read_meters(environ=self.env, command=command), {})
        nested = text.replace(literal, lists)
        self.assertLessEqual(len(nested), agy.MAX_OUTPUT)
        command = self.fake('import sys\nsys.stdout.write(' + repr(nested) + ')')
        self.assertIn(set(agy.read_meters(environ=self.env, command=command)), (set(), KEYS - {'claude:5h'}))
        command = self.fake('print(' + repr(text) + ')')
        with mock.patch.object(agy.json, 'loads', side_effect=RecursionError):
            self.assertEqual(agy.read_meters(environ=self.env, command=command), {})

    def test_disagreeing_duplicates_are_dropped(self):
        answer = copy.deepcopy(SAMPLE)
        buckets = answer['command']['data']['groups'][0]['buckets']
        duplicate = dict(buckets[-1], remaining_fraction=0.2)
        buckets.append(duplicate)
        self.assertEqual(set(agy.parse(answer, NOW, NOW + 2)), KEYS - {'claude:5h'})

    def test_chunked_and_oversized_output(self):
        raw = json.dumps(SAMPLE)
        command = self.fake('import sys\nfor c in ' + repr(raw) + ':\n sys.stdout.write(c); sys.stdout.flush()')
        self.assertEqual(set(agy.read_meters(environ=self.env, command=command)), KEYS)
        for size, expected in ((agy.MAX_OUTPUT, KEYS), (agy.MAX_OUTPUT + 1, set())):
            with self.subTest(size=size):
                command = self.fake('import sys\nraw = ' + repr(raw) + '\nsys.stdout.write(raw + " " * ('
                                    + str(size) + ' - len(raw)))')
                self.assertEqual(set(agy.read_meters(environ=self.env, command=command)), expected)

    def test_a_command_that_never_exits_is_killed_at_the_bound(self):
        marker = self.root / 'pgid'
        command = self.fake('import os, time\nopen(' + repr(str(marker)) + ', "w").write(str(os.getpgrp()))\ntime.sleep(60)')
        for timeout in (0.5, 2.0, 8.0):
            start = time.monotonic()
            self.assertEqual(agy.read_meters(timeout=timeout, environ=self.env, command=command), {})
            self.assertLess(time.monotonic() - start, timeout + 2.5)
            if marker.exists() and marker.read_text():
                break
        with self.assertRaises(ProcessLookupError):
            os.killpg(int(marker.read_text()), 0)

    def test_malformed_answers_fail(self):
        for raw in ('{', json.dumps(SAMPLE) + 'x'):
            self.assertEqual(agy.read_meters(environ=self.env, command=self.fake('print(' + repr(raw) + ')')), {})
        for value in (None, True):
            answer = copy.deepcopy(SAMPLE)
            if value is None:
                del answer['usage']['total_tokens']
            else:
                answer['usage']['total_tokens'] = value
            self.assertEqual(agy.parse(answer, NOW, NOW + 2), {})

    def test_child_environment_is_allowlisted(self):
        marker = self.root / 'env'
        command = self.fake('import os, json\nopen(' + repr(str(marker)) + ', "w").write(json.dumps(dict(os.environ)))')
        agy.read_meters(environ=dict(self.env, SECRET_SENTINEL='secret', USER='user'), command=command)
        self.assertLessEqual(set(json.loads(marker.read_text())), {'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL',
                                                                  'TMPDIR', 'LC_CTYPE', '__CF_USER_TEXT_ENCODING'})
        self.assertNotIn('SECRET_SENTINEL', json.loads(marker.read_text()))

    def test_refuses_under_test_home_and_without_agy(self):
        marker = self.root / 'marker'
        command = self.fake('open(' + repr(str(marker)) + ', "w").write("ran")')
        self.assertEqual(agy.read_meters(environ=dict(self.env, VCW_TEST_HOME='/x'), command=command), {})
        self.assertEqual(agy.read_meters(environ=dict(self.env, VCW_TEST_HOME=''), command=command), {})
        self.assertFalse(marker.exists())
        self.assertEqual(agy.read_meters(environ={'PATH': str(self.root / 'empty')}), {})


if __name__ == '__main__':
    unittest.main()
