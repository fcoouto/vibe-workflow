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
from runtime.plans.antigravity import route
from tests.runtime.test_readers import reached_barrier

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

    def fake(self, body):
        path = self.root / 'fake'
        path.write_text('#!' + sys.executable + '\n' + body + '\n')
        path.chmod(0o700)
        return [str(path)]

    def prove(self, account='ACCOUNT-1', force=False, at=NOW):
        fixture = self.root / 'credential.json'
        row = dict(id='invented-antigravity', integrationID='google', active=True,
                   value=dict(type='oauth', methodID='antigravity', access='secret', refresh='secret',
                              metadata=dict(antigravityAccountId=account)))
        fixture.write_text(json.dumps(dict(mode='opencode', trace=str(self.root / 'trace'),
                                           answers={'/api/credential': dict(data=[row])})))
        command = [sys.executable, str(Path(__file__).with_name('native_reader.py')), str(fixture)]
        with mock.patch('time.time', return_value=at):
            return opencode_account.refresh(self.root / 'router.json', families=('antigravity',), force=force,
                                            command=command, environ=self.env)['state']

    def pool(self, count=1, group='claude'):
        config = self.root / 'config'
        config.mkdir(exist_ok=True)
        account = dict(cachedQuotaUpdatedAt=NOW * 1000, cachedQuota={group: dict(
            remainingFraction=0.8, resetTime=iso(NOW + 7200))})
        (config / route.FILE).write_text(json.dumps(dict(accounts=[account] * count)))
        return config

    def candidate(self, model='claude-opus'):
        return dict(route='opencode-antigravity-subscription:first', provider='google',
                    pool='antigravity-subscription', account='antigravity-plan', model_id=model)

    def marker(self, now=NOW, model='claude-opus'):
        candidate = self.candidate(model)
        return subscription_billing.marker(opencode_account.billing_fact(self.root / 'router.json', candidate, now),
                                           candidate, now)

    def usage(self):
        return json.loads(opencode_account._store(self.root / 'router.json').read_text())['antigravity'][agy.FIELD]

    def test_refresh_stores_a_bound_batch_and_meters_read_it(self):
        self.assertEqual(self.prove(), 'stored')
        config = self.pool()
        command = self.fake('print(' + repr(json.dumps(SAMPLE)) + ')')
        self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command), 'stored')
        record = opencode_account._account(self.root / 'router.json', 'antigravity', int(time.time()))
        found = agy.meters(self.usage(), record, route.read_pool(config / route.FILE), self.candidate(), int(time.time()))
        self.assertEqual(set(found), {'5h', '7d'})
        self.assertEqual(self.usage()['reset'], NOW + 3600)

    def test_unbound_without_a_proved_account(self):
        self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=['/not-run']), 'unbound')

    def test_busy_lock_returns_busy(self):
        self.assertEqual(self.prove(), 'stored')
        with storage._locked(opencode_account._store(self.root / 'router.json'), block=False, lock=agy.LOCK):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=['/not-run']), 'busy')

    def test_due_timing(self):
        self.assertEqual(self.prove(), 'stored')
        config = self.pool()
        settings = self.root / 'router.json'
        marker = self.marker()
        def set_usage(**values):
            record = json.loads(opencode_account._store(settings).read_text())['antigravity']['account']
            opencode_account._transition(settings, 'antigravity', lambda part: {agy.FIELD: dict(
                key=record['key'], generation=record['generation'], **values)})
        with mock.patch.dict(os.environ, OPENCODE_CONFIG_DIR=str(config)):
            self.assertTrue(agy.due(settings, self.candidate(), NOW, marker=marker))
            set_usage(started=NOW, finished=NOW + 10, ok=True, reset=NOW + 30, ranking=None)
            self.assertFalse(agy.due(settings, self.candidate(), NOW + 59, marker=marker))
            self.assertTrue(agy.due(settings, self.candidate(), NOW + 60, marker=marker))
            set_usage(started=NOW, finished=NOW + 10, ok=True, reset=NOW + 2000, ranking=None)
            self.assertFalse(agy.due(settings, self.candidate(), NOW + 899, marker=marker))
            # Refresh proof so billing is valid at the 900-second boundary.
            self.prove(force=True, at=NOW + 899)
            marker = self.marker(NOW + 899)
            self.assertTrue(agy.due(settings, self.candidate(), NOW + 900, marker=marker))
            set_usage(started=NOW, finished=NOW + 10, ok=False, reset=None, ranking=None)
            self.assertFalse(agy.due(settings, self.candidate(), NOW + 909, marker=marker))
            self.assertTrue(agy.due(settings, self.candidate(), NOW + 910, marker=marker))
            set_usage(started=NOW, finished=None, ok=False, reset=None, ranking=None)
            self.assertTrue(agy.due(settings, self.candidate(), NOW + 900, marker=marker))

    def test_flash_and_unknown_groups_are_never_due(self):
        self.assertEqual(self.prove(), 'stored')
        config = self.pool()
        with mock.patch.dict(os.environ, OPENCODE_CONFIG_DIR=str(config)):
            for model in ('gemini-flash', 'unknown'):
                self.assertFalse(agy.due(self.root / 'router.json', self.candidate(model), NOW,
                                         marker=self.marker(model=model)))

    def test_several_plugin_accounts_use_no_source(self):
        self.assertEqual(self.prove(), 'stored')
        settings, config = self.root / 'router.json', self.pool()
        with mock.patch.dict(os.environ, OPENCODE_CONFIG_DIR=str(config)):
            # Nothing is stored yet, so only the number of plugin accounts decides whether a read is due.
            self.assertTrue(agy.due(settings, self.candidate(), NOW, marker=self.marker()))
            self.pool(2)
            self.assertFalse(agy.due(settings, self.candidate(), NOW, marker=self.marker()))
            command = self.fake('print(' + repr(json.dumps(SAMPLE)) + ')')
            self.assertEqual(agy.refresh(settings, environ=self.env, command=command), 'stored')
            at = self.usage()['ranking']['latest']  # the second the stored batch was read at: fresh by construction
            marker = self.marker(at)
            self.pool()
            self.assertEqual(set(opencode_account.ranking_meters(settings, self.candidate(), at, marker=marker)),
                             {'5h', '7d'})
            self.pool(2)
            self.assertEqual(opencode_account.ranking_meters(settings, self.candidate(), at, marker=marker), {})

    def test_plugin_file_fallback_when_the_group_has_no_fresh_batch(self):
        self.assertEqual(self.prove(), 'stored')
        config = self.pool(group='gemini-flash')
        command = self.fake('print(' + repr(json.dumps(SAMPLE)) + ')')
        self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command), 'stored')
        with mock.patch.dict(os.environ, OPENCODE_CONFIG_DIR=str(config)):
            candidate = self.candidate('gemini-flash')
            self.assertEqual(set(opencode_account.ranking_meters(self.root / 'router.json', candidate, NOW,
                                                                 marker=self.marker(model='gemini-flash'))), {'5h'})

    def test_a_rotation_during_the_read_publishes_nothing(self):
        self.assertEqual(self.prove(), 'stored')
        store = opencode_account._store(self.root / 'router.json')
        command = self.fake('import json\np=' + repr(str(store)) + '\nv=json.load(open(p))\n'
                            'v["antigravity"]["account"]["generation"]="a"*32\n'
                            'open(p,"w").write(json.dumps(v))\nprint(' + repr(json.dumps(SAMPLE)) + ')')
        self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command), 'unbound')
        self.assertIsNone(self.usage()['ranking'])

    def test_stale_proof_at_publication_publishes_nothing(self):
        self.assertEqual(self.prove(), 'stored')
        values = agy.parse(SAMPLE, NOW, NOW + 1)
        with mock.patch('time.time', side_effect=[NOW, NOW, NOW + 900, NOW + 900]), \
                mock.patch.object(agy, 'read_meters', return_value=values):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env), 'unbound')
        self.assertIsNone(self.usage()['ranking'])

    def test_a_failed_read_keeps_the_previous_batch(self):
        self.assertEqual(self.prove(), 'stored')
        config = self.pool()
        answer = copy.deepcopy(SAMPLE)
        answer['command']['data']['groups'][0]['buckets'][3]['reset_time'] = iso(NOW + 100)
        values = agy.parse(answer, NOW, NOW + 1)
        with mock.patch('time.time', return_value=NOW), mock.patch.object(agy, 'read_meters', return_value=values):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env), 'stored')
        with mock.patch('time.time', return_value=NOW + 100), mock.patch.object(agy, 'read_meters', return_value={}):
            self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env), 'failed')
        record = opencode_account._account(self.root / 'router.json', 'antigravity', NOW + 100)
        pool = route.read_pool(config / route.FILE)
        self.assertEqual(set(agy.meters(self.usage(), record, pool, self.candidate(), NOW + 99)), {'5h', '7d'})
        self.assertEqual(set(agy.meters(self.usage(), record, pool, self.candidate(), NOW + 100)), {'7d'})
        self.assertEqual(agy.meters(self.usage(), record, pool, self.candidate(), NOW + 900), {})

    def test_a_killed_worker_leaves_the_cooldown(self):
        self.assertEqual(self.prove(), 'stored')
        config = self.pool()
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
        self.prove(force=True, at=started + 899)
        with mock.patch.dict(os.environ, OPENCODE_CONFIG_DIR=str(config)):
            marker = self.marker(started + 899)
            self.assertFalse(agy.due(self.root / 'router.json', self.candidate(), started + 899, marker=marker))
            with mock.patch('time.time', return_value=started + 899):
                self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command), 'not_due')
            self.assertTrue(agy.due(self.root / 'router.json', self.candidate(), started + 900, marker=marker))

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
                   ('reset_time', iso(NOW + 7200)[:-1])]  # valid but for its missing timezone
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
                answer = json.loads(text.replace(literal, hostile))  # as the reader decodes it
                self.assertEqual(set(agy.parse(answer, NOW, NOW + 2)), KEYS - {'claude:5h'})
                command = self.fake('print(' + repr(text.replace(literal, hostile)) + ')')
                self.assertEqual(set(agy.read_meters(environ=self.env, command=command)), KEYS - {'claude:5h'})

    def test_deeply_nested_output_is_a_failed_read(self):
        # Within the size bound. An interpreter with a recursion limit on decoding raises RecursionError; one without
        # decodes a value of the wrong shape. Neither may raise out of the reader or yield a meter from that value.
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
        with mock.patch.object(agy.json, 'loads', side_effect=RecursionError):  # the limit, on any interpreter
            self.assertEqual(agy.read_meters(environ=self.env, command=command), {})
        self.assertEqual(self.prove(), 'stored')
        command = self.fake('import sys\nsys.stdout.write(' + repr(lists) + ')')
        self.assertEqual(agy.refresh(self.root / 'router.json', environ=self.env, command=command), 'failed')
        self.assertEqual((self.usage()['ok'], self.usage()['ranking']), (False, None))

    def test_disagreeing_duplicates_are_dropped(self):
        answer = copy.deepcopy(SAMPLE)
        buckets = answer['command']['data']['groups'][0]['buckets']
        duplicate = dict(buckets[-1], remaining_fraction=0.2)
        buckets.append(duplicate)
        self.assertEqual(set(agy.parse(answer, NOW, NOW + 2)), KEYS - {'claude:5h'})

    def test_read_meters_runs_the_fake_command(self):
        command = self.fake('print(' + repr(json.dumps(SAMPLE)) + ')')
        meters = agy.read_meters(environ=self.env, command=command)
        self.assertEqual(set(meters), KEYS)
        for meter in meters.values():
            self.assertLessEqual(meter['earliest'], meter['latest'])
            self.assertLess(abs(time.time() - meter['earliest']), 10)
            self.assertLess(abs(time.time() - meter['latest']), 10)

    def test_chunked_and_oversized_output(self):
        raw = json.dumps(SAMPLE)
        command = self.fake('import sys\nfor c in ' + repr(raw) + ':\n sys.stdout.write(c); sys.stdout.flush()')
        self.assertEqual(set(agy.read_meters(environ=self.env, command=command)), KEYS)
        # Valid JSON padded with whitespace: only the size bound can refuse it.
        for size, expected in ((agy.MAX_OUTPUT, KEYS), (agy.MAX_OUTPUT + 1, set())):
            with self.subTest(size=size):
                command = self.fake('import sys\nraw = ' + repr(raw) + '\nsys.stdout.write(raw + " " * ('
                                    + str(size) + ' - len(raw)))')
                self.assertEqual(set(agy.read_meters(environ=self.env, command=command)), expected)

    def test_a_command_that_never_exits_is_killed_at_the_bound(self):
        marker = self.root / 'pgid'
        command = self.fake('import os, time\nopen(' + repr(str(marker)) + ', "w").write(str(os.getpgrp()))\ntime.sleep(60)')
        # The bound also covers interpreter startup. A slow start that never wrote its group gets a longer bound;
        # every attempt must still end within its own bound.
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
        # Python itself adds locale variables on startup, including this macOS setting.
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
