import json
import math
import os
from pathlib import Path
import pwd
import signal
import stat
import sys
import tempfile
import textwrap
import time
import unittest

# Stopping a timed-out reader observes the child without reaping it before signalling the group.
# Keep extra time on older macOS, including its bounded wait if ownership cannot be checked.
STOPPED_WITHIN = 1.5 if hasattr(os, "waitid") else 3.0

from unittest import mock

from runtime.plans.chatgpt import limit as chatgpt_limit, codex as codex_reset
from runtime.accounts import opencode_account
from runtime.selection import usage_balance

NOW = 1_800_000_000


def fake_codex(folder, body):
    """A fake `codex`: `body` runs after the three expected lines are read (prints answers on `out`)."""
    path = Path(folder) / 'codex'
    path.write_text('#!%s\n' % sys.executable + textwrap.dedent('''\
        import json, sys, time
        def out(value):
            print(json.dumps(value), flush=True)
        def read():
            return json.loads(sys.stdin.readline())
        ''') + textwrap.dedent(body))
    path.chmod(0o700)
    return [str(path)]


ANSWER = '''
read(); out({"id": 1, "result": {}})
read(); read()
out({"id": 2, "result": {"rateLimits": json.loads(%r)}})
'''

RESULT = '''
methods = [read().get("method")]
out({"id": 1, "result": {}})
methods += [read().get("method"), read().get("method")]
open(%r, "w").write(json.dumps(methods))
out({"id": 2, "result": json.loads(%r)})
'''
METER = {"used_percent", "earliest", "latest", "reset_at", "duration", "discrete"}
WEEK, FIVE, FORTNIGHT = 10_080, 300, 20_160


class ChatgptLimitTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name).resolve()
        self.state = self.dir / 'state'
        self.state.mkdir(mode=0o700)
        self.env = {'PATH': '/usr/bin:/bin', 'HOME': str(self.dir)}  # no VCW_TEST_HOME: fake runs only

    def window(self, percent, reset):
        return dict(usedPercent=percent, windowDurationMins=300, resetsAt=reset)

    def read(self, body, **kw):
        return codex_reset.read_reset(now=NOW, environ=self.env, command=fake_codex(self.dir, body), **kw)

    def test_mark_uses_codex_reset(self):
        record = chatgpt_limit.mark(self.state, NOW, reader=lambda **kw: NOW + 7200)
        self.assertEqual(record, dict(version=1, marked_at=NOW, until=NOW + 7200, source='codex'))
        self.assertEqual(stat.S_IMODE((self.state / chatgpt_limit.FILE).stat().st_mode), 0o600)

    def test_mark_falls_back_to_four_hours(self):
        for reset in (None, NOW - 5):
            record = chatgpt_limit.mark(self.state, NOW, reader=lambda reset=reset, **kw: reset)
            self.assertEqual((record['until'], record['source']), (NOW + 14400, 'fallback'))

    def test_each_new_limit_gets_four_hours_from_observation(self):
        chatgpt_limit.record(self.state, NOW, NOW * 1000, '1' * 32)
        second = NOW + 60
        chatgpt_limit.record(self.state, second, second * 1000, '2' * 32)
        self.assertEqual(chatgpt_limit.remaining(self.state, second + 14399), 1)
        self.assertIsNone(chatgpt_limit.remaining(self.state, second + 14400))

    def test_mark_bounds_the_reset(self):
        for reset in (NOW + 9 * 86400, (NOW + 7200) * 1000):
            record = chatgpt_limit.mark(self.state, NOW, reader=lambda reset=reset, **kw: reset)
            self.assertEqual((record['until'], record['source']), (NOW + 14400, 'fallback'))

    def test_mark_never_shortens_a_valid_pause(self):
        codex = chatgpt_limit.mark(self.state, NOW, reader=lambda **kw: NOW + 2 * 86400)
        kept = chatgpt_limit.mark(self.state, NOW + 10, reader=lambda **kw: None)
        self.assertEqual(kept, codex)
        self.assertEqual(chatgpt_limit.remaining(self.state, NOW + 10), 2 * 86400 - 10)
        later = chatgpt_limit.mark(self.state, NOW + 20, reader=lambda **kw: NOW + 3 * 86400)
        self.assertEqual(later, dict(version=1, marked_at=NOW + 20, until=NOW + 3 * 86400, source='codex'))
        self.assertEqual(chatgpt_limit.remaining(self.state, NOW + 20), 3 * 86400 - 20)

    def test_mark_replaces_an_expired_or_invalid_pause(self):
        path = self.state / chatgpt_limit.FILE
        for old in (dict(version=1, marked_at=NOW - 7200, until=NOW - 1, source='codex'),
                    dict(version=1, marked_at=NOW, until=NOW + 9 * 86400, source='codex'), '{bad'):
            with self.subTest(old=old):
                path.write_text(old if type(old) is str else json.dumps(old))
                path.chmod(0o600)
                record = chatgpt_limit.mark(self.state, NOW, reader=lambda **kw: None)
                self.assertEqual(record, dict(version=1, marked_at=NOW, until=NOW + 14400, source='fallback'))
                self.assertEqual(json.loads(path.read_text()), record)

    def test_limited_refuses_an_unbounded_file(self):
        path = self.state / chatgpt_limit.FILE
        path.write_text(json.dumps(dict(version=1, marked_at=NOW, until=NOW + 9 * 86400, source='codex')))
        path.chmod(0o600)
        self.assertFalse(chatgpt_limit.limited(self.state, NOW))
        self.assertIsNone(chatgpt_limit.remaining(self.state, NOW))

    def test_limited_window(self):
        self.assertFalse(chatgpt_limit.limited(self.state, NOW))
        chatgpt_limit.mark(self.state, NOW, reader=lambda **kw: NOW + 100)
        self.assertTrue(chatgpt_limit.limited(self.state, NOW))
        self.assertFalse(chatgpt_limit.limited(self.state, NOW + 100))
        self.assertFalse(chatgpt_limit.limited(self.state, NOW - 1))
        path = self.state / chatgpt_limit.FILE
        path.chmod(0o644)
        self.assertFalse(chatgpt_limit.limited(self.state, NOW))
        path.chmod(0o600)
        path.write_text('{bad')
        self.assertFalse(chatgpt_limit.limited(self.state, NOW))

    def test_quota_gate_excludes_only_chatgpt(self):
        chatgpt_limit.mark(self.state, NOW, reader=lambda **kw: NOW + 100)
        anchor = self.state / 'router.json'
        gate = lambda path, pool: opencode_account._quota_gate(  # noqa: E731
            anchor, dict(route=path + ':m', billing_class='included_subscription', pool=pool), NOW)
        self.assertEqual(gate('opencode-chatgpt-subscription', 'chatgpt-subscription'), ('quota_exhausted', 100))
        self.assertEqual(gate('opencode-go-subscription', 'opencode-go-subscription'), (None, None))
        self.assertEqual(gate('opencode-claude-subscription', 'claude-subscription')[0], None)

    def test_read_reset_picks_highest_used_window(self):
        both = json.dumps(dict(primary=self.window(40, NOW + 100), secondary=self.window(90, NOW + 200)))
        self.assertEqual(self.read(ANSWER % (both,)), NOW + 200)
        only = json.dumps(dict(primary=self.window(40, NOW + 100), secondary=None))
        self.assertEqual(self.read(ANSWER % (only,)), NOW + 100)
        past = json.dumps(dict(primary=self.window(40, NOW + 100), secondary=self.window(90, NOW - 1)))
        self.assertEqual(self.read(ANSWER % (past,)), NOW + 100)

    def test_read_reset_error_answer_is_none(self):
        body = 'read(); out({"id": 1, "result": {}})\nread(); read()\nout({"id": 2, "error": {"code": -32600, "message": "x"}})\n'
        self.assertIsNone(self.read(body))
        self.assertIsNone(self.read('print("not json", flush=True)\ntime.sleep(5)\n'))

    def test_read_reset_deeply_nested_answer_is_none(self):
        body = 'read(); out({"id": 1, "result": {}})\nread(); read()\nprint(\'{"id": 2, "result": \' + "[" * 100000 + "]" * 100000 + "}", flush=True)\n'
        self.assertIsNone(self.read(body))

    def test_read_reset_refuses_under_test_home_and_never_reads_auth(self):
        marker = self.dir / 'spawned'
        command = fake_codex(self.dir, 'open(%r, "w").close()\n' % str(marker))
        self.assertIsNone(codex_reset.read_reset(now=NOW, environ=dict(self.env, VCW_TEST_HOME=str(self.dir)),
                                                 command=command))
        self.assertFalse(marker.exists())
        self.assertIsNone(codex_reset.read_reset(now=NOW, environ=dict(self.env, VCW_TEST_HOME='/x')))
        opened = []
        sys.addaudithook(lambda event, args: opened.append(str(args[0])) if event == 'open' else None)
        both = json.dumps(dict(primary=self.window(40, NOW + 100)))
        self.assertEqual(self.read(ANSWER % (both,)), NOW + 100)
        self.assertFalse([path for path in opened if path.endswith('auth.json')])

    def test_read_reset_times_out(self):
        pidfile = self.dir / 'pid'
        body = 'import os\nopen(%r, "w").write(str(os.getpid()))\ntime.sleep(60)\n' % str(pidfile)
        start = time.monotonic()
        self.assertIsNone(self.read(body, timeout=0.5))
        self.assertLess(time.monotonic() - start, STOPPED_WITHIN)
        pid = int(pidfile.read_text())
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    BINDING = ("a" * 32, "b" * 32)

    def batch(self, at, **windows):
        """A stored quota batch read at `at`: `week=(used, left)`, `five=(used, left)`."""
        length = dict(week=("7d", 604_800), five=("5h", 18_000))
        meters = {length[name][0]: dict(used_percent=used, earliest=at, latest=at, reset_at=at + left,
                                        duration=length[name][1], discrete=True)
                  for name, (used, left) in windows.items()}
        return dict(earliest=at, latest=at, meters=meters)

    def test_a_full_window_starts_a_codex_pause_until_the_latest_full_reset(self):
        batch = self.batch(NOW, week=(100, 86_400), five=(100, 3600))
        record = chatgpt_limit.from_reading(self.state, self.BINDING, batch, NOW)
        self.assertEqual((record["source"], record["until"], record["binding"]),
                         ("codex", NOW + 86_400, list(self.BINDING)))
        self.assertEqual(record["reference"]["window"], "7d")
        self.assertEqual(record["reference"]["siblings"], ["5h"])
        self.assertEqual(chatgpt_limit.remaining(self.state, NOW, binding=self.BINDING), 86_400)
        self.assertEqual(stat.S_IMODE((self.state / chatgpt_limit.FILE).stat().st_mode), 0o600)

    def test_a_reading_without_a_usable_full_window_starts_nothing(self):
        stale = self.batch(NOW - 900, week=(100, 86_400))
        mismatched = self.batch(NOW, week=(100, 86_400), five=(40, 3600))
        mismatched["meters"]["5h"]["earliest"] = NOW - 1
        unverified = self.batch(NOW, week=(100, 86_400))
        unverified["meters"]["duration:1209600"] = dict(unverified["meters"].pop("7d"), duration=1_209_600,
                                                        discrete=False)
        too_far = self.batch(NOW, week=(100, 604_800 + 61))  # later than a weekly window allows
        for batch in (None, {}, self.batch(NOW, week=(99, 86_400)), self.batch(NOW, week=(100, 0)), stale, mismatched,
                      unverified, too_far):
            with self.subTest(batch=batch):
                self.assertIsNone(chatgpt_limit.from_reading(self.state, self.BINDING, batch, NOW))
                self.assertFalse((self.state / chatgpt_limit.FILE).exists())

    def test_a_reading_lengthens_a_pause_and_never_shortens_one(self):
        chatgpt_limit.record(self.state, NOW, NOW * 1000, "1" * 32)  # a four-hour fallback
        at = NOW + 120
        self.assertIsNone(chatgpt_limit.from_reading(self.state, self.BINDING, self.batch(at, five=(100, 3600)), at))
        self.assertEqual(chatgpt_limit._valid(self.state, at)["source"], "fallback")
        record = chatgpt_limit.from_reading(self.state, self.BINDING, self.batch(at, week=(100, 86_400)), at)
        self.assertEqual((record["source"], record["until"]), ("codex", at + 86_400))
        self.assertEqual(record["observed_at_ms"], at * 1000)  # the watermark never moves backwards
        self.assertIsNone(chatgpt_limit.from_reading(self.state, self.BINDING, self.batch(at, week=(100, 86_400)), at))

    def test_a_full_reading_after_an_early_release_pauses_again(self):
        first = chatgpt_limit.from_reading(self.state, self.BINDING, self.batch(NOW, week=(100, 86_400)), NOW)
        at = NOW + 120
        healthy = self.batch(at, week=(5, 86_280))
        with mock.patch("time.time", return_value=at):
            released = chatgpt_limit.apply(self.state, first, self.BINDING, healthy["meters"], at,
                                           time.monotonic() + 5)
        self.assertIsNotNone(released)
        self.assertIsNone(chatgpt_limit.remaining(self.state, at, binding=self.BINDING))
        later = at + 120
        again = chatgpt_limit.from_reading(self.state, self.BINDING, self.batch(later, week=(100, 86_160)), later)
        self.assertEqual(again["until"], NOW + 86_400)
        self.assertEqual(chatgpt_limit.remaining(self.state, later, binding=self.BINDING), 86_160)

    def test_a_reading_no_newer_than_the_release_does_not_pause_again(self):
        first = chatgpt_limit.from_reading(self.state, self.BINDING, self.batch(NOW, week=(100, 86_400)), NOW)
        at = NOW + 120
        with mock.patch("time.time", return_value=at):
            chatgpt_limit.apply(self.state, first, self.BINDING, self.batch(at, week=(5, 86_280))["meters"], at,
                                time.monotonic() + 5)
        for read_at in (NOW + 60, at):  # read before the release proof, and in its own second
            with self.subTest(read_at=read_at):
                older = self.batch(read_at, week=(100, NOW + 86_400 - read_at))
                self.assertIsNone(chatgpt_limit.from_reading(self.state, self.BINDING, older, at + 1))
                self.assertIsNone(chatgpt_limit.remaining(self.state, at + 1, binding=self.BINDING))

    def test_a_read_end_rounded_up_does_not_hide_a_limit_error_of_that_second(self):
        batch = self.batch(NOW, week=(100, 86_400))
        batch["latest"] = batch["meters"]["7d"]["latest"] = NOW + 1  # the reader rounds the read's end up
        record = chatgpt_limit.from_reading(self.state, self.BINDING, batch, NOW)
        self.assertEqual((record["marked_at"], record["observed_at_ms"]), (NOW, NOW * 1000))
        _, floor = chatgpt_limit.record(self.state, NOW, NOW * 1000 + 500, "3" * 32)
        self.assertEqual(floor, NOW + 86_400)  # the limit error was accepted, and the longer deadline kept


