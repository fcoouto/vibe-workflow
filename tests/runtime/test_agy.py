import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

from runtime import storage
import runtime.plans.antigravity.agy as agy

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
                   ('reset_time', '2026-12-12T12:00:00')]
        for field, value in changes:
            with self.subTest(field=field, value=value):
                answer = copy.deepcopy(SAMPLE)
                answer['command']['data']['groups'][0]['buckets'][3][field] = value
                self.assertEqual(set(agy.parse(answer, NOW, NOW + 2)), KEYS - {'claude:5h'})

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
        command = self.fake('import sys\nsys.stdout.write("x" * ' + str((256 << 10) + 1) + ')')
        self.assertEqual(agy.read_meters(environ=self.env, command=command), {})

    def test_a_command_that_never_exits_is_killed_at_the_bound(self):
        marker = self.root / 'pgid'
        command = self.fake('import os, time\nopen(' + repr(str(marker)) + ', "w").write(str(os.getpgrp()))\ntime.sleep(60)')
        start = time.monotonic()
        self.assertEqual(agy.read_meters(timeout=0.5, environ=self.env, command=command), {})
        self.assertLess(time.monotonic() - start, 3)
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
