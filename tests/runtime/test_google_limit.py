import json
import os
from contextlib import contextmanager
from pathlib import Path
import stat
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

from runtime.plans.google import limit as google_limit
from runtime.accounts import opencode_account
from runtime import storage

NOW = 1_800_000_000
DAY = 86400
BINDING = ('a' * 32, 'b' * 32)
OTHER = ('c' * 32, 'd' * 32)


def event(number):
    return '%032x' % number


class GoogleLimitTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()
        # A frozen wall and monotonic clock. Only `race` moves them, so explicit-`now` tests never see a second boundary.
        self.wall, self.mono = {'now': NOW}, {'now': 0.0}
        patch = mock.patch.object(google_limit, 'time', SimpleNamespace(
            time=lambda: self.wall['now'], monotonic=lambda: self.mono['now']))
        patch.start()
        self.addCleanup(patch.stop)
        # The account reader shares the same frozen wall clock, so its freshness rule is exact in these tests.
        reader = mock.patch.object(opencode_account, 'time', SimpleNamespace(
            time=lambda: self.wall['now'], monotonic=time.monotonic, sleep=time.sleep))
        reader.start()
        self.addCleanup(reader.stop)

    def store(self):
        """A fresh private state directory."""
        return Path(tempfile.mkdtemp(dir=self.root))

    def mark(self, state, now, *, kind='quota', number=1, observed=None, retry=None, binding=BINDING):
        return google_limit.record(state, now, kind=kind, observed_at_ms=now * 1000 if observed is None else observed,
                                   event_id=event(number), binding=binding, retry_after_seconds=retry)

    def clear(self, state, now, *, number=2, observed=None, binding=BINDING):
        return google_limit.clear(state, now, observed_at_ms=now * 1000 if observed is None else observed,
                                  event_id=event(number), binding=binding)

    def status(self, state, now, binding=BINDING):
        return google_limit.status(state, now, binding=binding)

    def stored(self, state):
        return json.loads((state / google_limit.FILE).read_text())

    def write_raw(self, state, value):
        path = state / google_limit.FILE
        path.write_text(value if type(value) is str else json.dumps(value))
        path.chmod(0o600)

    def race(self, state, *, delayed, holder_writes, wall_after=NOW, mono_after=0.0):
        """Start the delayed writer while the holder owns the lock, then publish state and advance the clocks."""
        waiting, outcome = threading.Event(), {}
        locked = storage._locked

        @contextmanager
        def signaled_lock(*args, **kwargs):
            waiting.set()
            with locked(*args, **kwargs) as path:
                yield path

        def run():
            try:
                outcome['value'] = delayed()
            except Exception as error:  # surfaced below, in the test thread
                outcome['error'] = error

        with locked(state / google_limit.FILE, lock=google_limit.LOCK) as path:
            with mock.patch.object(storage, '_locked', signaled_lock):
                worker = threading.Thread(target=run)
                worker.start()
                self.assertTrue(waiting.wait(5))
                holder_writes(path)
                self.wall['now'], self.mono['now'] = wall_after, mono_after
        worker.join(5)
        self.assertFalse(worker.is_alive())
        if 'error' in outcome:
            raise outcome['error']
        return outcome['value']

    def test_record_honors_google_reset_countdown_up_to_31_days(self):
        state = self.store()
        record = self.mark(state, NOW, retry=25 * DAY)
        self.assertEqual(record['source'], 'google')
        self.assertEqual(self.status(state, NOW), ('quota', 25 * DAY))
        self.assertEqual(stat.S_IMODE((state / google_limit.FILE).stat().st_mode), 0o600)

    def test_record_accepts_reset_bounds_inclusively(self):
        for retry in (google_limit.MIN_RESET, google_limit.MAX_PAUSE):
            with self.subTest(retry=retry):
                state = self.store()
                self.assertEqual(self.mark(state, NOW, retry=retry)['source'], 'google')
                self.assertEqual(self.status(state, NOW), ('quota', retry))

    def test_record_falls_back_to_four_hours_when_retry_absent_or_out_of_range(self):
        for retry in (None, 0, 299, google_limit.MAX_PAUSE + 1, float(DAY)):
            with self.subTest(retry=retry):
                state = self.store()
                record = self.mark(state, NOW, retry=retry)
                self.assertEqual(record['source'], 'fallback')
                self.assertEqual(record['until'], record['marked_at'] + 14400)
                self.assertEqual(self.status(state, NOW), ('quota', 14400))

    def test_each_new_quota_failure_gets_four_hours_from_observation(self):
        state = self.store()
        self.mark(state, NOW)
        second = NOW + 60
        self.mark(state, second, number=2)
        self.assertEqual(self.status(state, second + 14399), ('quota', 1))
        self.assertEqual(self.status(state, second + 14400), (None, None))

    def test_legacy_quota_fallback_keeps_its_original_deadline_across_a_shorter_reset(self):
        state = self.store()
        self.write_raw(state, dict(self.mark(state, NOW), until=NOW + 3600))
        self.mark(state, NOW + 60, number=2, retry=600)
        self.assertEqual(self.status(state, NOW + 3599), ('quota', 1))
        self.assertEqual(self.status(state, NOW + 3600), (None, None))

    def test_record_never_shortens_active_same_kind_pause(self):
        state = self.store()
        long = self.mark(state, NOW, retry=14 * DAY)
        later = self.mark(state, NOW + 60, number=3, observed=(NOW + 60) * 1000)
        self.assertEqual(later['until'], long['until'])
        self.assertEqual(later['source'], 'google')
        self.assertEqual(later['observed_at_ms'], (NOW + 60) * 1000)
        self.assertEqual(self.status(state, NOW + 60), ('quota', long['until'] - NOW - 60))

    def test_record_ineligible_uses_one_hour_fallback_and_reports_ineligible_status(self):
        state = self.store()
        record = self.mark(state, NOW, kind='ineligible', retry=DAY)
        self.assertEqual(record['until'], NOW + 3600)
        self.assertEqual(record['source'], 'fallback')
        self.assertEqual(self.status(state, NOW), ('ineligible', None))

    def test_newer_kind_replaces_active_pause(self):
        state = self.store()
        self.mark(state, NOW, retry=14 * DAY)
        ineligible = self.mark(state, NOW + 60, kind='ineligible', number=3, observed=(NOW + 60) * 1000)
        self.assertEqual(ineligible['until'], NOW + 60 + 3600)
        self.assertEqual(self.status(state, NOW + 60), ('ineligible', None))
        quota = self.mark(state, NOW + 120, number=4, observed=(NOW + 120) * 1000, retry=5 * DAY)
        self.assertEqual(quota['until'], NOW + 120 + 5 * DAY)
        self.assertEqual(self.status(state, NOW + 120), ('quota', 5 * DAY))

    def test_binding_isolation_ignores_other_accounts_and_overwrites_on_new_binding(self):
        state = self.store()
        self.mark(state, NOW)
        self.assertEqual(self.status(state, NOW, binding=OTHER), (None, None))
        self.assertEqual(self.status(state, NOW, binding=None), (None, None))
        self.mark(state, NOW + 1, number=3, binding=OTHER)
        self.assertEqual(self.stored(state)['binding'], list(OTHER))
        self.assertEqual(self.status(state, NOW + 1, binding=BINDING), (None, None))
        self.assertEqual(self.status(state, NOW + 1, binding=OTHER), ('quota', 14400))

    def test_clear_writes_tombstone_and_blocks_older_stale_mark(self):
        state = self.store()
        self.mark(state, NOW, retry=DAY)
        tombstone = self.clear(state, NOW + 5)
        self.assertIs(tombstone['cleared'], True)
        self.assertEqual(self.stored(state), tombstone)
        self.assertEqual(self.status(state, NOW + 5), (None, None))
        self.assertIs(google_limit.active_pause(state, NOW + 5), False)
        lagging = self.mark(state, NOW + 5, number=3, observed=(NOW + 2) * 1000, retry=DAY)
        self.assertIs(lagging['cleared'], True)
        self.assertEqual(self.stored(state), tombstone)
        self.assertEqual(self.status(state, NOW + 5), (None, None))
        self.mark(state, NOW + 10, number=4, retry=DAY)
        self.assertEqual(self.status(state, NOW + 10), ('quota', DAY))

    def test_clear_ignores_stale_wrong_binding_or_already_expired(self):
        state = self.store()
        self.mark(state, NOW, retry=DAY)
        before = (state / google_limit.FILE).read_bytes()
        self.assertIsNone(self.clear(state, NOW + 1, observed=NOW * 1000))
        self.assertIsNone(self.clear(state, NOW + 1, number=1))
        self.assertIsNone(self.clear(state, NOW + 1, binding=OTHER))
        self.assertEqual((state / google_limit.FILE).read_bytes(), before)
        self.assertEqual(self.status(state, NOW + 1), ('quota', DAY - 1))
        self.assertIsNone(self.clear(state, NOW + DAY))
        self.assertEqual((state / google_limit.FILE).read_bytes(), before)
        self.assertIsNone(self.clear(self.store(), NOW))

    def test_record_and_clear_reject_future_observed_at_ms(self):
        state = self.store()
        with self.assertRaises(ValueError):
            self.mark(state, NOW, observed=(NOW + 1) * 1000)
        with self.assertRaises(ValueError):
            self.clear(state, NOW, observed=(NOW + 1) * 1000)
        self.assertFalse((state / google_limit.FILE).exists())
        self.mark(state, NOW)
        self.assertIsNotNone(self.clear(state, NOW + 1))

    def test_explicit_now_rejects_future_observation_when_clock_ticks(self):
        for operation in ('record', 'clear'):
            with self.subTest(operation=operation):
                state = self.store()
                self.mark(state, NOW)
                before = self.stored(state)
                clock = mock.Mock(side_effect=[NOW, NOW + 1])
                with mock.patch.object(google_limit, 'time', SimpleNamespace(time=clock, monotonic=lambda: 0.0)):
                    with self.assertRaises(ValueError):
                        if operation == 'record':
                            self.mark(state, NOW, number=3, observed=(NOW + 1) * 1000)
                        else:
                            self.clear(state, NOW, observed=(NOW + 1) * 1000)
                self.assertEqual(self.stored(state), before)

    def test_pre_call_delay_preserves_newer_tombstone(self):
        state = self.store()
        self.mark(state, NOW - 1)
        self.wall['now'] = NOW + 1
        tombstone = self.clear(state, NOW + 1)
        self.assertEqual(self.mark(state, NOW, number=3), tombstone)
        self.assertEqual(self.stored(state), tombstone)

    def test_explicit_now_rejects_future_observation_after_lock_wait(self):
        for operation in ('record', 'clear'):
            with self.subTest(operation=operation):
                state = self.store()
                before = self.mark(state, NOW)
                def delayed():
                    if operation == 'record':
                        return self.mark(state, NOW, number=3, observed=(NOW + 1) * 1000)
                    return self.clear(state, NOW, observed=(NOW + 1) * 1000)
                with self.assertRaises(ValueError):
                    self.race(state, delayed=delayed, holder_writes=lambda path: None, wall_after=NOW + 1)
                self.assertEqual(self.stored(state), before)
                self.wall['now'] = NOW

    def test_record_ignores_stale_and_duplicate_marks(self):
        state = self.store()
        first = self.mark(state, NOW, retry=DAY)
        self.assertEqual(self.mark(state, NOW + 1, number=1, retry=7 * DAY), first)
        self.assertEqual(self.mark(state, NOW + 1, number=5, observed=(NOW - 1) * 1000, retry=7 * DAY), first)
        self.assertEqual(self.stored(state), first)

    def test_record_rejects_invalid_inputs(self):
        state = self.store()
        valid = dict(kind='quota', observed_at_ms=NOW * 1000, event_id=event(1), binding=BINDING)
        for name, value in (('kind', 'burst'), ('observed_at_ms', 0), ('observed_at_ms', True),
                            ('event_id', 'E' * 32), ('binding', ('A' * 32, 'b' * 32)), ('binding', ('a' * 32,))):
            with self.subTest(name=name, value=value):
                with self.assertRaises(ValueError):
                    google_limit.record(state, NOW, **{**valid, name: value})

    def test_malformed_store_fails_closed_and_is_replaced_by_record(self):
        valid = dict(version=1, cleared=False, kind='quota', source='google', marked_at=NOW, until=NOW + DAY,
                     observed_at_ms=NOW * 1000, event_id=event(1), binding=list(BINDING))
        cases = ('{not json', dict(valid, version=2), dict(valid, version=True), dict(valid, cleared='no'),
                 dict(valid, kind='burst'), dict(valid, kind='ineligible'), dict(valid, until=NOW + 10),
                 dict(valid, kind='ineligible', source='fallback', until=NOW + 14400),
                 dict(valid, source='fallback', until=NOW + 7200),
                 dict(valid, binding=['A' * 32, 'b' * 32]), dict(valid, extra=1), dict(valid, marked_at=NOW + 1),
                 {key: value for key, value in valid.items() if key != 'until'}, [valid])
        for value in cases:
            with self.subTest(value=value):
                state = self.store()
                self.write_raw(state, value)
                self.assertEqual(self.status(state, NOW), (None, None))
                self.assertIs(google_limit.active_pause(state, NOW), False)
        state = self.store()
        self.write_raw(state, '{not json')
        self.mark(state, NOW)
        self.assertEqual(self.status(state, NOW), ('quota', 14400))

    def future_watermarks(self):
        """An active record and a tombstone whose `observed_at_ms` lies one second past `now`."""
        pause = dict(version=1, cleared=False, kind='quota', source='google', marked_at=NOW, until=NOW + DAY,
                     observed_at_ms=(NOW + 1) * 1000, event_id=event(7), binding=list(BINDING))
        tombstone = dict(version=1, cleared=True, observed_at_ms=(NOW + 1) * 1000, event_id=event(7),
                         binding=list(BINDING))
        return pause, tombstone

    def test_future_watermarked_active_record_cannot_suppress_mark_or_clear(self):
        state = self.store()
        self.write_raw(state, self.future_watermarks()[0])
        self.assertEqual(self.status(state, NOW), (None, None))
        self.assertIs(google_limit.active_pause(state, NOW), False)
        self.mark(state, NOW, number=3)
        self.assertEqual(self.status(state, NOW), ('quota', 14400))
        self.assertIsNotNone(self.clear(state, NOW + 1, number=4))
        self.assertEqual(self.status(state, NOW + 1), (None, None))

    def test_future_watermarked_tombstone_cannot_suppress_mark_or_clear(self):
        state = self.store()
        self.write_raw(state, self.future_watermarks()[1])
        self.assertEqual(self.status(state, NOW), (None, None))
        self.mark(state, NOW, number=3)
        self.assertEqual(self.status(state, NOW), ('quota', 14400))
        self.assertIsNotNone(self.clear(state, NOW + 1, number=4))
        self.assertEqual(self.status(state, NOW + 1), (None, None))

    def test_delayed_record_with_explicit_now_cannot_overwrite_newer_tombstone(self):
        state = self.store()
        self.mark(state, NOW - 10, retry=DAY)
        tombstone = dict(version=1, cleared=True, observed_at_ms=(NOW + 1) * 1000, event_id=event(2),
                         binding=list(BINDING))
        result = self.race(
            state,
            delayed=lambda: google_limit.record(state, NOW, kind='quota', observed_at_ms=NOW * 1000,
                                                event_id=event(5), binding=BINDING),
            holder_writes=lambda path: storage._write(path, tombstone),
            wall_after=NOW + 1)
        self.assertEqual(result, tombstone)
        self.assertEqual(self.stored(state), tombstone)
        self.assertEqual(self.status(state, NOW + 1), (None, None))

    def test_delayed_clear_with_explicit_now_sees_newer_pause_after_lock_wait(self):
        state = self.store()
        newer = dict(version=1, cleared=False, kind='quota', source='google', marked_at=NOW - 1, until=NOW - 1 + DAY,
                     observed_at_ms=(NOW - 1) * 1000, event_id=event(3), binding=list(BINDING))
        result = self.race(
            state,
            delayed=lambda: google_limit.clear(state, NOW, observed_at_ms=NOW * 1000, event_id=event(4),
                                               binding=BINDING),
            holder_writes=lambda path: storage._write(path, newer),
            wall_after=NOW + 2)
        self.assertEqual(result, dict(version=1, cleared=True, observed_at_ms=NOW * 1000, event_id=event(4),
                                      binding=list(BINDING)))
        self.assertEqual(self.status(state, NOW + 2), (None, None))

    def test_far_future_tombstone_is_rejected_after_lock_wait(self):
        state = self.store()
        far = dict(version=1, cleared=True, observed_at_ms=(NOW + 100) * 1000, event_id=event(2), binding=list(BINDING))
        result = self.race(
            state,
            delayed=lambda: google_limit.record(state, NOW, kind='quota', observed_at_ms=NOW * 1000,
                                                event_id=event(5), binding=BINDING),
            holder_writes=lambda path: storage._write(path, far),
            wall_after=NOW + 1)
        self.assertEqual(result['event_id'], event(5))
        self.assertEqual(self.status(state, NOW), ('quota', 14400))

    def test_monotonic_advance_does_not_make_future_tombstone_valid(self):
        state = self.store()
        tombstone = dict(version=1, cleared=True, observed_at_ms=(NOW + 2) * 1000, event_id=event(2),
                         binding=list(BINDING))
        result = self.race(
            state,
            delayed=lambda: google_limit.record(state, NOW, kind='quota', observed_at_ms=NOW * 1000,
                                                event_id=event(5), binding=BINDING),
            holder_writes=lambda path: storage._write(path, tombstone),
            wall_after=NOW, mono_after=2.0)
        self.assertEqual(result['event_id'], event(5))
        self.assertEqual(self.stored(state), result)

    def test_delayed_record_reads_fresh_clock_and_cannot_overwrite_newer_tombstone(self):
        state = self.store()
        self.mark(state, NOW - 10, retry=DAY)
        tombstone = dict(version=1, cleared=True, observed_at_ms=(NOW + 1) * 1000, event_id=event(2),
                         binding=list(BINDING))
        result = self.race(
            state,
            delayed=lambda: google_limit.record(state, None, kind='quota', observed_at_ms=NOW * 1000,
                                                event_id=event(5), binding=BINDING),
            holder_writes=lambda path: storage._write(path, tombstone),
            wall_after=NOW + 1)
        self.assertEqual(result, tombstone)
        self.assertEqual(self.stored(state), tombstone)
        self.assertEqual(self.status(state, NOW + 1), (None, None))

    def test_delayed_clear_reads_fresh_clock_under_the_lock(self):
        state = self.store()
        newer = dict(version=1, cleared=False, kind='quota', source='google', marked_at=NOW + 1, until=NOW + 1 + DAY,
                     observed_at_ms=(NOW + 1) * 1000, event_id=event(3), binding=list(BINDING))
        result = self.race(
            state,
            delayed=lambda: google_limit.clear(state, None, observed_at_ms=(NOW + 2) * 1000, event_id=event(4),
                                               binding=BINDING),
            holder_writes=lambda path: storage._write(path, newer),
            wall_after=NOW + 2)
        self.assertEqual(result, dict(version=1, cleared=True, observed_at_ms=(NOW + 2) * 1000, event_id=event(4),
                                      binding=list(BINDING)))
        self.assertEqual(self.status(state, NOW + 2), (None, None))

    def test_record_for_account_refreshes_when_account_absent_and_skips_when_unproved(self):
        state = self.store()
        settings = state / 'router.json'
        with mock.patch.object(opencode_account, 'refresh', return_value=dict(state='failed')) as refresh:
            answer = google_limit.record_for_account(settings, kind='quota', observed_at_ms=NOW * 1000,
                                                     event_id=event(1), retry_after_seconds=DAY)
        self.assertEqual(answer, {'state': 'skipped'})
        refresh.assert_called_once()
        self.assertEqual(refresh.call_args.kwargs['families'], ('google',))
        self.assertFalse((state / google_limit.FILE).exists())

    def test_record_for_account_marks_the_proved_binding_or_skips_a_newer_tombstone(self):
        state = self.store()
        settings = state / 'router.json'
        account = dict(key=BINDING[0], generation=BINDING[1], observed_at=NOW)
        with mock.patch.object(opencode_account, '_account', return_value=account) as found, \
                mock.patch.object(opencode_account, 'refresh') as refresh:
            answer = google_limit.record_for_account(settings, kind='quota', observed_at_ms=(NOW - 1) * 1000,
                                                     event_id=event(1), retry_after_seconds=DAY)
            self.assertEqual(answer, {'state': 'marked', 'kind': 'quota', 'until': NOW - 1 + DAY, 'source': 'google'})
            self.assertEqual(self.stored(state)['binding'], list(BINDING))
            self.assertIs(self.clear(state, NOW, number=2)['cleared'], True)
            lagging = google_limit.record_for_account(settings, kind='quota', observed_at_ms=(NOW - 1) * 1000,
                                                      event_id=event(3), retry_after_seconds=DAY)
        self.assertEqual(lagging, {'state': 'skipped'})
        refresh.assert_not_called()
        self.assertEqual(found.call_args.args[1:], ('google', NOW))

    def test_clear_for_account_skips_without_refresh_when_unpaused(self):
        state = self.store()
        settings = state / 'router.json'
        with mock.patch.object(opencode_account, 'refresh') as refresh:
            self.assertEqual(google_limit.clear_for_account(settings, observed_at_ms=NOW * 1000, event_id=event(2)),
                             {'state': 'skipped'})
            self.mark(state, NOW - 100, retry=DAY)
            self.clear(state, NOW, number=3)
            self.assertEqual(google_limit.clear_for_account(settings, observed_at_ms=NOW * 1000, event_id=event(4)),
                             {'state': 'skipped'})
        refresh.assert_not_called()

    def sign_in(self, sub):
        """`(command, environ)` for a synthetic `opencode` reader that answers one `google-ai-plan` OAuth credential
        with this `sub`. The reader is a real child process, and the account store is never mocked."""
        fixture = self.root / 'credential.json'
        credential = dict(id='invented-google', integrationID='google-ai-plan', active=True,
                          value=dict(type='oauth', methodID='google', access='ACCESS-SENTINEL',
                                     refresh='REFRESH-SENTINEL', metadata=dict(sub=sub)))
        fixture.write_text(json.dumps(dict(mode='opencode', trace=str(self.root / 'trace.jsonl'),
                                           answers={'/api/credential': dict(data=[credential])})))
        command = [sys.executable, str(Path(__file__).with_name('native_reader.py')), str(fixture)]
        return command, dict(PATH='/usr/bin:/bin', HOME=str(self.root))

    def credential_reads(self):
        return (self.root / 'trace.jsonl').read_text().count('/api/credential')

    def seed_pause(self, settings, sub):
        """A `sub` account proved 1000 s before NOW (stale by NOW), with a 14-day pause recorded against it."""
        command, environ = self.sign_in(sub)
        self.wall['now'] = NOW - 1000
        self.assertEqual(opencode_account.refresh(settings, families=('google',), command=command,
                                                  environ=environ)['state'], 'stored')
        account = opencode_account._account(settings, 'google', NOW - 1000)
        self.assertEqual(google_limit.record_for_account(settings, kind='quota', observed_at_ms=(NOW - 1000) * 1000,
                                                         event_id=event(1), retry_after_seconds=14 * DAY,
                                                         command=command, environ=environ)['state'], 'marked')
        self.wall['now'] = NOW
        self.assertIsNone(opencode_account._account(settings, 'google', NOW))  # the proof is stale now
        return (account['key'], account['generation']), command, environ

    def test_clear_for_account_refreshes_stale_account_to_clear_multiday_pause(self):
        state = self.store()
        settings = state / 'router.json'
        binding, command, environ = self.seed_pause(settings, 'sub-1')
        self.assertEqual(google_limit.clear_for_account(settings, observed_at_ms=NOW * 1000, event_id=event(2),
                                                        command=command, environ=environ), {'state': 'cleared'})
        self.assertEqual(self.credential_reads(), 2)  # the seeding read, then one stale-account refresh
        self.assertEqual(self.stored(state)['binding'], list(binding))  # continuity kept: the same generation
        self.assertIs(self.stored(state)['cleared'], True)
        self.assertEqual(self.status(state, NOW), (None, None))

    def test_clear_for_account_tombstones_the_pause_orphaned_by_an_account_switch(self):
        state = self.store()
        settings = state / 'router.json'
        binding, _command, _environ = self.seed_pause(settings, 'sub-1')
        command, environ = self.sign_in('sub-2')
        self.assertEqual(google_limit.clear_for_account(settings, observed_at_ms=NOW * 1000, event_id=event(2),
                                                        command=command, environ=environ), {'state': 'cleared'})
        current = opencode_account._account(settings, 'google', NOW)
        self.assertNotEqual((current['key'], current['generation']), binding)
        self.assertEqual(self.stored(state), dict(version=1, cleared=True, observed_at_ms=NOW * 1000,
                                                  event_id=event(2),
                                                  binding=[current['key'], current['generation']]))
        self.assertIs(google_limit.active_pause(state, NOW), False)
        reads = self.credential_reads()
        self.assertEqual(google_limit.clear_for_account(settings, observed_at_ms=NOW * 1000, event_id=event(3),
                                                        command=command, environ=environ), {'state': 'skipped'})
        self.assertEqual(self.credential_reads(), reads)

    def test_stale_binding_replacement_needs_a_passing_proof_and_a_new_event(self):
        state = self.store()
        self.mark(state, NOW, retry=DAY)
        before = self.stored(state)

        def attempt(number=2, verify=None):
            return google_limit.clear(state, NOW + 1, observed_at_ms=NOW * 1000, event_id=event(number),
                                      binding=OTHER, verify=verify, replace_stale_binding=True)

        self.assertIsNone(attempt())
        self.assertIsNone(attempt(verify=lambda: False))
        self.assertIsNone(attempt(number=1, verify=lambda: True))
        self.assertEqual(self.stored(state), before)
        # The orphaned account never returns, so its watermark does not order the current account's success.
        self.assertEqual(attempt(verify=lambda: True)['binding'], list(OTHER))
        self.assertIs(google_limit.active_pause(state, NOW + 1), False)

    def test_delayed_writer_for_a_rotated_account_cannot_replace_the_current_pause(self):
        """Two accounts, one pause file: the delayed writer resolved account A before it waited for the lock, and
        account B rotated in and recorded its own pause while it waited. A's write must not replace B's pause."""
        account = dict(binding=BINDING)

        def proved(settings_path, family, now):
            return dict(key=account['binding'][0], generation=account['binding'][1], observed_at=now)

        with mock.patch.object(opencode_account, '_account', side_effect=proved):
            state = self.store()
            settings = state / 'router.json'
            pause_b = dict(version=1, cleared=False, kind='quota', source='google', marked_at=NOW - 1,
                           until=NOW - 1 + DAY, observed_at_ms=(NOW - 1) * 1000, event_id=event(7),
                           binding=list(OTHER))

            def rotate(path):
                storage._write(path, pause_b)
                account['binding'] = OTHER

            result = self.race(state, delayed=lambda: google_limit.record_for_account(
                settings, kind='quota', observed_at_ms=NOW * 1000, event_id=event(5), retry_after_seconds=DAY),
                holder_writes=rotate)
            self.assertEqual(result, {'state': 'skipped'})
            self.assertEqual(self.stored(state), pause_b)

    def test_delayed_clear_for_a_rotated_account_cannot_clear_the_current_pause(self):
        account = dict(binding=BINDING)

        def proved(settings_path, family, now):
            return dict(key=account['binding'][0], generation=account['binding'][1], observed_at=now)

        with mock.patch.object(opencode_account, '_account', side_effect=proved):
            state = self.store()
            settings = state / 'router.json'
            self.mark(state, NOW - 100, retry=DAY, binding=BINDING)
            before = self.stored(state)
            result = self.race(state, delayed=lambda: google_limit.clear_for_account(
                settings, observed_at_ms=NOW * 1000, event_id=event(4)),
                holder_writes=lambda path: account.update(binding=OTHER))
            self.assertEqual(result, {'state': 'skipped'})
            self.assertEqual(self.stored(state), before)

    def test_symlinked_store_fails_closed_and_refuses_writes(self):
        state, other = self.store(), self.store()
        self.mark(other, NOW, retry=DAY)
        os.symlink(other / google_limit.FILE, state / google_limit.FILE)
        self.assertEqual(self.status(state, NOW), (None, None))
        self.assertIs(google_limit.active_pause(state, NOW), False)
        with self.assertRaises(storage.StorageError):
            self.mark(state, NOW + 1, number=3)
        with self.assertRaises(storage.StorageError):
            self.clear(state, NOW + 1)
        self.assertEqual(self.status(other, NOW), ('quota', DAY))

    def reading(self, state, now, *, reset_at=NOW + DAY, number=5, binding=BINDING, verify=None):
        return google_limit.from_reading(state, now, binding=binding, observed_at_ms=now * 1000, reset_at=reset_at,
                                         event_id=event(number), verify=verify)

    def release(self, state, now, *, number=6, binding=BINDING, verify=None, observed=None):
        return google_limit.release_reading(state, now, binding=binding, verify=verify, event_id=event(number),
                                            observed_at_ms=now * 1000 if observed is None else observed)

    def test_reading_pause_lasts_until_reset(self):
        state = self.store()
        saved = self.reading(state, NOW)
        self.assertEqual((saved['kind'], saved['source'], saved['marked_at'], saved['until']),
                         ('quota', 'reading', NOW, NOW + DAY))
        self.assertEqual(self.status(state, NOW), ('quota', DAY))
        self.assertEqual(self.status(state, NOW + DAY), (None, None))

    def test_reading_never_shortens_a_longer_pause(self):
        state = self.store()
        self.mark(state, NOW, retry=2 * DAY)
        saved = self.reading(state, NOW + 60, reset_at=NOW + DAY)
        self.assertEqual((saved['until'], saved['source']), (NOW + 2 * DAY, 'google'))
        self.assertEqual(self.stored(state), saved)
        self.assertEqual(self.status(state, NOW + 60), ('quota', 2 * DAY - 60))

    def test_reading_lengthens_an_event_pause_and_keeps_its_source(self):
        state = self.store()
        self.mark(state, NOW, retry=None)
        saved = self.reading(state, NOW + 120, reset_at=NOW + 2 * DAY)
        self.assertEqual((saved['until'], saved['source'], saved['marked_at']), (NOW + 2 * DAY, 'fallback', NOW))
        self.assertEqual(self.stored(state), saved)
        self.assertEqual(self.status(state, NOW + 120), ('quota', 2 * DAY - 120))
        self.assertIsNone(self.release(state, NOW + 240))
        self.assertEqual(self.stored(state), saved)

    def test_a_reading_that_would_exceed_the_longest_pause_moves_the_mark_instead(self):
        state = self.store()
        self.mark(state, NOW, retry=30 * DAY)
        later = NOW + 5 * DAY
        saved = self.reading(state, later, reset_at=later + 30 * DAY)
        self.assertEqual((saved['source'], saved['marked_at'], saved['until']), ('google', later, later + 30 * DAY))
        self.assertEqual(self.status(state, later), ('quota', 30 * DAY))

    def test_reading_releases_only_its_own_pauses(self):
        for kind, retry in (('quota', DAY), ('quota', None), ('ineligible', None)):
            with self.subTest(kind=kind, retry=retry):
                state = self.store()
                self.mark(state, NOW, kind=kind, retry=retry)
                before = (state / google_limit.FILE).read_bytes()
                self.assertIsNone(self.release(state, NOW + 60))
                self.assertEqual((state / google_limit.FILE).read_bytes(), before)
        state = self.store()
        self.reading(state, NOW)
        tombstone = self.release(state, NOW + 60)
        self.assertIs(tombstone['cleared'], True)
        self.assertEqual(self.stored(state), tombstone)
        self.assertEqual(self.status(state, NOW + 60), (None, None))
        self.assertIsNone(self.release(state, NOW + 120, number=7))

    def test_release_ignores_another_binding_and_a_reused_event(self):
        state = self.store()
        self.reading(state, NOW)
        self.assertIsNone(self.release(state, NOW + 60, binding=OTHER))
        self.assertIsNone(self.release(state, NOW + 60, number=5))
        self.assertEqual(self.status(state, NOW + 60), ('quota', DAY - 60))

    def test_same_time_reading_releases_nothing(self):
        state = self.store()
        self.reading(state, NOW)
        self.assertIsNone(self.release(state, NOW + 1, observed=NOW * 1000))
        self.assertEqual(self.status(state, NOW + 1), ('quota', DAY - 1))

    def test_reading_older_than_a_clear_is_ignored(self):
        state = self.store()
        self.mark(state, NOW, retry=DAY)
        tombstone = self.clear(state, NOW + 60)
        stale = google_limit.from_reading(state, NOW + 60, binding=BINDING, observed_at_ms=(NOW + 30) * 1000,
                                          reset_at=NOW + 2 * DAY, event_id=event(5))
        self.assertEqual(stale, tombstone)
        self.assertEqual(self.stored(state), tombstone)
        self.assertEqual(self.status(state, NOW + 60), (None, None))

    def test_an_exhausted_reading_newer_than_a_release_starts_a_new_pause(self):
        state = self.store()
        self.reading(state, NOW)
        tombstone = self.release(state, NOW + 60)
        self.assertIs(tombstone['cleared'], True)
        self.assertEqual(self.status(state, NOW + 60), (None, None))
        saved = self.reading(state, NOW + 120, reset_at=NOW + 2 * DAY, number=7)
        self.assertEqual((saved['kind'], saved['source'], saved['marked_at'], saved['until']),
                         ('quota', 'reading', NOW + 120, NOW + 2 * DAY))
        self.assertEqual(self.stored(state), saved)
        self.assertEqual(self.status(state, NOW + 120), ('quota', 2 * DAY - 120))

    def test_reading_leaves_ineligible_alone(self):
        state = self.store()
        saved = self.mark(state, NOW, kind='ineligible')
        self.assertEqual(self.reading(state, NOW + 60), saved)
        self.assertEqual(self.stored(state), saved)
        self.assertEqual(self.status(state, NOW + 60), ('ineligible', None))

    def test_reading_replaces_an_expired_ineligible_pause(self):
        state = self.store()
        self.mark(state, NOW, kind='ineligible')
        self.reading(state, NOW + 3600, reset_at=NOW + 3600 + DAY)
        self.assertEqual(self.status(state, NOW + 3600), ('quota', DAY))

    def test_reading_refuses_a_span_outside_the_pause_bounds(self):
        for reset_at in (NOW + google_limit.MIN_RESET - 1, NOW + google_limit.MAX_PAUSE + 1, NOW - 5):
            with self.subTest(reset_at=reset_at):
                state = self.store()
                self.assertIsNone(self.reading(state, NOW, reset_at=reset_at))
                self.assertFalse((state / google_limit.FILE).exists())
        for reset_at in (NOW + google_limit.MIN_RESET, NOW + google_limit.MAX_PAUSE):
            saved = self.reading(self.store(), NOW, reset_at=reset_at)
            self.assertEqual(saved['until'], reset_at)

    def test_reading_ignores_a_duplicate_event_and_an_equal_time(self):
        state = self.store()
        first = self.reading(state, NOW)
        self.assertEqual(self.reading(state, NOW + 60, number=5, reset_at=NOW + 2 * DAY), first)
        self.assertEqual(self.reading(state, NOW, number=8, reset_at=NOW + 2 * DAY), first)
        self.assertEqual(self.stored(state), first)

    def test_reading_writes_nothing_when_verify_refuses(self):
        state = self.store()
        self.assertIsNone(self.reading(state, NOW, verify=lambda: False))
        self.assertFalse((state / google_limit.FILE).exists())
        self.reading(state, NOW + 1)
        before = (state / google_limit.FILE).read_bytes()
        self.assertIsNone(self.reading(state, NOW + 60, number=7, reset_at=NOW + 2 * DAY, verify=lambda: False))
        self.assertIsNone(self.release(state, NOW + 120, verify=lambda: False))
        self.assertEqual((state / google_limit.FILE).read_bytes(), before)

    def test_reading_replaces_another_binding_only_when_verified(self):
        state = self.store()
        self.mark(state, NOW, binding=OTHER, retry=DAY)
        before = (state / google_limit.FILE).read_bytes()
        self.assertIsNone(self.reading(state, NOW + 60))
        self.assertEqual((state / google_limit.FILE).read_bytes(), before)
        self.assertIsNone(self.reading(state, NOW + 60, verify=lambda: False))
        self.assertEqual((state / google_limit.FILE).read_bytes(), before)
        saved = self.reading(state, NOW + 60, verify=lambda: True)
        self.assertEqual((saved['binding'], saved['source']), (list(BINDING), 'reading'))
        self.assertEqual(self.status(state, NOW + 60), ('quota', DAY - 60))
        self.assertEqual(self.status(state, NOW + 60, binding=OTHER), (None, None))

    def test_a_live_clear_ends_a_reading_pause(self):
        state = self.store()
        self.reading(state, NOW)
        self.assertIsNotNone(self.clear(state, NOW + 60))
        self.assertEqual(self.status(state, NOW + 60), (None, None))

    def test_a_limit_event_on_a_reading_pause_takes_the_events_source(self):
        for retry, source in ((None, 'fallback'), (DAY, 'google')):
            with self.subTest(source=source):
                state = self.store()
                self.reading(state, NOW, reset_at=NOW + 20 * DAY)
                saved = self.mark(state, NOW + 3600, number=7, retry=retry)
                self.assertEqual((saved['source'], saved['until'], saved['marked_at']), (source, NOW + 20 * DAY, NOW))
                self.assertEqual(self.stored(state), saved)
                self.assertEqual(self.status(state, NOW + 3600), ('quota', 20 * DAY - 3600))
                self.assertIsNone(self.release(state, NOW + 3720, number=8))
                self.assertEqual(self.status(state, NOW + 3720), ('quota', 20 * DAY - 3720))

    def test_reading_rejects_a_reset_that_is_not_an_int_and_keeps_the_pause(self):
        state = self.store()
        saved = self.mark(state, NOW)
        for reset_at in (NOW + 7200.0, str(NOW + 7200), None, True):
            with self.subTest(reset_at=reset_at), self.assertRaises(ValueError):
                self.reading(state, NOW + 60, reset_at=reset_at, number=9)
            self.assertEqual(self.stored(state), saved)
        self.assertEqual(self.status(state, NOW + 60), ('quota', 14400 - 60))

    def test_reading_never_erases_a_legacy_one_hour_pause_it_cannot_store(self):
        state = self.store()
        self.write_raw(state, dict(self.mark(state, NOW), until=NOW + 3600))
        before = (state / google_limit.FILE).read_bytes()
        self.assertIsNone(self.reading(state, NOW + 60, reset_at=NOW + 7200))
        self.assertEqual((state / google_limit.FILE).read_bytes(), before)
        self.assertEqual(self.status(state, NOW + 60), ('quota', 3600 - 60))

    def test_verify_is_called_once_per_write(self):
        state = self.store()
        calls = []
        self.reading(state, NOW, verify=lambda: calls.append(1) or True)
        self.assertEqual(len(calls), 1)
        self.reading(state, NOW + 60, number=7, reset_at=NOW + 2 * DAY, verify=lambda: calls.append(2) or True)
        self.assertEqual(calls, [1, 2])
        self.release(state, NOW + 120, number=8, verify=lambda: calls.append(3) or True)
        self.assertEqual(calls, [1, 2, 3])
        other = self.store()
        self.mark(other, NOW, binding=OTHER, retry=DAY)
        calls.clear()
        self.reading(other, NOW + 60, verify=lambda: calls.append(4) or True)
        self.assertEqual(calls, [4])

    def test_reading_rejects_invalid_inputs(self):
        state = self.store()
        with self.assertRaises(ValueError):
            google_limit.from_reading(state, NOW, binding=BINDING, observed_at_ms=(NOW + 1) * 1000,
                                      reset_at=NOW + DAY, event_id=event(5))
        with self.assertRaises(ValueError):
            google_limit.from_reading(state, NOW, binding=BINDING, observed_at_ms=NOW * 1000, reset_at=NOW + DAY,
                                      event_id='nope')
        with self.assertRaises(ValueError):
            google_limit.release_reading(state, NOW, binding=('x', 'y'), observed_at_ms=NOW * 1000, event_id=event(6))
        self.assertFalse((state / google_limit.FILE).exists())


if __name__ == '__main__':
    unittest.main()
