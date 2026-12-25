"""The Google AI plan allowance reader: token gate, request, parse, backoff, version cache, meter and pause, and its
wiring into the pick-driven account proof."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

from runtime import https_reader, processes
from runtime.accounts import continuity, opencode_account, opencode_cli, opencode_credentials, routing_observations
from runtime.accounts import subscription_billing
from runtime.plans.google import limit as google_limit
from runtime.plans.google import usage as google_usage

DAY = 86400
RESET = 1_798_790_400  # 2027-01-01T08:00:00Z
NOW = RESET - DAY
TOKEN = "ya29." + "A" * 259  # 264 characters: the observed length, past Go's 256-character cap
ENVIRON = dict(PATH="/usr/bin:/bin", HOME="/nonexistent", GOOGLE_API_KEY="SYNTHETIC-UNRELATED")
OBSERVED = {"remainingPercentage": 0, "resetTime": "2027-01-01T08:00:00Z",
            "modelUsages": [{"modelId": "gemini-4-neon", "usedPercentage": 78.5}]}
LEFT = {"remainingPercentage": 37, "resetTime": "2027-01-01T08:00:00Z"}
ABSENT = object()


def rows(access=TOKEN, expires=(NOW + 10 * DAY) * 1000):
    value = dict(type="oauth", methodID="google", access=access, refresh="SYNTHETIC-REFRESH", expires=expires,
                 metadata=dict(sub="1234567890"))
    return [dict(id="cred_google", integrationID="google-ai-plan", active=True,
                 value={name: item for name, item in value.items() if item is not ABSENT})]


KEY = opencode_credentials.google(rows())
BINDING = (KEY, "b" * 32)
ROUTE = dict(route="opencode-google-subscription:first", provider="google-ai-plan", model="gemini-4-neon",
             effort="medium", billing_class="included_subscription", pool="google-ai-subscription",
             account="google-ai-plan")


class Harness(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()
        self.state = self.root / "state"
        self.settings = self.state / "settings.json"
        self.attempts = self.state / google_usage.ATTEMPTS
        patch = mock.patch("time.time", return_value=NOW)
        self.clock = patch.start()
        self.addCleanup(patch.stop)

    def read(self, after=0, *, credentials=None, key=KEY, left=30, version="2.6.7", **outcome):
        """One `read_after_proof` at `NOW + after`, with the request and the version read replaced."""
        self.clock.return_value = NOW + after
        with mock.patch.object(https_reader, "request", **outcome) as request, \
                mock.patch.object(google_usage, "opencode_version", return_value=version) as asked:
            found = google_usage.read_after_proof(
                self.settings, rows() if credentials is None else credentials, key, command=["/apps/opencode"],
                environ=ENVIRON, deadline=time.monotonic() + left)
        return found, request, asked


class ParseTest(unittest.TestCase):
    def test_parse_accepts_the_observed_reply(self):
        self.assertEqual(google_usage.parse(OBSERVED, NOW - 2, NOW),
                         dict(remaining=0, reset_at=RESET, started=NOW - 2, received=NOW))

    def test_parse_rejects_bad_shapes(self):
        def reply(**changed):
            return {name: value for name, value in dict(LEFT, **changed).items() if value is not ABSENT}

        self.assertEqual(google_usage.parse(reply(), NOW, NOW)["remaining"], 37)
        cases = dict(
            missing=reply(remainingPercentage=ABSENT), over=reply(remainingPercentage=101),
            negative=reply(remainingPercentage=-1), boolean=reply(remainingPercentage=True),
            text=reply(remainingPercentage="0"), nan=reply(remainingPercentage=float("nan")),
            infinite=reply(remainingPercentage=float("inf")), huge=reply(remainingPercentage=10 ** 400),
            past=reply(resetTime="2026-12-31T07:59:59Z"), now=reply(resetTime="2026-12-31T08:00:00Z"),
            beyond=reply(resetTime="2027-01-31T08:01:01Z"), zoneless=reply(resetTime="2027-01-01T08:00:00"),
            no_reset=reply(resetTime=ABSENT), number_reset=reply(resetTime=RESET), not_an_object=[])
        self.assertEqual(NOW + google_limit.MAX_PAUSE, RESET + 30 * DAY + 60)  # 2027-01-31T08:01:00Z
        for name, answer in cases.items():
            with self.subTest(name):
                self.assertIsNone(google_usage.parse(answer, NOW, NOW))
        self.assertIsNotNone(google_usage.parse(reply(resetTime="2027-01-31T08:01:00Z"), NOW, NOW))  # the horizon
        self.assertIsNone(google_usage.parse(reply(), NOW + 1, NOW))  # a clock that ran backwards

    def test_hints_are_a_monthly_meter(self):
        for remaining, used in ((0, 100), (37, 63), (0.5, 99), (100, 0)):
            with self.subTest(remaining=remaining):
                reading = dict(remaining=remaining, reset_at=RESET, started=NOW - 2, received=NOW)
                self.assertEqual(google_usage.hints(reading), {"monthly": dict(
                    used_percent=used, earliest=NOW - 2, latest=NOW, reset_at=RESET, duration=None, discrete=True)})
                meter = google_usage.hints(reading)["monthly"]
                self.assertIs(type(meter["used_percent"]), int)
                self.assertIsNone(meter["duration"])
                self.assertIs(meter["discrete"], True)


class ReadTest(Harness):
    def test_reads_with_a_264_character_token(self):
        self.assertEqual(len(TOKEN), 264)
        found, request, _ = self.read(return_value=dict(LEFT))
        self.assertEqual(found, dict(remaining=37, reset_at=RESET, started=NOW, received=NOW))
        request.assert_called_once()
        self.assertEqual(request.call_args.args[0], TOKEN)
        options = request.call_args.kwargs
        self.assertEqual(options["args"], ("opencode/2.6.7",))
        self.assertEqual(options["module"], "runtime.plans.google.usage")
        self.assertEqual((options["max_secret"], options["max_body"]), (4096, 32 << 10))
        self.assertEqual(options["env"], opencode_cli.child_env(ENVIRON))
        self.assertNotIn("GOOGLE_API_KEY", options["env"])
        self.assertEqual(json.loads(self.attempts.read_text())["accounts"], {KEY: dict(at=NOW, ok=True, refused=False)})
        for path in self.state.iterdir():
            self.assertNotIn(TOKEN.encode(), path.read_bytes())

    def test_token_goes_only_to_the_child_stdin(self):
        with mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""}), \
                mock.patch.object(google_usage, "opencode_version", return_value="2.6.7"), \
                mock.patch.object(https_reader.subprocess, "Popen") as start:
            worker = start.return_value.__enter__.return_value
            worker.communicate.return_value = json.dumps(OBSERVED).encode(), None
            worker.returncode = 0
            found = google_usage.read_after_proof(self.settings, rows(), KEY, command=["/apps/opencode"],
                                                  environ=ENVIRON, deadline=time.monotonic() + 30)
        self.assertEqual(found["remaining"], 0)
        argv, options = start.call_args.args[0], start.call_args.kwargs
        self.assertEqual(argv[-3], "runtime.plans.google.usage")
        self.assertEqual(argv[-1], "opencode/2.6.7")
        self.assertNotIn(TOKEN, " ".join(argv))
        self.assertNotIn(TOKEN, " ".join(options["env"].values()))
        worker.communicate.assert_called_once()
        self.assertEqual(worker.communicate.call_args.args[0], TOKEN.encode() + b"\n")

    def test_child_sends_the_fixed_headers(self):
        def child(status, body=b""):
            out = io.BytesIO()
            with mock.patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(TOKEN.encode() + b"\n"))), \
                    mock.patch.object(sys, "stdout", SimpleNamespace(buffer=out)), \
                    mock.patch("http.client.HTTPSConnection") as connect:
                reply = connect.return_value.getresponse.return_value.__enter__.return_value
                reply.status, reply.length = status, 0
                reply.getheader.return_value = None
                reply.read1.side_effect = [body, b""]
                code = google_usage.child(5.0, "opencode/2.6.7")
            return code, out.getvalue(), connect

        body = json.dumps(OBSERVED).encode()
        code, written, connect = child(200, body)
        self.assertEqual((code, written), (0, body))
        connect.assert_called_once_with("generativelanguage.googleapis.com", timeout=5.0)
        connect.return_value.request.assert_called_once_with("GET", "/v1alpha:getUsagePerUserQuota", headers={
            "Authorization": "Bearer " + TOKEN, "Accept": "application/json",
            "Cache-Control": "no-cache, no-store", "User-Agent": "opencode/2.6.7"})
        for status in (401, 403, 404):
            with self.subTest(status=status):
                self.assertEqual(child(status)[:2], (https_reader.REFUSED, b""))
        self.assertEqual(child(500)[:2], (0, b""))

    def test_expired_or_missing_token_skips_without_backoff(self):
        cases = dict(expired=rows(expires=NOW * 1000 - 1), expires_now=rows(expires=NOW * 1000),
                     near_expiry=rows(expires=NOW * 1000 + 60000),  # could expire during the read
                     missing=rows(access=ABSENT), empty=rows(access=""), spaced=rows(access="ya29.A B"),
                     not_ascii=rows(access="ya29.\u00e9"), not_text=rows(access=7),
                     no_expiry=rows(expires=ABSENT), seconds_text=rows(expires=str((NOW + DAY) * 1000)),
                     fractional=rows(expires=(NOW + DAY) * 1000.0), boolean=rows(expires=True))
        for name, credentials in cases.items():
            with self.subTest(name):
                found, request, asked = self.read(credentials=credentials, return_value=dict(LEFT))
                self.assertIsNone(found)
                request.assert_not_called()
                asked.assert_not_called()
                self.assertFalse(self.attempts.exists())
        self.assertIsNone(opencode_credentials.google_token(rows(expires=NOW * 1000 + 60000), KEY, NOW * 1000))
        self.assertEqual(opencode_credentials.google_token(rows(expires=NOW * 1000 + 60001), KEY, NOW * 1000), TOKEN)

    def test_an_oversized_token_reads_nothing(self):
        with mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""}), \
                mock.patch.object(google_usage, "opencode_version", return_value="2.6.7"), \
                mock.patch.object(https_reader.subprocess, "Popen") as start, \
                mock.patch("http.client.HTTPSConnection") as connect:
            found = google_usage.read_after_proof(
                self.settings, rows(access="A" * 4097), KEY, command=["/apps/opencode"], environ=ENVIRON,
                deadline=time.monotonic() + 30)
        self.assertIsNone(found)
        start.assert_not_called()
        connect.assert_not_called()
        self.assertFalse(self.attempts.exists())  # a clean skip: no attempt, so no backoff
        at_the_cap = "A" * google_usage.MAX_SECRET
        self.assertEqual(opencode_credentials.MAX_TOKEN, google_usage.MAX_SECRET)
        self.assertEqual(opencode_credentials.google_token(rows(access=at_the_cap), KEY, NOW * 1000), at_the_cap)
        self.assertIsNone(opencode_credentials.google_token(rows(access=at_the_cap + "A"), KEY, NOW * 1000))

    def test_an_invalid_attempts_file_is_no_reading(self):
        self.state.mkdir(mode=0o700)
        self.attempts.write_text("not json")
        self.attempts.chmod(0o600)
        found, request, asked = self.read(return_value=dict(LEFT))  # returns: nothing is raised
        self.assertIsNone(found)
        request.assert_not_called()
        asked.assert_not_called()
        self.assertEqual(self.attempts.read_text(), "not json")

    def test_token_for_another_key_is_not_used(self):
        found, request, _ = self.read(key="c" * 32, return_value=dict(LEFT))
        self.assertIsNone(found)
        request.assert_not_called()
        self.assertFalse(self.attempts.exists())

    def test_an_unproved_row_is_a_skip_not_an_error(self):
        unproved = rows()
        unproved[0]["value"]["methodID"] = "api-key"
        with self.assertRaises(processes.ReadError):
            opencode_credentials.google_token(unproved, KEY, NOW * 1000)
        found, request, _ = self.read(credentials=unproved, return_value=dict(LEFT))
        self.assertIsNone(found)
        request.assert_not_called()
        self.assertFalse(self.attempts.exists())

    def test_refused_waits_a_day_then_a_timeout_waits_five_minutes(self):
        found, request, _ = self.read(side_effect=processes.ReadError("refused"))
        self.assertIsNone(found)
        request.assert_called_once()
        self.assertEqual(json.loads(self.attempts.read_text())["accounts"], {KEY: dict(at=NOW, ok=False, refused=True)})
        for after in (301, 86399):
            self.read(after, return_value=dict(LEFT))[1].assert_not_called()
        found, request, _ = self.read(86401, return_value=None)  # a timeout: no reply
        self.assertIsNone(found)
        request.assert_called_once()
        self.read(86401 + 299, return_value=dict(LEFT))[1].assert_not_called()
        found, request, _ = self.read(86401 + 301, return_value=dict(LEFT, resetTime="2027-02-01T08:00:00Z"))
        request.assert_called_once()  # the first reset has passed by now, so the reply names the next one
        self.assertEqual((found["remaining"], found["reset_at"]), (37, RESET + 31 * DAY))

    def test_bad_shape_counts_as_a_failure(self):
        found, request, _ = self.read(return_value={"resetTime": "2027-01-01T08:00:00Z"})
        self.assertIsNone(found)
        request.assert_called_once()
        self.read(61, return_value=dict(LEFT))[1].assert_not_called()
        self.read(301, return_value=dict(LEFT))[1].assert_called_once()

    def test_unknown_version_counts_as_a_failure(self):
        found, request, asked = self.read(version=None, return_value=dict(LEFT))
        self.assertIsNone(found)
        asked.assert_called_once()
        request.assert_not_called()
        self.assertEqual(json.loads(self.attempts.read_text())["accounts"], {KEY: dict(at=NOW, ok=False, refused=False)})
        _, request, asked = self.read(61, return_value=dict(LEFT))
        asked.assert_not_called()
        request.assert_not_called()

    def test_success_is_spaced_sixty_seconds(self):
        self.assertIsNotNone(self.read(return_value=dict(LEFT))[0])
        self.read(59, return_value=dict(LEFT))[1].assert_not_called()
        self.read(61, return_value=dict(LEFT))[1].assert_called_once()

    def test_short_deadline_skips(self):
        found, request, asked = self.read(left=1.5, return_value=dict(LEFT))
        self.assertIsNone(found)
        request.assert_not_called()
        asked.assert_not_called()
        self.assertFalse(self.attempts.exists())


class VersionTest(Harness):
    def setUp(self):
        super().setUp()
        self.state.mkdir(mode=0o700)
        self.binary, self.said, self.log = self.root / "opencode", self.root / "opencode.out", self.root / "opencode.log"
        self.binary.write_text('#!/bin/sh\necho "$@" >> "$0.log"\nexec /bin/cat "$0.out"\n')
        self.binary.chmod(0o700)
        self.say("opencode v2.6.7\n")

    def say(self, text):
        """Change what the fake binary prints, and its modification time, as a new build would."""
        self.said.write_text(text)
        info = self.binary.stat()
        os.utime(self.binary, ns=(info.st_atime_ns, info.st_mtime_ns + 1_000_000_000))

    def version(self):
        return google_usage.opencode_version([str(self.binary)], ENVIRON, time.monotonic() + 30, self.state)

    def runs(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def test_version_runs_once_per_binary_and_failures_are_not_cached(self):
        self.assertEqual((self.version(), self.version()), ("2.6.7", "2.6.7"))
        self.assertEqual(self.runs(), ["--version"])
        self.say("opencode v2.7.0\n")  # touches the modification time
        self.assertEqual((self.version(), self.version()), ("2.7.0", "2.7.0"))
        self.assertEqual(len(self.runs()), 2)
        for text in ("garbage\n", "opencode v2.6\n", "opencode v2.6.7 beta\n", "opencode v2.6.7\nextra\n",
                     "opencode v" + "1" * 40 + ".2.3\n", ""):
            with self.subTest(text=text):
                self.say(text)
                before = len(self.runs())
                self.assertIsNone(self.version())
                self.assertIsNone(self.version())
                self.assertEqual(len(self.runs()), before + 2)  # asked again: a failure is never cached
        self.assertEqual(json.loads((self.state / google_usage.VERSION_FILE).read_text())["opencode"], "2.7.0")

    def test_version_accepts_the_bare_form_and_drops_the_caller_environment(self):
        self.binary.write_text('#!/bin/sh\necho "$GOOGLE_API_KEY$OPENCODE_DISABLE_AUTOUPDATE" >> "$0.log"\n'
                               'exec /bin/cat "$0.out"\n')
        self.say("opencode 2.6.7")
        self.assertEqual(self.version(), "2.6.7")
        self.assertEqual(self.runs(), ["1"])

    def test_a_missing_binary_gives_none_and_a_bad_cache_is_asked_again(self):
        self.assertIsNone(google_usage.opencode_version([str(self.root / "absent")], ENVIRON, time.monotonic() + 30,
                                                        self.state))
        (self.state / google_usage.VERSION_FILE).write_text("not json")
        (self.state / google_usage.VERSION_FILE).chmod(0o600)
        self.assertEqual(self.version(), "2.6.7")
        cached = json.loads((self.state / google_usage.VERSION_FILE).read_text())
        cached["opencode"] = "2.6.7\r\nX-Injected: 1"
        (self.state / google_usage.VERSION_FILE).write_text(json.dumps(cached))
        self.assertEqual(self.version(), "2.6.7")  # a cached value that is not a plain version is asked again
        self.assertEqual(len(self.runs()), 2)

    def test_a_cached_entry_without_a_version_is_asked_again(self):
        self.assertEqual(self.version(), "2.6.7")
        store = self.state / google_usage.VERSION_FILE
        for bad in (None, 267, "2.6", ""):
            with self.subTest(bad=bad):
                before = len(self.runs())
                store.write_text(json.dumps(dict(json.loads(store.read_text()), opencode=bad)))
                self.assertEqual(self.version(), "2.6.7")  # never answered from the bad entry
                self.assertEqual(len(self.runs()), before + 1)
                self.assertEqual(json.loads(store.read_text())["opencode"], "2.6.7")


class StoreTest(Harness):
    def test_stored_binds_the_ranking_batch_to_the_account(self):
        key, generation = BINDING
        first = dict(remaining=37, reset_at=RESET, started=NOW, received=NOW + 1)
        saved = google_usage.stored(None, key, generation, first)
        self.assertEqual(saved, dict(key=key, generation=generation, ranking=dict(
            earliest=NOW, latest=NOW + 1, meters=google_usage.hints(first))))
        later = dict(remaining=0, reset_at=RESET, started=NOW + 60, received=NOW + 61)
        self.assertEqual(google_usage.stored(saved, key, generation, later)["ranking"]["meters"]["monthly"]["used_percent"],
                         100)
        overlapping = dict(first, remaining=5)
        self.assertEqual(google_usage.stored(saved, key, generation, overlapping)["ranking"]["meters"], {})
        rotated = google_usage.stored(saved, key, "c" * 32, overlapping)  # another binding's batch orders nothing
        self.assertEqual(rotated["ranking"]["meters"]["monthly"]["used_percent"], 95)
        with mock.patch.object(google_usage.usage_balance, "batch_after", side_effect=TypeError):
            self.assertIsNone(google_usage.stored(saved, key, generation, later))

    def test_apply_pause_pauses_at_zero_and_releases_otherwise(self):
        def reading(after, remaining):
            self.clock.return_value = NOW + after
            return dict(remaining=remaining, reset_at=RESET, started=NOW + after, received=NOW + after)

        google_usage.apply_pause(self.state, BINDING, reading(0, 0), verify=lambda: False)
        self.assertEqual(google_limit.status(self.state, NOW, binding=BINDING), (None, None))
        self.assertIsNone(google_usage.apply_pause(self.state, BINDING, reading(0, 0)))
        self.assertEqual(google_limit.status(self.state, NOW, binding=BINDING), ("quota", DAY))
        google_usage.apply_pause(self.state, BINDING, reading(60, 40), verify=lambda: False)
        self.assertEqual(google_limit.status(self.state, NOW + 60, binding=BINDING), ("quota", DAY - 60))
        google_usage.apply_pause(self.state, BINDING, reading(60, 40))
        self.assertEqual(google_limit.status(self.state, NOW + 60, binding=BINDING), (None, None))

    def test_an_exhausted_reading_is_stamped_at_the_end_of_its_last_second(self):
        received = NOW + 3
        self.clock.return_value = received
        google_usage.apply_pause(self.state, BINDING, dict(remaining=0, reset_at=RESET, started=NOW, received=received))
        saved = json.loads((self.state / google_limit.FILE).read_text())
        self.assertEqual((saved["observed_at_ms"], saved["marked_at"], saved["until"]),
                         (received * 1000 + 999, received, RESET))

        def clear(observed_at_ms, number):
            return google_limit.clear(self.state, received + 1, observed_at_ms=observed_at_ms,
                                      event_id="%032x" % number, binding=BINDING)

        # A live 200 from any moment of the read, even its last second, is not newer than the reading.
        for observed_at_ms in (NOW * 1000, received * 1000, received * 1000 + 500, received * 1000 + 999):
            self.assertIsNone(clear(observed_at_ms, 1))
        self.assertEqual(google_limit.status(self.state, received + 1, binding=BINDING), ("quota", RESET - received - 1))
        self.assertIs(clear(received * 1000 + 1000, 2)["cleared"], True)
        self.assertEqual(google_limit.status(self.state, received + 1, binding=BINDING), (None, None))

    def test_a_reading_with_allowance_left_is_stamped_at_its_start(self):
        self.clock.return_value = NOW + 60
        with mock.patch.object(google_limit, "release_reading") as release:
            google_usage.apply_pause(self.state, BINDING,
                                     dict(remaining=40, reset_at=RESET, started=NOW + 57, received=NOW + 60))
        self.assertEqual(release.call_args.kwargs["observed_at_ms"], (NOW + 57) * 1000)


class WiringTest(Harness):
    """The reader inside `opencode_account.refresh`: a fake `opencode` answers the credential read, and the HTTPS
    request and the version read are replaced."""
    def setUp(self):
        super().setUp()
        self.fixture = self.root / "transport.json"
        self.command = [sys.executable, str(Path(__file__).with_name("native_reader.py")), str(self.fixture)]
        self.environ = dict(PATH="/usr/bin:/bin", HOME=str(self.root))

    def proof(self, *, usage=True, force=False, **outcome):
        """One Google account proof; `usage=False` is the limit-event form, which passes no `usage` at all."""
        self.fixture.write_text(json.dumps(dict(mode="opencode", trace=str(self.root / "trace.jsonl"),
                                                answers={"/api/credential": dict(data=rows())})))
        options = dict(usage=True) if usage else {}
        with mock.patch.object(https_reader, "request", **outcome) as request, \
                mock.patch.object(google_usage, "opencode_version", return_value="2.6.7"):
            result = opencode_account.refresh(self.settings, families=("google",), command=self.command,
                                              environ=self.environ, force=force, **options)
        return result, request

    def account(self):
        return opencode_account._account(self.settings, "google", NOW)

    def part(self):
        return json.loads((self.state / opencode_account.STORE_FILE).read_text())["google"]

    def hints(self):
        fact = opencode_account.billing_fact(self.settings, ROUTE, NOW)
        return opencode_account.ranking_meters(self.settings, ROUTE, NOW,
                                               marker=subscription_billing.marker(fact, ROUTE, NOW))

    def test_pick_proof_stores_a_reading_and_ranking_uses_it(self):
        result, request = self.proof(return_value=dict(LEFT))
        self.assertEqual(result["state"], "stored")
        request.assert_called_once()
        account = self.account()
        self.assertEqual(self.part()["google_usage"], dict(
            key=account["key"], generation=account["generation"], ranking=dict(earliest=NOW, latest=NOW, meters={
                "monthly": dict(used_percent=63, earliest=NOW, latest=NOW, reset_at=RESET, duration=None,
                                discrete=True)})))
        self.assertEqual(self.hints()["monthly"]["used_percent"], 63)
        self.assertEqual(list(self.hints()), ["monthly"])
        self.assertEqual(opencode_account._quota_gate(self.settings, ROUTE, NOW), (None, None))

    def test_ranking_drops_a_hint_of_another_binding_or_past_the_horizon(self):
        self.proof(return_value=dict(LEFT))
        store = self.state / opencode_account.STORE_FILE

        def rewrite(change):
            value = json.loads(store.read_text())
            change(value["google"]["google_usage"])
            store.write_text(json.dumps(value))

        self.assertEqual(list(self.hints()), ["monthly"])
        horizon = NOW + google_limit.MAX_PAUSE
        rewrite(lambda usage: usage["ranking"]["meters"]["monthly"].update(reset_at=horizon))
        self.assertEqual(self.hints()["monthly"]["reset_at"], horizon)
        rewrite(lambda usage: usage["ranking"]["meters"]["monthly"].update(reset_at=horizon + 1))
        self.assertEqual(self.hints(), {})
        rewrite(lambda usage: usage["ranking"]["meters"]["monthly"].update(reset_at=RESET))
        rewrite(lambda usage: usage["ranking"]["meters"].update(weekly=usage["ranking"]["meters"]["monthly"]))
        self.assertEqual(list(self.hints()), ["monthly"])
        rewrite(lambda usage: usage.update(generation="c" * 32))
        self.assertEqual(self.hints(), {})
        rewrite(lambda usage: usage.update(generation=self.account()["generation"], key="c" * 32))
        self.assertEqual(self.hints(), {})

    def test_an_unstorable_hint_is_dropped_and_the_account_is_still_recorded(self):
        self.proof(return_value=dict(LEFT))
        store = self.state / opencode_account.STORE_FILE
        value = json.loads(store.read_text())
        value["google"]["google_usage"]["ranking"]["meters"]["monthly"]["used_percent"] = "UNSTORABLE"
        store.write_text(json.dumps(value).replace('"UNSTORABLE"', "1e400"))  # decodes as infinity
        result, _ = self.proof(usage=False, force=True)
        self.assertEqual(result["state"], "stored")
        self.assertIsNotNone(self.account())
        self.assertIsNone(self.part()["google_usage"]["ranking"])
        self.assertEqual(self.hints(), {})

    def test_limit_event_proof_does_not_read(self):
        result, request = self.proof(usage=False, return_value=dict(OBSERVED))
        self.assertEqual(result["state"], "stored")
        request.assert_not_called()
        with mock.patch.object(https_reader, "request", return_value=dict(OBSERVED)) as request, \
                mock.patch.object(google_usage, "opencode_version", return_value="2.6.7") as asked, \
                mock.patch.object(opencode_account, "_account", return_value=None):  # no proof: the event asks for one
            google_limit.record_for_account(self.settings, kind="quota", observed_at_ms=NOW * 1000, event_id="1" * 32,
                                            command=self.command, environ=self.environ)
        request.assert_not_called()
        asked.assert_not_called()
        self.assertFalse(self.attempts.exists())
        self.assertNotIn("google_usage", self.part())

    def test_only_a_pick_asks_for_the_reading(self):
        with mock.patch.object(opencode_account, "refresh") as refresh:
            routing_observations.LocalSource(self.settings).acquire_billing([ROUTE], NOW)
        refresh.assert_called_once_with(self.settings, families=("google",), usage=True)
        with mock.patch.object(https_reader, "request", return_value=dict(LEFT)) as request, \
                mock.patch.object(google_usage, "opencode_version", return_value="2.6.7"), \
                mock.patch.object(opencode_account, "default_command", return_value=self.command), \
                mock.patch.dict(os.environ, self.environ, clear=True):
            self.fixture.write_text(json.dumps(dict(mode="opencode", trace=str(self.root / "trace.jsonl"),
                                                    answers={"/api/credential": dict(data=rows())})))
            routing_observations.LocalSource(self.settings).acquire_billing([ROUTE], NOW)
        request.assert_called_once()
        self.assertEqual(self.hints()["monthly"]["used_percent"], 63)

    def test_pick_proof_at_zero_pauses_google_routes(self):
        result, _ = self.proof(return_value=dict(OBSERVED))
        self.assertEqual(result["state"], "stored")
        self.assertEqual(opencode_account._quota_gate(self.settings, ROUTE, NOW), ("quota_exhausted", RESET - NOW))
        self.assertEqual(self.hints()["monthly"]["used_percent"], 100)
        account = self.account()
        saved = json.loads((self.state / google_limit.FILE).read_text())
        self.assertEqual((saved["source"], saved["binding"]), ("reading", [account["key"], account["generation"]]))
        self.clock.return_value = NOW + 61  # a later pick-driven proof reads allowance again: the pause is released
        self.proof(force=True, return_value=dict(LEFT))
        self.assertEqual(opencode_account._quota_gate(self.settings, ROUTE, NOW + 61), (None, None))

    def test_failed_or_refused_read_keeps_the_proof(self):
        state = self.state
        failures = dict(transport=dict(side_effect=OSError("down")),
                        refused=dict(side_effect=processes.ReadError("refused")),
                        unexpected=dict(side_effect=RuntimeError("anything")),
                        no_reply=dict(return_value=None), bad_shape=dict(return_value=dict(remainingPercentage="0")))
        for name, outcome in failures.items():
            with self.subTest(name):
                self.state = state / name  # a fresh store, so no earlier failure's backoff skips this read
                self.settings = self.state / "settings.json"
                result, request = self.proof(**outcome)
                self.assertEqual(result, dict(state="stored", reason=None, families=dict(google=None)))
                request.assert_called_once()
                self.assertIsNotNone(self.account())
                fact = opencode_account.billing_fact(self.settings, ROUTE, NOW)
                self.assertIsNotNone(fact)
                self.assertNotIn("google_usage", self.part())
                self.assertIsNone(self.part()["failure"])
                self.assertEqual(google_limit.status(
                    self.state, NOW, binding=(self.account()["key"], self.account()["generation"])), (None, None))
                self.assertEqual(self.proof(usage=False, force=True)[0]["state"], "stored")  # a proof with no read
                self.assertEqual(opencode_account.billing_fact(self.settings, ROUTE, NOW), fact)

    def test_an_error_while_storing_or_pausing_keeps_the_proof(self):
        state = self.state
        for name in ("read_after_proof", "stored", "apply_pause"):
            with self.subTest(name):
                self.state = state / name
                self.settings = self.state / "settings.json"
                with mock.patch.object(google_usage, name, side_effect=RuntimeError("anything")) as broken:
                    result, _ = self.proof(return_value=dict(OBSERVED))
                broken.assert_called_once()
                self.assertEqual(result, dict(state="stored", reason=None, families=dict(google=None)))
                self.assertIsNotNone(opencode_account.billing_fact(self.settings, ROUTE, NOW))
                self.assertIsNone(self.part()["failure"])

    def test_rotated_account_drops_the_reading_and_the_pause(self):
        first = {}

        def rotate(*_args, **_kwargs):  # another login is proved while the request is in flight
            first.update(self.account())
            opencode_account._transition(self.settings, "google", lambda part: dict(
                identity=dict(key=KEY, generation="c" * 32), account=dict(part["account"], generation="c" * 32)))
            return dict(OBSERVED)

        with mock.patch.object(google_usage, "apply_pause", wraps=google_usage.apply_pause) as pause:
            result, request = self.proof(side_effect=rotate)
        request.assert_called_once()
        pause.assert_not_called()
        self.assertEqual(result["state"], "stored")
        self.assertEqual(continuity._proved(self.part(), KEY), "c" * 32)  # the store disagrees at publication
        self.assertNotIn("google_usage", self.part())
        self.assertFalse((self.state / google_limit.FILE).exists())
        for generation in (first["generation"], "c" * 32):
            self.assertEqual(google_limit.status(self.state, NOW, binding=(KEY, generation)), (None, None))
        self.assertEqual(self.hints(), {})

    def test_account_rotated_before_the_pause_write_is_not_paused(self):
        with mock.patch.object(google_limit, "_still_proved", return_value=False) as proved:
            result, _ = self.proof(return_value=dict(OBSERVED))
        account = self.account()
        proved.assert_called_once_with(self.settings, (account["key"], account["generation"]))
        self.assertEqual(result["state"], "stored")
        self.assertFalse((self.state / google_limit.FILE).exists())
        self.assertEqual(google_limit.status(self.state, NOW, binding=(account["key"], account["generation"])),
                         (None, None))
        self.assertEqual(opencode_account._quota_gate(self.settings, ROUTE, NOW), (None, None))

    def test_token_is_never_stored_or_passed_outside_stdin(self):
        with mock.patch.object(subprocess, "Popen", wraps=subprocess.Popen) as start:
            result, request = self.proof(return_value=dict(OBSERVED))
        self.assertEqual(result["state"], "stored")
        request.assert_called_once()
        self.assertEqual(request.call_args.args[0], TOKEN)  # the secret argument, which goes to the child's stdin
        self.assertNotIn(TOKEN, repr((request.call_args.args[1:], request.call_args.kwargs)))
        self.assertTrue(start.call_args_list)  # the credential read ran through the patched `Popen`
        for call in start.call_args_list:
            self.assertNotIn(TOKEN, repr(call.args))
            self.assertNotIn(TOKEN, " ".join((call.kwargs.get("env") or os.environ).values()))
        stored = [path for path in self.state.rglob("*") if path.is_file()]
        self.assertIn(self.state / opencode_account.STORE_FILE, stored)
        self.assertIn(self.state / google_limit.FILE, stored)
        self.assertIn(self.attempts, stored)
        for path in stored:
            for secret in (TOKEN, "SYNTHETIC-REFRESH", "1234567890"):
                self.assertNotIn(secret.encode(), path.read_bytes(), path.name)


if __name__ == "__main__":
    unittest.main()