class CodexWindowsTest(unittest.TestCase):
    """`read_windows`: ranking meters of the exact `codex` bucket, keyed by duration and stamped around the exchange."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name).resolve()
        self.env = {'PATH': '/usr/bin:/bin', 'HOME': str(self.dir)}  # no VCW_TEST_HOME: fake runs only
        self.methods = self.dir / 'methods.json'

    def window(self, percent, minutes, left):
        return dict(usedPercent=percent, windowDurationMins=minutes, resetsAt=NOW + left)

    def bucket(self, *windows, limit='codex', **extra):
        """A rate-limit snapshot; the first window sits in `primary`, whatever its length."""
        slots = dict(zip(('primary', 'secondary'), windows))
        return dict(limitId=limit, primary=slots.get('primary'), secondary=slots.get('secondary'), **extra)

    def read(self, result, *, clock=(NOW, NOW), **kw):
        """The meters of one fake exchange answering `result`; `clock` is the time before and after it."""
        times = list(clock)
        command = fake_codex(self.dir, RESULT % (str(self.methods), json.dumps(result)))
        with mock.patch('time.time', side_effect=lambda: times.pop(0) if len(times) > 1 else times[0]):
            return codex_reset.read_windows(environ=self.env, command=command, **kw)

    def by_id(self, *windows, **extra):
        return dict(rateLimits=self.bucket(limit=None), rateLimitsByLimitId=dict(codex=self.bucket(*windows, **extra)))

    def test_meters_are_keyed_by_duration_not_by_slot_and_stamped_around_the_exchange(self):
        # The weekly window sits in `primary` and the 5-hour one in `secondary`: the slot names decide nothing.
        result = self.by_id(self.window(90, WEEK, 7200), self.window(25.5, FIVE, 3600))
        hints = self.read(result, clock=(NOW + 0.9, NOW + 2.1))
        self.assertEqual(sorted(hints), ['5h', '7d'])
        self.assertEqual(hints['7d']['used_percent'], 90)
        self.assertEqual((hints['5h']['used_percent'], hints['5h']['duration']), (25.5, 18_000))
        self.assertEqual((hints['7d']['earliest'], hints['7d']['latest']), (NOW, NOW + 3))
        self.assertEqual((hints['7d']['reset_at'], hints['7d']['duration']), (NOW + 7200, 604_800))
        self.assertTrue(all(hints[key]['discrete'] is True and set(hints[key]) == METER for key in hints))
        self.assertTrue(all(usage_balance.fresh_meter(value, now=NOW + 3) for value in hints.values()))
        self.assertEqual(json.loads(self.methods.read_text()), ['initialize', 'initialized', 'account/rateLimits/read'])

    def test_another_duration_protects_headroom_and_never_scores(self):
        scored = {}
        for used in (85, 98):
            hints = self.read(self.by_id(self.window(90, WEEK, 7200), self.window(used, FORTNIGHT, 10 * 86400)))
            extra = hints['duration:1209600']
            self.assertEqual((extra['discrete'], extra['duration'], extra['used_percent']), (False, 1_209_600, used))
            scored[used] = usage_balance.expiry_score('chatgpt', hints, now=NOW)
        self.assertAlmostEqual(scored[85], 8.4)
        self.assertEqual(scored[98], 1)

    def test_only_the_exact_codex_bucket_is_read(self):
        weekly = self.window(90, WEEK, 7200)
        other = dict(rateLimits=self.bucket(weekly, limit='codex_other'),
                     rateLimitsByLimitId=dict(codex_other=self.bucket(weekly, limit='codex_other')))
        unnamed = dict(rateLimits=self.bucket(weekly, limit=None))  # slots alone never identify the plan bucket
        mislabeled = dict(rateLimitsByLimitId=dict(codex=self.bucket(weekly, limit='codex_other')))
        broken = dict(rateLimits=self.bucket(weekly), rateLimitsByLimitId=dict(codex='x'))
        # The map key alone proves no scope: the entry must state `limitId: "codex"` itself. An entry without it is
        # still the preferred view, so the single view never stands in for it.
        absent = dict(primary=weekly, secondary=None)
        missing = dict(rateLimitsByLimitId=dict(codex=absent))
        null = dict(rateLimitsByLimitId=dict(codex=self.bucket(weekly, limit=None)))
        missing_beside_single = dict(rateLimits=self.bucket(weekly), rateLimitsByLimitId=dict(codex=absent))
        null_beside_single = dict(rateLimits=self.bucket(weekly),
                                  rateLimitsByLimitId=dict(codex=self.bucket(weekly, limit=None)))
        for label, result in (('other', other), ('unnamed', unnamed), ('mislabeled', mislabeled), ('broken', broken),
                              ('missing', missing), ('null', null), ('missing beside single', missing_beside_single),
                              ('null beside single', null_beside_single),
                              ('empty text', dict(rateLimitsByLimitId=dict(codex=self.bucket(weekly, limit='')))),
                              ('other case', dict(rateLimitsByLimitId=dict(codex=self.bucket(weekly, limit='Codex')))),
                              ('empty', {}), ('list', dict(rateLimits=[weekly]))):
            with self.subTest(label=label):
                self.assertEqual(self.read(result), {})
        single = dict(rateLimits=self.bucket(weekly), rateLimitsByLimitId=dict(codex_other=self.bucket(weekly)))
        self.assertEqual(self.read(single)['7d']['used_percent'], 90)  # the single view, when it names `codex`

    def test_conflicting_views_of_one_meter_are_not_ranked_and_keep_the_sibling(self):
        five = self.window(40, FIVE, 3600)
        for label, rival in (('percent', self.window(20, WEEK, 7200)), ('reset', self.window(90, WEEK, 7300)),
                             ('invalid', self.window(90, WEEK, -5))):
            with self.subTest(label=label):
                result = dict(rateLimits=self.bucket(rival, five),
                              rateLimitsByLimitId=dict(codex=self.bucket(self.window(90, WEEK, 7200), five)))
                self.assertEqual(sorted(self.read(result)), ['5h'])
        twice = self.by_id(self.window(90, WEEK, 7200), self.window(20, WEEK, 7200))  # one bucket, two claims
        self.assertEqual(self.read(twice), {})
        agreed = dict(rateLimits=self.bucket(self.window(90, WEEK, 7200), five),
                      rateLimitsByLimitId=dict(codex=self.bucket(five, self.window(90, WEEK, 7200))))
        self.assertEqual(sorted(self.read(agreed)), ['5h', '7d'])
        extra = dict(rateLimits=self.bucket(self.window(90, WEEK, 7200), five),
                     rateLimitsByLimitId=dict(codex=self.bucket(five)))
        self.assertEqual(sorted(self.read(extra)), ['5h'])  # the preferred entry decides which meters exist

    def test_quota_evidence_requires_a_consistent_codex_bucket(self):
        weekly = self.window(40, WEEK, 7200)
        five = self.window(10, FIVE, 3600)
        for result, ranked in (
                (dict(rateLimits=self.bucket(weekly, limit='other')), []),
                (dict(rateLimits=self.bucket(weekly), rateLimitsByLimitId=dict(codex={})), []),
                (self.by_id(weekly, {}), ['7d']),
                (dict(rateLimits=self.bucket(self.window(80, WEEK, 7200), five),
                      rateLimitsByLimitId=dict(codex=self.bucket(weekly, five))), ['5h'])):
            with self.subTest(result=result):
                hints, quota = self.read(result, quota=True)
                self.assertEqual(sorted(hints), ranked)
                self.assertIsNone(quota)
        for siblings, keys in (((), ['7d']), ((self.window(100, FORTNIGHT, 800_000),), ['7d', 'duration:1209600'])):
            hints, quota = self.read(self.by_id(weekly, *siblings), quota=True)
            self.assertEqual(sorted(quota), keys)
            self.assertEqual(hints, quota)
            self.assertEqual(json.loads(self.methods.read_text()), ['initialize', 'initialized', 'account/rateLimits/read'])

    def test_a_legacy_pause_needs_an_unambiguous_new_weekly_window(self):
        now = NOW + 120
        fresh = self.by_id(self.window(5, WEEK, 604_860))
        _, meters = self.read(fresh, clock=(now, now), quota=True)
        for span, expected in ((18_060, None), (18_061, now), (604_861, None), (518_400, now)):
            with self.subTest(span=span):
                mark = dict(marked_at=NOW, until=NOW + span, source='codex')
                self.assertEqual(chatgpt_limit.revised_end(mark, None, meters, now=now), expected)
        mark = dict(marked_at=NOW, until=NOW + 518_400, source='codex')
        for result in (self.by_id(self.window(5, WEEK, 518_400)),
                       dict(rateLimits=self.bucket(self.window(5, WEEK, 604_860), limit='other'))):
            _, meters = self.read(result, clock=(now, now), quota=True)
            self.assertIsNone(chatgpt_limit.revised_end(mark, None, meters, now=now))
        _, meters = self.read(fresh, clock=(now, now), quota=True)
        self.assertIsNone(chatgpt_limit.revised_end(dict(mark, source='fallback'), None, meters, now=now))

    def test_a_tracked_pause_requires_newer_evidence_and_respects_other_windows(self):
        now = NOW + 120
        mark = dict(marked_at=NOW, until=NOW + 518_400, source='codex')
        prior = self.read(self.by_id(self.window(100, WEEK, 518_400)))['7d']
        reference = dict(window='7d', meter=prior, siblings=[])
        recovered = self.window(8, WEEK, 518_400)
        earlier = self.window(100, WEEK, 500_000)
        for new_reference, windows, clock, expected in (
                (reference, [recovered], now, now),
                (dict(reference, meter=dict(prior, used_percent=90)), [recovered], now, None),
                (dict(reference, siblings=['5h']), [recovered], now, None),
                (reference, [recovered], NOW, None),
                (reference, [recovered, self.window(100, FORTNIGHT, 800_000)], now, None),
                (reference, [earlier], now, NOW + 500_000),
                (reference, [recovered, self.window(100, FIVE, 4000)], now, NOW + 4000)):
            with self.subTest(windows=windows, clock=clock, expected=expected):
                _, meters = self.read(self.by_id(*windows), clock=(clock, clock), quota=True)
                self.assertEqual(chatgpt_limit.revised_end(mark, new_reference, meters, now=now), expected)

    def test_a_past_reset_or_an_invalid_duration_gives_no_hint(self):
        for label, window in (
                ('past', self.window(50, WEEK, -1)), ('now', self.window(50, WEEK, 0)),
                ('beyond the window', self.window(50, FIVE, 18_000 + 61)),
                ('zero', self.window(50, 0, 3600)), ('negative', self.window(50, -300, 3600)),
                ('bool', self.window(50, True, 30)), ('float', self.window(50, 300.0, 3600)),
                ('text', self.window(50, '300', 3600)), ('missing', dict(usedPercent=50, resetsAt=NOW + 3600)),
                ('huge', self.window(50, 10 ** 12, 3600)),
                ('percent high', self.window(101, WEEK, 7200)), ('percent low', self.window(-1, WEEK, 7200)),
                ('percent bool', self.window(True, WEEK, 7200)), ('percent text', self.window('90', WEEK, 7200)),
                ('percent nan', self.window(float('nan'), WEEK, 7200)),
                ('percent inf', self.window(float('inf'), WEEK, 7200)),
                ('percent huge', self.window(10 ** 400, WEEK, 7200)),
                ('reset huge', dict(usedPercent=50, windowDurationMins=WEEK, resetsAt=10 ** 400)),
                ('reset float', dict(usedPercent=50, windowDurationMins=WEEK, resetsAt=NOW + 7200.5)),
                ('reset ms', dict(usedPercent=50, windowDurationMins=WEEK, resetsAt=(NOW + 7200) * 1000))):
            with self.subTest(label=label):
                self.assertEqual(self.read(self.by_id(window)), {})
        partial = self.read(self.by_id(self.window(50, WEEK, -1), self.window(40, FIVE, 3600)))
        self.assertEqual(sorted(partial), ['5h'])  # the valid sibling stands; its weekly sibling is unknown
        self.assertEqual(usage_balance.expiry_score('chatgpt', partial, now=NOW), 1)  # and still vetoes its boost

    def test_credit_and_plan_fields_never_reach_a_meter(self):
        result = self.by_id(self.window(90, WEEK, 7200), credits=dict(balance='PRIVATE-SENTINEL', hasCredits=True),
                            planType='PRIVATE-SENTINEL', limitName='PRIVATE-SENTINEL')
        hints = self.read(result)
        self.assertEqual(set(hints['7d']), METER)
        self.assertNotIn('PRIVATE-SENTINEL', json.dumps(hints))

    def test_failures_and_the_test_home_give_no_hint(self):
        marker = self.dir / 'spawned'
        command = fake_codex(self.dir, 'open(%r, "w").close()\n' % str(marker))
        self.assertEqual(codex_reset.read_windows(environ=dict(self.env, VCW_TEST_HOME=str(self.dir)),
                                                  command=command), {})
        self.assertFalse(marker.exists())
        error = 'read(); out({"id": 1, "result": {}})\nread(); read()\nout({"id": 2, "error": {"code": 1}})\n'
        self.assertEqual(codex_reset.read_windows(environ=self.env, command=fake_codex(self.dir, error)), {})
        start = time.monotonic()
        self.assertEqual(codex_reset.read_windows(environ=self.env, timeout=0.5,
                                                  command=fake_codex(self.dir, 'time.sleep(60)\n')), {})
        self.assertLess(time.monotonic() - start, STOPPED_WITHIN)

    def test_a_child_that_ignores_end_of_input_and_sigterm_is_gone_when_the_read_returns(self):
        pidfile = self.dir / 'pid'
        body = 'import os, signal\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\n' \
               'open(%r, "w").write(str(os.getpid()))\nread()\ntime.sleep(20)\n' % str(pidfile)
        start = time.monotonic()
        self.assertEqual(codex_reset.read_windows(environ=self.env, timeout=0.5, command=fake_codex(self.dir, body)), {})
        self.assertLess(time.monotonic() - start, 3)
        gone = False
        for _ in range(40):  # an orphan is reaped by init a moment after its group is killed
            try:
                os.kill(int(pidfile.read_text()), 0)
                time.sleep(0.05)
            except ProcessLookupError:
                gone = True
                break
        self.assertTrue(gone)

    def test_a_helper_left_in_the_group_is_gone_once_its_launcher_answered_and_exited(self):
        # A launcher that starts a helper in its own process group, answers and exits at once. The helper ignores
        # SIGTERM and SIGHUP and holds no pipe: only the guard, still the leader of that group, can end it.
        facts = self.dir / 'helper.json'
        helper = 'import json, os, signal, sys, time\n' \
                 'signal.signal(signal.SIGTERM, signal.SIG_IGN)\nsignal.signal(signal.SIGHUP, signal.SIG_IGN)\n' \
                 'open(sys.argv[1] + ".new", "w").write(json.dumps(dict(pid=os.getpid(), group=os.getpgrp())))\n' \
                 'os.replace(sys.argv[1] + ".new", sys.argv[1])\ntime.sleep(20)\n'  # a bounded natural exit
        body = 'import os, subprocess\n' \
               'subprocess.Popen([sys.executable, "-c", %r, %r], stdin=subprocess.DEVNULL, ' \
               'stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n' \
               'while not os.path.exists(%r):\n    time.sleep(0.01)\n' % (helper, str(facts), str(facts))
        result = dict(rateLimitsByLimitId=dict(codex=self.bucket(self.window(90, WEEK, 7200))))
        command = fake_codex(self.dir, body + RESULT % (str(self.methods), json.dumps(result)))
        armed = [True]

        def reap():  # one bounded signal to a helper this test left behind; disarmed once it was seen gone
            if armed and facts.exists():
                try:
                    os.kill(json.loads(facts.read_text())['pid'], signal.SIGKILL)
                except (OSError, ValueError, KeyError):
                    pass
        self.addCleanup(reap)
        with mock.patch('time.time', return_value=NOW):
            hints = codex_reset.read_windows(environ=self.env, command=command)
        self.assertEqual(hints['7d']['used_percent'], 90)  # the answer buffered before the launcher exited arrives
        found = json.loads(facts.read_text())
        self.assertNotIn(found['group'], (found['pid'], os.getpgrp()))  # the guard's group, not its own or ours
        end = time.monotonic() + 2  # far inside the five-second bound of the read, whose alarm died with the guard
        while armed and time.monotonic() < end:
            try:
                os.kill(found['pid'], 0)
                time.sleep(0.05)
            except ProcessLookupError:
                armed.clear()
        self.assertFalse(armed, 'the helper outlived its launcher and the read')

    def test_the_guard_adds_one_transient_parent_and_changes_nothing_the_child_sees(self):
        seen = self.dir / 'seen.json'
        body = 'import os, signal\nopen(%r, "w").write(json.dumps(dict(env=sorted(os.environ), cwd=os.getcwd(), ' \
               'argv=sys.argv[1:], parent=os.getppid(), group=os.getpgrp(), pid=os.getpid(), ' \
               'term=signal.getsignal(signal.SIGTERM) == signal.SIG_DFL, ' \
               'alarm=signal.getsignal(signal.SIGALRM) == signal.SIG_DFL)))\n' % str(seen)
        result = dict(rateLimitsByLimitId=dict(codex=self.bucket(self.window(90, WEEK, 7200))))
        command = fake_codex(self.dir, body + RESULT % (str(self.methods), json.dumps(result))) + ['app-server']
        with mock.patch('time.time', return_value=NOW):
            hints = codex_reset.read_windows(environ=dict(self.env, SECRET='PRIVATE-SENTINEL'), command=command)
        self.assertEqual(hints['7d']['used_percent'], 90)
        child = json.loads(seen.read_text())
        self.assertEqual((child['cwd'], child['argv']), ('/', ['app-server']))
        self.assertEqual((child['term'], child['alarm']), (True, True))  # Codex keeps its default signal handling
        self.assertNotIn('SECRET', child['env'])
        self.assertLessEqual(set(child['env']) - {'__CF_USER_TEXT_ENCODING', 'LC_CTYPE'}, set(codex_reset.ENV_ALLOWLIST))
        self.assertNotIn(child['parent'], (os.getpid(), child['pid']))  # the guard, not this process
        self.assertEqual(child['group'], child['parent'])  # in the guard's own group, which is what it kills
        for pid in (child['pid'], child['parent']):
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)  # neither outlives the read

    def test_the_reset_reader_keeps_its_slot_contract_beside_the_window_reader(self):
        result = self.by_id(self.window(90, WEEK, 7200))
        result['rateLimits'] = dict(primary=self.window(40, FIVE, 100), secondary=self.window(90, FIVE, 200))
        command = fake_codex(self.dir, RESULT % (str(self.methods), json.dumps(result)))
        self.assertEqual(codex_reset.read_reset(now=NOW, environ=self.env, command=command), NOW + 200)
        self.assertEqual(self.read(result)['7d']['used_percent'], 90)  # the same answer, read by its named bucket
        del result['rateLimitsByLimitId']['codex']['limitId']  # no stated identity: no hint, the same pause reset
        command = fake_codex(self.dir, RESULT % (str(self.methods), json.dumps(result)))
        self.assertEqual(codex_reset.read_reset(now=NOW, environ=self.env, command=command), NOW + 200)
        self.assertEqual(self.read(result), {})


class CodexFallbackDiagnosticsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name).resolve()
        self.home = self.dir / 'home'
        self.home.mkdir(mode=0o700)
        self.env = {'PATH': '/usr/bin:/bin', 'HOME': str(self.home)}

    def write_codex(self, folder, body, *, mode=0o700):
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / 'codex'
        path.write_text('#!%s\n' % sys.executable + textwrap.dedent('''\
            import json, sys, time
            def out(value):
                print(json.dumps(value), flush=True)
            def read():
                return json.loads(sys.stdin.readline())
            ''') + textwrap.dedent(body))
        path.chmod(mode)
        return path

    def ok_body(self, reset_offset=7200, *, marker=None, sleep=0.0):
        lines = []
        if marker is not None:
            lines.append('open(%r, "a").write("entered\\n")' % str(marker))
        if sleep:
            lines.append('time.sleep(%r)' % sleep)
        lines.append('read(); out({"id": 1, "result": {}})')
        lines.append('read(); read()')
        lines.append(
            'reset = int(time.time()) + %d\n'
            'bucket = {"limitId": "codex", "primary": {"usedPercent": 0, "windowDurationMins": 10080, "resetsAt": reset}}\n'
            'out({"id": 2, "result": {"rateLimits": bucket, "rateLimitsByLimitId": {"codex": bucket}}})' % reset_offset
        )
        return '\n'.join(lines) + '\n'

    def test_path_fallback_hanging_first_binary_uses_second_within_budget(self):
        first, second = self.dir / 'bin1', self.dir / 'bin2'
        self.write_codex(first, 'time.sleep(60)\n')
        self.write_codex(second, self.ok_body(7200))
        env = dict(self.env, PATH=f'{first}:{second}')
        diag = {}
        t0 = time.time()
        start = time.monotonic()
        meters, quota = codex_reset.read_windows(timeout=4.0, environ=env, quota=True, diagnostics=diag)
        elapsed = time.monotonic() - start
        self.assertLess(elapsed, 4.0 + STOPPED_WITHIN)
        self.assertEqual(diag, {})
        self.assertIn('7d', meters)
        self.assertEqual(meters['7d']['used_percent'], 0)
        self.assertIsNotNone(quota)
        self.assertGreaterEqual(meters['7d']['earliest'], math.floor(t0 + 1.5))

        now = int(time.time())
        start = time.monotonic()
        reset = codex_reset.read_reset(now=now, timeout=4.0, environ=env)
        self.assertLess(time.monotonic() - start, 4.0 + STOPPED_WITHIN)
        self.assertIsNotNone(reset)
        self.assertGreater(reset, now)

    def test_path_fallback_fast_exit_leaves_remaining_budget_for_next(self):
        first, second = self.dir / 'bin1', self.dir / 'bin2'
        self.write_codex(first, 'sys.exit(1)\n')
        self.write_codex(second, self.ok_body(7200, sleep=1.8))
        env = dict(self.env, PATH=f'{first}:{second}')
        diag = {}
        start = time.monotonic()
        meters = codex_reset.read_windows(timeout=3.0, environ=env, diagnostics=diag)
        self.assertLess(time.monotonic() - start, 3.0 + STOPPED_WITHIN)
        self.assertIn('7d', meters)
        self.assertEqual(diag, {})

    def test_empty_and_relative_path_never_probe_cwd(self):
        marker = self.dir / 'cwd-entered'
        self.write_codex(self.dir, self.ok_body(7200, marker=marker))
        old_cwd = os.getcwd()
        os.chdir(self.dir)
        self.addCleanup(os.chdir, old_cwd)
        for path_value in ('', 'relative/bin:.'):
            with self.subTest(PATH=path_value):
                diag = {}
                self.assertEqual(codex_reset.read_windows(environ=dict(self.env, PATH=path_value), diagnostics=diag), {})
                self.assertEqual(diag, {'error': 'codex_unavailable'})
                self.assertFalse(marker.exists())

    def test_discovery_deduplicates_realpath_skips_invalid_and_caps_at_three(self):
        log = self.dir / 'tried.log'
        fourth_marker = self.dir / 'fourth-entered'
        d_dir, d_dangling, d_noexec = self.dir / 'b0', self.dir / 'b1', self.dir / 'b2'
        (d_dir / 'codex').mkdir(parents=True)
        d_dangling.mkdir()
        (d_dangling / 'codex').symlink_to(self.dir / 'missing-target')
        self.write_codex(d_noexec, 'sys.exit(1)\n', mode=0o600)

        real1 = self.dir / 'real1'
        p1 = self.write_codex(real1, 'open(%r, "a").write("1\\n"); sys.exit(1)\n' % str(log))
        alias_a, alias_b = self.dir / 'alias_a', self.dir / 'alias_b'
        alias_a.mkdir(); alias_b.mkdir()
        (alias_a / 'codex').symlink_to(p1)
        (alias_b / 'codex').symlink_to(p1)

        d2 = self.dir / 'c2'
        self.write_codex(d2, 'open(%r, "a").write("2\\n"); sys.exit(1)\n' % str(log))
        d3 = self.dir / 'c3'
        self.write_codex(d3, 'open(%r, "a").write("3\\n"); sys.exit(1)\n' % str(log))
        d4 = self.dir / 'c4'
        self.write_codex(d4, self.ok_body(7200, marker=fourth_marker))

        env = dict(self.env, PATH=':'.join(str(p) for p in (d_dir, d_dangling, d_noexec, alias_a, alias_b, d2, d3, d4)))
        diag = {}
        self.assertEqual(codex_reset.read_windows(environ=env, diagnostics=diag), {})
        self.assertEqual(log.read_text().splitlines(), ['1', '2', '3'])
        self.assertFalse(fourth_marker.exists())
        self.assertEqual(diag, {'error': 'codex_exited'})

    def test_zero_remaining_budget_does_not_spawn_second_candidate(self):
        first, second = self.dir / 'bin1', self.dir / 'bin2'
        marker = self.dir / 'second-entered'
        self.write_codex(first, 'time.sleep(60)\n')
        self.write_codex(second, self.ok_body(7200, marker=marker))
        env = dict(self.env, PATH=f'{first}:{second}')
        diag = {}
        self.assertEqual(codex_reset.read_windows(timeout=0.4, environ=env, diagnostics=diag), {})
        self.assertFalse(marker.exists())
        self.assertEqual(diag, {'error': 'codex_timeout'})

    def test_explicit_command_skips_fallback_and_vcw_test_home_refuses_cleanly(self):
        good_dir, bad_dir = self.dir / 'good', self.dir / 'bad'
        marker = self.dir / 'good-entered'
        self.write_codex(good_dir, self.ok_body(7200, marker=marker))
        bad = self.write_codex(bad_dir, 'sys.exit(1)\n')
        env = dict(self.env, PATH=str(good_dir))

        diag = {}
        self.assertEqual(codex_reset.read_windows(environ=env, command=[str(bad)], diagnostics=diag), {})
        self.assertEqual(diag, {'error': 'codex_exited'})
        self.assertFalse(marker.exists())

        diag = {}
        self.assertEqual(codex_reset.read_windows(environ=dict(env, VCW_TEST_HOME=str(self.dir)), diagnostics=diag), {})
        self.assertEqual(diag, {})
        self.assertFalse(marker.exists())

    def test_protocol_success_with_empty_meters_does_not_fall_back(self):
        first, second = self.dir / 'bin1', self.dir / 'bin2'
        marker = self.dir / 'second-entered'
        self.write_codex(first, 'read(); out({"id": 1, "result": {}})\nread(); read()\nout({"id": 2, "result": {"rateLimits": {}}})\n')
        self.write_codex(second, self.ok_body(7200, marker=marker))
        diag = {}
        self.assertEqual(codex_reset.read_windows(environ=dict(self.env, PATH=f'{first}:{second}'), diagnostics=diag), {})
        self.assertFalse(marker.exists())
        self.assertEqual(diag, {})

    def test_macos_bundle_fallback_trust_home_guard_and_end_to_end(self):
        app = self.dir / 'ChatGPT.app'
        bundle_dir = app / 'Contents' / 'Resources' / 'codex-cli' / 'CodexCLI.app' / 'Contents' / 'MacOS'
        bundle_bin = self.write_codex(bundle_dir, self.ok_body(7200), mode=0o755)
        for folder in [app, *list(bundle_dir.parents)]:
            if str(folder).startswith(str(app)):
                folder.chmod(0o755)
        bundle_dir.chmod(0o755)

        self.assertTrue(codex_reset._trusted_fallback(str(bundle_bin), app_root=str(app)))

        # Symlinked app_root rejected
        link_app = self.dir / 'Link.app'
        link_app.symlink_to(app)
        self.assertFalse(codex_reset._trusted_fallback(
            str(link_app / 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'), app_root=str(link_app)))

        # Symlinked intermediate dir (even pointing inside app) rejected
        sym_app = self.dir / 'Sym.app'
        real_sub = sym_app / 'Contents' / 'Real'
        self.write_codex(real_sub, self.ok_body(7200), mode=0o755)
        for d in (sym_app, sym_app / 'Contents', real_sub):
            d.chmod(0o755)
        (sym_app / 'Contents' / 'MacOS').symlink_to(real_sub)
        self.assertFalse(codex_reset._trusted_fallback(str(sym_app / 'Contents/MacOS/codex'), app_root=str(sym_app)))

        # Symlink binary rejected
        sym_bin = bundle_dir / 'codex-link'
        sym_bin.symlink_to(bundle_bin)
        self.assertFalse(codex_reset._trusted_fallback(str(sym_bin), app_root=str(app)))
        sym_bin.unlink()

        # Group/world-writable intermediate dir rejected
        inter = app / 'Contents' / 'Resources'
        inter.chmod(0o775)
        self.assertFalse(codex_reset._trusted_fallback(str(bundle_bin), app_root=str(app)))
        inter.chmod(0o777)
        self.assertFalse(codex_reset._trusted_fallback(str(bundle_bin), app_root=str(app)))
        inter.chmod(0o755)

        # Group/world-writable binary rejected
        bundle_bin.chmod(0o775)
        self.assertFalse(codex_reset._trusted_fallback(str(bundle_bin), app_root=str(app)))
        bundle_bin.chmod(0o755)

        # Wrong owner rejected
        with mock.patch('os.getuid', return_value=os.getuid() + 1):
            self.assertFalse(codex_reset._trusted_fallback(str(bundle_bin), app_root=str(app)))

        # End-to-end bundle fallback via darwin + matching HOME
        fake_pw = mock.Mock(pw_dir=str(self.home))
        with mock.patch.object(codex_reset, 'MACOS_BUNDLE_APP', str(app)), \
                mock.patch.object(codex_reset, 'MACOS_BUNDLE_CODEX', str(bundle_bin)), \
                mock.patch('sys.platform', 'darwin'), \
                mock.patch('pwd.getpwuid', return_value=fake_pw):
            diag = {}
            meters = codex_reset.read_windows(environ={'PATH': '', 'HOME': str(self.home)}, diagnostics=diag)
            self.assertIn('7d', meters)
            self.assertEqual(diag, {})

            # Mismatched temp HOME skips bundle
            other_home = self.dir / 'other-home'
            other_home.mkdir()
            diag = {}
            self.assertEqual(codex_reset.read_windows(environ={'PATH': '', 'HOME': str(other_home)}, diagnostics=diag), {})
            self.assertEqual(diag, {'error': 'codex_unavailable'})

            # Missing HOME skips bundle
            diag = {}
            self.assertEqual(codex_reset.read_windows(environ={'PATH': ''}, diagnostics=diag), {})
            self.assertEqual(diag, {'error': 'codex_unavailable'})

        # Non-darwin skips bundle even when HOME matches
        with mock.patch.object(codex_reset, 'MACOS_BUNDLE_APP', str(app)), \
                mock.patch.object(codex_reset, 'MACOS_BUNDLE_CODEX', str(bundle_bin)), \
                mock.patch('sys.platform', 'linux'), \
                mock.patch('pwd.getpwuid', return_value=fake_pw):
            diag = {}
            self.assertEqual(codex_reset.read_windows(environ={'PATH': '', 'HOME': str(self.home)}, diagnostics=diag), {})
            self.assertEqual(diag, {'error': 'codex_unavailable'})

    def test_read_windows_diagnostics_records_fixed_error_codes(self):
        # codex_unavailable
        diag = {}
        self.assertEqual(codex_reset.read_windows(environ=dict(self.env, PATH=''), diagnostics=diag), {})
        self.assertEqual(diag, {'error': 'codex_unavailable'})

        # codex_home_invalid (fails before spawning candidate)
        marker = self.dir / 'home-invalid-entered'
        good = self.write_codex(self.dir / 'hinv', self.ok_body(7200, marker=marker))
        diag = {}
        self.assertEqual(codex_reset.read_windows(
            environ=dict(self.env, CODEX_HOME='relative/codex'), command=[str(good)], diagnostics=diag), {})
        self.assertEqual(diag, {'error': 'codex_home_invalid'})
        self.assertFalse(marker.exists())

        # codex_timeout
        diag = {}
        t_bin = self.write_codex(self.dir / 't1', 'time.sleep(60)\n')
        self.assertEqual(codex_reset.read_windows(timeout=0.3, environ=self.env, command=[str(t_bin)], diagnostics=diag), {})
        self.assertEqual(diag, {'error': 'codex_timeout'})

        # codex_exited (immediate exit + mid-handshake exit causing BrokenPipeError on write)
        for name, body in (
            ('exit0', 'sys.exit(1)\n'),
            ('pipe', 'read(); out({"id": 1, "result": {}}); sys.exit(0)\n'),
        ):
            diag = {}
            e_bin = self.write_codex(self.dir / name, body)
            self.assertEqual(codex_reset.read_windows(environ=self.env, command=[str(e_bin)], diagnostics=diag), {})
            self.assertEqual(diag, {'error': 'codex_exited'})

        # codex_protocol_invalid (bad JSON + deeply nested RecursionError JSON)
        for name, body in (
            ('badjson', 'read(); print("not-json", flush=True)\n'),
            ('deepjson', 'read(); print("[" * 5000 + "]" * 5000, flush=True)\n'),
        ):
            diag = {}
            p_bin = self.write_codex(self.dir / name, body)
            self.assertEqual(codex_reset.read_windows(environ=self.env, command=[str(p_bin)], diagnostics=diag), {})
            self.assertEqual(diag, {'error': 'codex_protocol_invalid'})

        # codex_protocol_error
        diag = {}
        err_bin = self.write_codex(self.dir / 'perr', 'read(); out({"id": 1, "error": {"code": 1}})\n')
        self.assertEqual(codex_reset.read_windows(environ=self.env, command=[str(err_bin)], diagnostics=diag), {})
        self.assertEqual(diag, {'error': 'codex_protocol_error'})

        # codex_protocol_unexpected (> MAX_MESSAGES notifications)
        diag = {}
        unexp_bin = self.write_codex(
            self.dir / 'punexp', 'read()\nfor _ in range(70): out({"method": "note"})\n')
        self.assertEqual(codex_reset.read_windows(environ=self.env, command=[str(unexp_bin)], diagnostics=diag), {})
        self.assertEqual(diag, {'error': 'codex_protocol_unexpected'})

        self.assertEqual(codex_reset.ERRORS, frozenset({
            'codex_unavailable', 'codex_home_invalid', 'codex_timeout', 'codex_exited',
            'codex_protocol_invalid', 'codex_protocol_error', 'codex_protocol_unexpected',
        }))


if __name__ == '__main__':
    unittest.main()
