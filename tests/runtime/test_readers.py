"""Reader extraction must preserve identity, quiet metadata and refuse-only meters."""
import base64
from datetime import datetime, timezone
import faulthandler
from contextlib import contextmanager
import importlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "select.py"


def iso(at):
    return datetime.fromtimestamp(at, timezone.utc).isoformat()


def go_meter(at, percent, status="ok"):
    return dict(percent=percent, status=status, resetsAt=iso(at))


def payload(now, *, idle=False, scoped=False):
    rate = dict(five_hour=dict(utilization=0 if idle else 20, resets_at=None if idle else iso(now + 3600)),
                seven_day=dict(utilization=30, resets_at=iso(now + 86400)),
                extra_usage=dict(is_enabled=False), limits=[], model_scoped=[])
    if scoped:
        rate["model_scoped"] = [dict(display_name="Invented", utilization=100, resets_at=iso(now + 3600))]
    return dict(mode="claude",
                initialize=dict(account=dict(email="invented@example.invalid", apiProvider="firstParty"),
                                claude_code_version="test", models=[dict(value="invented", resolvedModel="invented-current",
                                    supportsEffort=True, supportedEffortLevels=["medium", "high"])]),
                usage=dict(subscription_type="max", session=dict(total_cost_usd=0, total_api_duration_ms=0,
                            model_usage={}), rate_limits_available=True, rate_limits=rate, behaviors=None))


def deep(depth):
    """A value nested `depth` lists deep: JSON-readable, but beyond what deepcopy can follow."""
    value = 0
    for _ in range(depth):
        value = [value]
    return value


def unstorable(path, mark):
    """Rewrite the private store `path` so the field `mark(value, token)` sets to `token` holds the raw JSON number
    1e400: it decodes as infinity, which strict JSON cannot write back."""
    value = json.loads(path.read_text())
    mark(value, "UNSTORABLE-NUMBER")
    raw = json.dumps(value)
    assert raw.count('"UNSTORABLE-NUMBER"') == 1
    path.write_text(raw.replace('"UNSTORABLE-NUMBER"', "1e400"))


def strict(path):
    """The store at `path`, read as strict JSON: an infinite or NaN number fails."""
    value = json.loads(path.read_text())
    json.dumps(value, allow_nan=False)
    return value


class ReaderTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.settings = self.root / "state/router.json"
        try:
            self.storage = importlib.import_module("runtime.storage")
            self.continuity = importlib.import_module("runtime.accounts.continuity")
            self.native = importlib.import_module("runtime.plans.claude.usage")
            self.openc = importlib.import_module("runtime.accounts.opencode_account")
        except (ImportError, AttributeError):
            self.fail("standalone reader dependencies are missing")
        self.now = int(time.time())
        self.data = payload(self.now)
        self.fixture = self.root / "transport.json"
        self.trace = self.root / "trace.jsonl"
        self.command = [sys.executable, str(Path(__file__).with_name("native_reader.py")), str(self.fixture)]
        self.environ = dict(PATH="/usr/bin:/bin", HOME=str(self.root))
        self.real_catalog = self.openc.read_catalog

        def fixture_catalog(_command, path, _env, _deadline, *, directory, cancelled=None):
            with self.trace.open("a") as out:
                out.write(path + "\n")
            return json.loads(self.fixture.read_text())["answers"][path]

        catalog = mock.patch.object(self.openc, "read_catalog", side_effect=fixture_catalog)
        catalog.start()
        self.addCleanup(catalog.stop)
        self.write(self.data)
        self.route = dict(route="opencode-claude-subscription:first", provider="claude-agent", model="invented",
                          effort="medium", billing_class="included_subscription",
                          pool="claude-subscription", account="claude-plan")
        self.go_route = dict(self.route, route="opencode-go-subscription:first", provider="opencode-go",
                             pool="opencode-go-subscription", account="opencode-go-workspace")
        self.google_route = dict(self.route, route="opencode-google-subscription:first", provider="google-ai-plan",
                                 model="gemini-4-neon", pool="google-ai-subscription", account="google-ai-plan")
        self.antigravity_route = dict(self.route, route="agy-acp-subscription:gemini-4-neon", provider="agy-client",
                                      model="gemini-4-neon", model_id="gemini-4-neon",
                                      pool="agy-acp-subscription", account="agy-acp-account")
        self.observations = importlib.import_module("runtime.accounts.routing_observations")
        self.council = importlib.import_module("runtime.selection.council")
        self.go = importlib.import_module("runtime.plans.go.usage")

    def freeze(self):
        """Pin the wall clock to this test's `self.now` until the test ends, so no second boundary can flip a result."""
        patch = mock.patch("time.time", return_value=self.now)
        patch.start()
        self.addCleanup(patch.stop)

    def write(self, data):
        self.fixture.write_text(json.dumps(dict(data, trace=str(self.trace))))

    def refresh(self, **kwargs):
        return self.native.refresh(self.settings, command=self.command, environ=self.environ, **kwargs)

    def google(self, *, sub="sub-1", integration="google-ai-plan", active=True, **value):
        """One `google-ai-plan` credential row; `value` replaces fields of its value, and `sub=None` drops the sub."""
        metadata = dict(email="u@example.invalid", dpopKey=dict(k="secret"))
        if sub is not None:
            metadata["sub"] = sub
        fields = dict(type="oauth", methodID="google", access="ACCESS-SENTINEL", refresh="REFRESH-SENTINEL",
                      metadata=metadata)
        fields.update(value)
        return dict(id="invented-google", integrationID=integration, active=active, value=fields)

    def agy_usage_cmd(self, payload=None):
        if payload is None:
            payload = dict(status="SUCCESS", usage=dict(total_tokens=0), command=dict(name="usage", data=dict(groups=[
                dict(buckets=[
                    dict(id="gemini-5h", window="5h", remaining_fraction=0.8, reset_time=iso(self.now + 3600)),
                    dict(id="3p-5h", window="5h", remaining_fraction=0.9, reset_time=iso(self.now + 7200)),
                ])])))
        script = self.root / "fake_agy.py"
        script.write_text("#!" + sys.executable + "\nprint(" + repr(json.dumps(payload)) + ")\n")
        script.chmod(0o700)
        return [str(script)]

    def opencode(self, family="claude", weekly=100, *, usage=None, key="CREDENTIAL-SENTINEL",
                 base_url="https://opencode.ai/inference/go/v1", force=False, provider_requires_warmup=False,
                 catalog_fault=None, timeout=None, credentials=None, agy_payload=None):
        if family == "antigravity":
            return self.openc.refresh(self.settings, families=("antigravity",), force=force,
                                      environ=self.environ, agy_command=self.agy_usage_cmd(agy_payload))
        rows = [dict(id="invented-reference", integrationID="claude-agent", active=True,
                     value=dict(type="external", methodID="claude-login"))]
        if family == "google":
            rows = [self.google()]
        if credentials is not None:
            rows = credentials
        if family == "go":
            rows = [dict(id="invented-key", integrationID="opencode-go", active=True,
                         value=dict(type="key", key=key)),
                     dict(id="invented-console", integrationID="opencode", active=True,
                          value=dict(type="oauth", metadata=dict(accountID="invented-account", orgID="invented-org")))]
        if usage is None:
            usage = {name: go_meter(self.now + 3600, 20) for name in ("rolling", "weekly", "monthly")}
            usage["weekly"] = go_meter(self.now + 3600, weekly, "rate-limited" if weekly == 100 else "ok")
        self.write(dict(mode="opencode", provider_requires_warmup=provider_requires_warmup, catalog_fault=catalog_fault,
                        answers={
            "/api/credential": dict(data=rows),
            "/api/provider": dict(data=[dict(id="opencode-go", settings=dict(baseURL=base_url),
                                            headers={"x-opencode-org-id": "invented-org"})])}))
        # Billing tests exercise account proof and storage against fixture data. The transport cases
        # run the synthetic CLI and private HTTP server with a budget for slow runner startup.
        use_transport = provider_requires_warmup or catalog_fault is not None
        read_catalog = self.real_catalog if use_transport else self.openc.read_catalog
        timeout = timeout if timeout is not None else (90 if use_transport else 10)
        with mock.patch.object(self.openc, "read_catalog", read_catalog), \
                mock.patch.object(self.openc, "_go_request", create=True, return_value=dict(usage=usage)) as request:
            result = self.openc.refresh(self.settings, families=(family,), command=self.command,
                                        environ=self.environ, force=force, timeout=timeout)
        self.go_requests = [call.args[0] for call in request.call_args_list]
        return result

    def test_idle_meter_keeps_overflow_without_reusing_old_rows(self):
        self.assertEqual(self.refresh()["state"], "stored")
        self.write(payload(self.now, idle=True))
        self.assertEqual(self.refresh(force=True, need=()),
                         dict(state="stored", windows=[], reason="claude_usage_unconfirmed"))
        account = self.native.account(self.settings, int(time.time()))
        self.assertEqual(account["overflow"], "disabled")
        self.assertIsNone(account["usage_at"])
        self.assertEqual(self.native.usable_windows(self.settings, int(time.time())), [])

    def test_native_exchange_is_quiet_and_metadata_is_cached(self):
        self.assertEqual(self.refresh(need=())["state"], "stored")
        self.assertEqual(self.refresh(need=()), dict(state="fresh"))
        requests = [json.loads(line)["request"] for line in self.trace.read_text().splitlines()]
        self.assertEqual(requests, [dict(subtype="initialize", hooks=None),
                                    dict(subtype="get_usage", skip_behaviors=True)])
        stored = "".join(path.read_text() for path in self.settings.parent.glob("*.json"))
        self.assertNotIn("invented@example.invalid", stored)

    def test_overflow_projection_is_bound_to_the_same_native_login(self):
        self.assertEqual(self.refresh(need=())["state"], "stored")
        self.assertEqual(self.opencode()["state"], "stored")
        for overflow, expected in [("disabled", "provider_blocked"), ("enabled", "provider_managed"),
                                   ("unknown", "unknown")]:
            current = self.native.account(self.settings, int(time.time()))
            self.native._save(self.settings, account=dict(current, overflow=overflow))
            self.assertEqual(self.openc.billing_fact(self.settings, self.route, int(time.time()))["paid_crossover"],
                             expected)
        changed = dict(current, key="f" * 32)
        with mock.patch.object(self.openc, "_native_account", return_value=changed):
            self.assertIsNone(self.openc.billing_fact(self.settings, self.route, int(time.time())))

    def test_scoped_exhaustion_is_fresh_account_bound_and_refuse_only(self):
        self.data["usage"]["rate_limits"]["model_scoped"] = [
            dict(display_name="Invented", utilization=100, resets_at=iso(self.now + 600))]
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now), "quota_exhausted")
        self.assertIsNone(self.openc.quota_problem(self.settings, dict(self.route, model="another-family"), self.now))
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now + 61), "quota_exhausted")
        self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now + 600))

    def test_account_wide_exhaustion_is_bound_to_the_current_login(self):
        self.data["usage"]["rate_limits"]["five_hour"] = dict(utilization=100, resets_at=iso(self.now + 600))
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        current = self.native.account(self.settings, self.now)
        now = current["observed_at"]
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, now), "quota_exhausted")
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.route, now), self.now + 600 - now)
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, now + 61), "quota_exhausted")
        self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now + 600))
        self.assertIsNone(self.openc.quota_problem(self.settings, dict(self.route, pool="other"), now))
        self.native._save(self.settings, account=dict(current, usage_at=None))
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, now), "quota_exhausted")
        changed = dict(current, generation="f" * 32)
        self.native._save(self.settings, identity=dict(key=changed["key"], generation=changed["generation"]),
                          account=changed)
        self.assertIsNone(self.openc.quota_problem(self.settings, self.route, now))

    def test_google_account_proves_oauth_sub_and_keeps_generation_across_token_refresh(self):
        self.freeze()
        self.assertEqual(self.opencode(family="google")["state"], "stored")
        now = int(time.time())
        fact = self.openc.billing_fact(self.settings, self.google_route, now)
        self.assertIsNotNone(fact)
        self.assertEqual(fact["paid_crossover"], "unknown")
        stored = (self.settings.parent / self.openc.STORE_FILE).read_text()
        for raw in ("ACCESS-SENTINEL", "REFRESH-SENTINEL", "u@example.invalid", "dpopKey", "sub-1", "secret"):
            self.assertNotIn(raw, stored)
        first = self.openc._account(self.settings, "google", now)
        self.assertEqual(self.opencode(family="google", force=True, credentials=[
            self.google(access="ROTATED-ACCESS", refresh="ROTATED-REFRESH")])["state"], "stored")
        again = self.openc._account(self.settings, "google", int(time.time()))
        self.assertEqual((again["key"], again["generation"]), (first["key"], first["generation"]))
        self.assertEqual(self.opencode(family="google", force=True, credentials=[self.google(sub="sub-2")])["state"],
                         "stored")
        rotated = self.openc._account(self.settings, "google", int(time.time()))
        self.assertNotEqual(rotated["generation"], first["generation"])

    def test_google_refuses_unproved_or_ambiguous_credentials_and_clears_continuity(self):
        self.freeze()
        self.assertEqual(self.opencode(family="google")["state"], "stored")
        original = self.openc._account(self.settings, "google", int(time.time()))["generation"]
        second = dict(self.google(), id="invented-second")
        api_key = dict(id="invented-api", integrationID="google", active=True,
                       value=dict(type="key", key="API-SENTINEL"))
        refused = {
            "blank sub": [self.google(sub="   ")],
            "missing sub": [self.google(sub=None)],
            "wrong type": [self.google(type="api")],
            "wrong method": [self.google(methodID="api-key")],
            "non-object metadata": [self.google(metadata=None)],
            "inactive": [self.google(active=False)],
            "duplicate active": [self.google(), second],
            "pay-per-use key only": [api_key],
        }
        for name, rows in refused.items():
            with self.subTest(name=name):
                result = self.opencode(family="google", force=True, credentials=rows)
                self.assertEqual(result["families"], {"google": "opencode_google_unsupported"})
                self.assertIsNone(self.openc._account(self.settings, "google", int(time.time())))
        self.assertEqual(self.opencode(family="google", force=True, credentials=[self.google(), api_key])["state"],
                         "stored")
        self.assertNotEqual(self.openc._account(self.settings, "google", int(time.time()))["generation"], original)

    def test_distinct_subjects_that_differ_only_in_whitespace_never_share_continuity(self):
        self.freeze()
        self.assertEqual(self.opencode(family="google")["state"], "stored")
        first = self.openc._account(self.settings, "google", self.now)
        self.assertEqual(self.opencode(family="google", force=True, credentials=[self.google(sub=" sub-1 ")])["state"],
                         "stored")
        padded = self.openc._account(self.settings, "google", self.now)
        self.assertNotEqual((padded["key"], padded["generation"]), (first["key"], first["generation"]))
        self.assertEqual(self.opencode(family="google", force=True, credentials=[self.google(sub="   ")])["families"],
                         {"google": "opencode_google_unsupported"})

    def test_google_quota_gate_and_retry_at(self):
        self.freeze()
        google_limit = importlib.import_module("runtime.plans.google.limit")
        self.assertEqual(self.opencode(family="google")["state"], "stored")
        now = int(time.time())
        account = self.openc._account(self.settings, "google", now)
        binding = (account["key"], account["generation"])
        producer = self.openc._producer("google", account)
        source = self.observations.LocalSource(self.settings)
        route = self.google_route
        google_limit.record(self.settings.parent, now, kind="quota", observed_at_ms=now * 1000, event_id="1" * 32,
                            binding=binding, retry_after_seconds=600)
        self.assertEqual(self.openc._quota_gate(self.settings, route, now, producer), ("quota_exhausted", 600))
        self.assertEqual(source.quota_retry_at(route, now), now + 600)
        marker = importlib.import_module("runtime.accounts.subscription_billing").marker(
            self.openc.billing_fact(self.settings, route, now), route, now)
        self.assertEqual(source.ranking_meters(dict(route, account_marker=marker), now), {})
        self.assertIsNone(source.quota_recheck_key(route))
        google_limit.record(self.settings.parent, now + 1, kind="ineligible", observed_at_ms=(now + 1) * 1000,
                            event_id="2" * 32, binding=binding)
        self.assertEqual(self.openc._quota_gate(self.settings, route, now + 1, producer),
                         ("billing_unverified", None))
        self.assertIsNone(source.quota_retry_at(route, now + 1))
        self.assertEqual(self.opencode(family="google", force=True, credentials=[self.google(sub="sub-2")])["state"],
                         "stored")
        self.assertEqual(self.openc._quota_gate(self.settings, route, now + 1, producer),
                         ("billing_unverified", None))
        self.assertEqual(self.openc._quota_gate(Path(self.tmp.name) / "empty" / "router.json", route, now, producer),
                         ("billing_unverified", None))

    def test_antigravity_agy_usage_proves_account(self):
        self.freeze()
        self.assertEqual(self.opencode(family="antigravity")["state"], "stored")
        now = int(time.time())
        fact = self.openc.billing_fact(self.settings, self.antigravity_route, now)
        self.assertIsNotNone(fact)
        self.assertEqual(fact["paid_crossover"], "unknown")

    def test_stored_antigravity_account_stays_valid(self):
        self.freeze()
        self.assertEqual(self.opencode(family="antigravity")["state"], "stored")
        stored = json.loads(self.openc._store(self.settings).read_text())
        self.assertEqual(stored["antigravity"]["account"]["source"], "agy-acp")
        self.assertIsNotNone(self.openc._part(stored, "antigravity")["account"])
        self.assertIsNotNone(self.openc._account(self.settings, "antigravity", int(time.time())))

    def test_antigravity_refusals_end_continuity(self):
        self.freeze()
        self.assertEqual(self.opencode(family="antigravity")["state"], "stored")
        original = self.openc._account(self.settings, "antigravity", int(time.time()))["generation"]
        refused = {
            "signed out": dict(status="UNAUTHENTICATED"),
            "sign-in required": dict(status="FAIL", error=dict(code="UNAUTHENTICATED")),
        }
        for name, payload in refused.items():
            with self.subTest(name=name):
                result = self.opencode(family="antigravity", force=True, agy_payload=payload)
                self.assertEqual(result["families"], {"antigravity": "agy_unavailable"})
                self.assertIsNone(self.openc._account(self.settings, "antigravity", int(time.time())))
        self.assertEqual(self.opencode(family="antigravity", force=True)["state"], "stored")
        self.assertNotEqual(self.openc._account(self.settings, "antigravity", int(time.time()))["generation"], original)

    def test_antigravity_store_has_no_secrets(self):
        self.freeze()
        self.assertEqual(self.opencode(family="antigravity")["state"], "stored")
        self.assertIsNotNone(self.openc._account(self.settings, "antigravity", int(time.time())))
        stored = (self.settings.parent / self.openc.STORE_FILE).read_text()
        for raw in ("ACCOUNT-SENTINEL", "u@example.invalid", "ACCESS-SENTINEL", "REFRESH-SENTINEL", "API-SENTINEL"):
            self.assertNotIn(raw, stored)

    def weekly_only(self, percent=100):
        """Claude Code 2.1.323 shape: no five-hour meter, a confirmed unscoped weekly limit reset in 600 s."""
        reset = iso(self.now + 600)
        rate = self.data["usage"]["rate_limits"]
        rate["five_hour"] = None
        rate["seven_day"] = dict(utilization=percent, resets_at=reset)
        rate["limits"] = [dict(kind="weekly_all", scope=None, percent=percent, resets_at=reset)]
        self.write(self.data)

    def test_claude_fallback_gate(self):
        self.weekly_only()
        rate = self.data["usage"]["rate_limits"]
        del rate["seven_day"]["resets_at"]
        rate["limits"][0]["resets_at"] = None
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=())
            self.assertEqual(self.opencode()["state"], "stored")
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.route, self.now + 61), 14339)
        self.assertEqual(self.native.usable_windows(self.settings, self.now), [])

    def test_weekly_only_exhaustion_is_bound_and_expires_at_reset(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=()), dict(state="stored", windows=[], reason="claude_window_missing"))
            self.assertEqual(self.opencode()["state"], "stored")
        account = self.native.account(self.settings, self.now)
        self.assertIsNone(account["usage_at"])
        self.assertEqual(self.native.usable_windows(self.settings, self.now), [])
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now + 61), "quota_exhausted")
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.route, self.now + 61), 600 - 61)
        self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now + 600))

    def test_scoped_evidence_needs_the_catalog_bound_to_the_account(self):
        self.data["usage"]["rate_limits"]["model_scoped"] = [
            dict(display_name="Invented", utilization=100, resets_at=iso(self.now + 600))]
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        native_catalog = importlib.import_module("runtime.plans.claude.catalog")
        with mock.patch.object(native_catalog, "stored", return_value=None):
            self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now))
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now), "quota_exhausted")

    def test_catalog_from_another_generation_blocks_only_account_wide_marks(self):
        self.data["usage"]["rate_limits"]["model_scoped"] = [
            dict(display_name="Invented", utilization=100, resets_at=iso(self.now + 600))]
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=())
            self.opencode()
        native_catalog = importlib.import_module("runtime.plans.claude.catalog")
        stored = native_catalog.stored(self.settings, "claude-code")
        other = dict(stored, binding=dict(stored["binding"], connection="account:" + "0" * 32 + ":" + "1" * 32))
        direct = dict(self.route, model="invented-current")
        with mock.patch.object(native_catalog, "stored", return_value=other):
            self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now))
        self.assertEqual(self.openc.quota_problem(self.settings, direct, self.now), "quota_exhausted")
        with mock.patch.object(native_catalog, "stored", return_value=None):
            self.assertIsNone(self.openc.quota_problem(self.settings, direct, self.now))

    def test_missing_quota_record_does_not_gate(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=())
            self.opencode()
        path = self.native._store(self.settings)
        value = json.loads(path.read_text())
        self.assertIn("quota", value)
        del value["quota"]
        path.write_text(json.dumps(value))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now))

    def test_malformed_or_unsafe_quota_records_are_ignored(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=())
            self.opencode()
        current = self.native.account(self.settings, self.now)
        self.native._save(self.settings, quota=dict(key=current["key"], generation=current["generation"],
                                                    record=dict(meters="bad", inventory=None)))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now))
        self.native._save(self.settings, quota="bad")
        self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now))
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=(), force=True)
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now), "quota_exhausted")
        self.native._store(self.settings).chmod(0o644)
        self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now))

    def test_quota_is_refused_when_the_account_switches_between_billing_and_quota_reads(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=())
            self.opencode()
        current = self.native.account(self.settings, self.now)
        changed = dict(current, generation="f" * 32)
        quota = importlib.import_module("runtime.plans.claude.quota")
        evidence = dict(meters={"7d": dict(exhausted=True, reset_at=self.now + 600)}, scopes_complete=False,
                        earliest=self.now - 60, latest=self.now)
        other = quota.merge({}, evidence, now=self.now)
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now), "quota_exhausted")
        original = self.native._bound_exhaustion

        def switch(*args, **kwargs):
            self.native._save(self.settings, identity=dict(key=changed["key"], generation=changed["generation"]),
                              account=changed, quota=dict(key=changed["key"], generation=changed["generation"],
                                                          record=other))
            return original(*args, **kwargs)

        with mock.patch.object(self.native, "_bound_exhaustion", side_effect=switch):
            self.assertIsNone(self.openc.quota_problem(self.settings, self.route, self.now))
        self.assertIsNone(self.native.exhaustion_left(self.settings, self.route, self.now, native="0" * 32))

    def become_second_login(self):
        """Switch the native login and the OpenCode fact to another account whose weekly limit is exhausted."""
        self.data["initialize"]["account"]["email"] = "other@example.invalid"
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=(), force=True)["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")

    def crossing_source(self, pending):
        """The production LocalSource; only its first billing read is followed by the switch in `pending`."""
        class Crossing(self.observations.LocalSource):
            def acquire_billing(self, routes, now):
                return None

            def billing(self, route, now):
                found = super().billing(route, now)
                if pending:
                    pending.pop()()
                return found
        return Crossing(self.settings)

    def test_exhaustion_left_keeps_its_three_argument_form(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=())
            self.opencode()
        native = self.openc._account(self.settings, "claude", self.now)["native"]
        self.assertEqual(self.native.exhaustion_left(self.settings, self.route, self.now), 600)
        self.assertEqual(self.native.exhaustion_left(self.settings, self.route, self.now, native=native), 600)
        self.assertIsNone(self.native.exhaustion_left(self.settings, self.route, self.now, native="0" * 32))
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now, producer="0" * 32),
                         "billing_unverified")

    def test_stable_second_login_with_exhaustion_excludes_as_quota(self):
        with mock.patch("time.time", return_value=self.now):
            self.become_second_login()
        source = self.observations.LocalSource(self.settings)
        kept, excluded = self.observations.eligible([self.route], source, self.now)
        self.assertEqual((kept, excluded), ([], [dict(route=self.route["route"], reason="quota_exhausted")]))

    def test_crossed_login_between_billing_and_quota_is_billing_unverified(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        first = self.native.account(self.settings, self.now)["key"]
        kept, excluded = self.observations.eligible([self.route], self.crossing_source([self.become_second_login]),
                                                    self.now)
        self.assertEqual((kept, excluded), ([], [dict(route=self.route["route"], reason="billing_unverified")]))
        self.assertNotEqual(self.native.account(self.settings, self.now)["key"], first)
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now), "quota_exhausted")

    def test_roster_reports_a_crossed_claude_login_as_billing_unverified(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        models = [dict(provider="claude-agent", id="invented", model=None, family=None, variants=["high"],
                       context=None, released=5)]
        answer = self.council.roster(dict(v=1, models=models), state_dir=self.settings.parent,
                                     source=self.crossing_source([self.become_second_login]), now=self.now)
        self.assertEqual([seat["status"] for seat in answer["seats"]], ["billing_unverified"])

    def switch_native_login(self):
        """Switch only the native login to another account whose weekly limit is exhausted; OpenCode keeps its fact."""
        self.data["initialize"]["account"]["email"] = "other@example.invalid"
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=(), force=True)["state"], "stored")

    def gate_source(self, pending):
        """The production LocalSource; `pending` runs right after the quota gate's own account read."""
        opencode_account = importlib.import_module("runtime.accounts.opencode_account")

        class Gate(self.observations.LocalSource):
            def acquire_billing(self, routes, now):
                return None

            def quota_for_billing(self, route, now, fact):
                original = opencode_account._account

                def after_read(*args, **kwargs):
                    found = original(*args, **kwargs)
                    if pending:
                        pending.pop()()
                    return found
                with mock.patch.object(opencode_account, "_account", side_effect=after_read):
                    return super().quota_for_billing(route, now, fact)
        return Gate(self.settings)

    def test_native_switch_after_the_gate_read_is_billing_unverified(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        pending = [self.switch_native_login]
        kept, excluded = self.observations.eligible([self.route], self.gate_source(pending), self.now)
        self.assertEqual(pending, [])
        self.assertEqual((kept, excluded), ([], [dict(route=self.route["route"], reason="billing_unverified")]))

    def test_roster_reports_a_native_switch_after_the_gate_read_as_billing_unverified(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        models = [dict(provider="claude-agent", id="invented", model=None, family=None, variants=["high"],
                       context=None, released=5)]
        answer = self.council.roster(dict(v=1, models=models), state_dir=self.settings.parent,
                                     source=self.gate_source([self.switch_native_login]), now=self.now)
        self.assertEqual([seat["status"] for seat in answer["seats"]], ["billing_unverified"])

    def test_stable_proved_account_without_quota_stays_eligible(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        source = self.observations.LocalSource(self.settings)
        kept, excluded = self.observations.eligible([self.route], source, self.now)
        self.assertEqual(excluded, [])
        self.assertEqual([item["route"] for item in kept], [self.route["route"]])
        answer = self.council.roster(dict(v=1, models=[dict(provider="claude-agent", id="invented", model=None,
                                                            family=None, variants=["high"], context=None,
                                                            released=5)]),
                                     state_dir=self.settings.parent, source=self.gate_source([]), now=self.now)
        self.assertEqual([seat["status"] for seat in answer["seats"]], ["ok"])

    def test_bound_exhaustion_reports_binding_and_remaining_separately(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=())
            self.opencode()
        native = self.openc._account(self.settings, "claude", self.now)["native"]
        self.assertEqual(self.native._bound_exhaustion(self.settings, self.route, self.now, native),
                         (True, 600))
        self.assertEqual(self.native._bound_exhaustion(self.settings, self.route, self.now, "0" * 32),
                         (False, None))
        current = self.native.account(self.settings, self.now)
        quota = importlib.import_module("runtime.plans.claude.quota")
        bad = quota.merge({}, dict(meters={"7d": dict(exhausted=True, reset_at=self.now + 600)},
                                   scopes_complete=False, earliest=self.now - 60, latest=self.now), now=self.now)
        self.native._save(self.settings, quota=dict(key=current["key"], generation=current["generation"],
                                                    record=dict(bad, meters="malformed")))
        self.assertEqual(self.native._bound_exhaustion(self.settings, self.route, self.now, native), (True, None))

    def test_unusable_quota_row_on_a_matching_account_is_not_billing_unverified(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=(), force=True)
            self.opencode()
        current = self.native.account(self.settings, self.now)
        self.native._save(self.settings, quota=dict(key=current["key"], generation=current["generation"],
                                                    record="malformed"))
        kept, excluded = self.observations.eligible([self.route], self.observations.LocalSource(self.settings),
                                                    self.now)
        self.assertEqual(excluded, [])
        self.assertEqual(len(kept), 1)

    def test_weekly_exhaustion_is_stored_without_publishing_a_usage_snapshot(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["windows"], [])
        self.assertFalse(self.native.usable(self.settings, self.now))
        self.assertIsNone(self.native.account(self.settings, self.now)["usage_at"])
        self.assertIsNotNone(self.native.account(self.settings, self.now))

    def test_huge_integer_in_one_meter_keeps_valid_weekly_evidence(self):
        rate = self.data["usage"]["rate_limits"]
        rate["five_hour"] = dict(utilization=10 ** 400, resets_at=iso(self.now + 3600))
        rate["seven_day"] = dict(utilization=100, resets_at=iso(self.now + 600))
        rate["limits"] = [dict(kind="weekly_all", scope=None, percent=100, resets_at=iso(self.now + 600))]
        self.write(self.data)
        with self.assertRaisesRegex(self.native.ReadError, "claude_usage_invalid"):
            self.native.parse_usage(self.data["usage"], self.now, self.now)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(need=())["reason"], "claude_usage_invalid")
            self.assertEqual(self.opencode()["state"], "stored")
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now), "quota_exhausted")

    def test_received_is_the_usage_answer_not_child_cleanup(self):
        clock = [float(self.now)]
        stop = self.native.lifecycle._stop

        def cleanup(process, normal):
            clock[0] += 5
            stop(process, normal)

        with mock.patch("time.time", side_effect=lambda: clock[0]), \
                mock.patch.object(self.native.lifecycle, "_stop", side_effect=cleanup):
            _init, _use, started, received = self.native.exchange(self.command, self.environ)
        self.assertEqual((started, received, clock[0]), (float(self.now), float(self.now), float(self.now + 5)))

    def test_eligibility_and_roster_follow_the_bound_claude_evidence(self):
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.refresh(need=())
            self.opencode()
            self.opencode("go", weekly=20)
        go = dict(self.route, route="opencode-go-subscription:first", provider="opencode-go", model="glm",
                  pool="opencode-go-subscription", account="opencode-go-workspace")

        class Local(self.observations.LocalSource):
            def acquire_billing(self, routes, now):
                return None

        source = Local(self.settings)
        kept, excluded = self.observations.eligible([self.route, go], source, self.now)
        self.assertEqual([item["route"] for item in kept], [go["route"]])
        self.assertEqual(excluded, [dict(route=self.route["route"], reason="quota_exhausted")])
        models = [dict(provider="claude-agent", id="invented", model=None, family=None, variants=["high"],
                       context=None, released=5),
                  dict(provider="opencode-go", id="glm", model=None, family=None, variants=["high"],
                       context=None, released=5)]
        answer = self.council.roster(dict(v=1, models=models), state_dir=self.settings.parent, source=source,
                                     now=self.now)
        self.assertEqual([seat["status"] for seat in answer["seats"]], ["quota_exhausted", "ok"])

    def test_go_reads_quota_once_with_the_selected_key_and_no_console_usage_call(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.opencode("go")["state"], "stored")
            self.assertEqual(self.go_requests, ["CREDENTIAL-SENTINEL"])
            self.assertEqual(self.opencode("go")["state"], "fresh")
            self.assertEqual(self.go_requests, [])
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now), "quota_exhausted")
        self.assertEqual(self.openc.billing_fact(self.settings, self.go_route, self.now)["paid_crossover"], "unknown")
        self.assertEqual(self.trace.read_text().splitlines(), ["/api/credential", "/api/provider",
                                                              "/api/provider", "/api/credential"])
        self.assertNotIn("CREDENTIAL-SENTINEL", "".join(p.read_text() for p in self.settings.parent.glob("*.json")))

    def test_go_proves_its_workspace_after_the_private_provider_catalog_is_ready(self):
        result = self.opencode("go", provider_requires_warmup=True)
        self.assertEqual(result, dict(state="stored", reason=None, families={"go": None}))
        self.assertEqual(self.go_requests, ["CREDENTIAL-SENTINEL"])
        self.assertEqual(self.trace.read_text().splitlines(), ["/api/credential", "/api/provider",
                                                              "/api/provider", "/api/credential"])

    def test_go_refuses_a_catalog_without_authentication(self):
        result = self.opencode("go", catalog_fault="no_auth")
        self.assertEqual(result["families"], {"go": "opencode_output_invalid"})
        self.assertEqual(self.go_requests, [])

    def test_go_refuses_complete_json_in_a_truncated_http_response(self):
        result = self.opencode("go", catalog_fault="short_body")
        self.assertEqual(result["families"], {"go": "opencode_output_invalid"})
        self.assertEqual(self.go_requests, [])

    def expire_catalog_at(self, fault, marker, matches):
        """Expire the synthetic deadline only after the target child reaches its blocking operation."""
        popen = subprocess.Popen
        deadline = 90
        ready = self.trace.with_name(marker)
        reached = False

        def spawn(argv, **kwargs):
            nonlocal reached
            child = popen(argv, **kwargs)
            if matches(argv):
                end = time.monotonic() + 60
                while not ready.exists() and time.monotonic() < end:
                    time.sleep(0.02)
                reached = ready.exists()
            return child

        opencode_cli = importlib.import_module("runtime.accounts.opencode_cli")
        with mock.patch.object(opencode_cli, "time", wraps=time) as clock, \
                mock.patch.object(opencode_cli.subprocess, "Popen", side_effect=spawn):
            clock.monotonic.side_effect = lambda: time.monotonic() + (deadline if reached else 0)
            result = self.opencode("go", catalog_fault=fault, timeout=deadline)
        self.assertTrue(reached, f"synthetic transport did not reach {marker}")
        return result

    def test_go_bounds_the_entire_catalog_http_exchange(self):
        result = self.expire_catalog_at("slow_headers", "headers-started",
                                        lambda argv: len(argv) > 4 and "_catalog_child(" in argv[4])
        self.assertEqual(result["families"], {"go": "opencode_timeout"})
        self.assertEqual(self.go_requests, [])

    def test_go_stops_the_warmup_command_group_on_timeout(self):
        result = self.expire_catalog_at("warmup_hangs", "warmup.descendant", lambda argv: "models" in argv)
        self.assertEqual(result["families"], {"go": "opencode_timeout"})
        self.assertEqual(self.trace.with_name("warmup.descendant").read_text(), "stopped")

    def test_go_partial_meters_pause_until_reset_not_the_old_sixty_second_cutoff(self):
        reset = self.now + 800
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.opencode("go", usage={
                "rolling": dict(status="ok", percent=True, resetsAt=iso(reset)),
                "weekly": go_meter(reset, 100, "rate-limited"),
            })["state"], "stored")
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.go_route, self.now + 61), 739)
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, reset - 1), "quota_exhausted")
        self.assertIsNone(self.openc.quota_problem(self.settings, self.go_route, reset))

    def test_go_rate_limited_without_reset(self):
        limited = dict(status="rate-limited", percent=80)
        with mock.patch("time.time", return_value=self.now):
            for name in ("rolling", "weekly", "monthly"):
                for row in (limited, dict(limited, resetsAt="later"), dict(limited, resetsAt=iso(self.now + 32 * 86400))):
                    with self.subTest(name=name, row=row):
                        _, meters, (_, hints) = self.go.sample("unused", 0, reader=lambda *_: dict(usage={name: row}))
                        self.assertEqual(hints, {})
                        self.assertEqual(self.go.active(meters, self.now + 14399).keys(), {name})
                        self.assertEqual(self.go.active(meters, self.now + 14400), {})
            for row in (dict(limited, resetsAt=iso(self.now)), dict(limited, percent=True),
                        dict(limited, status="unknown"), dict(status="ok", percent=100), dict(status="ok", percent=20)):
                self.assertEqual(self.go.sample("unused", 0, reader=lambda *_: dict(usage=dict(weekly=row)))[1], {})
            self.opencode("go", usage=dict(weekly=limited))
        other = dict(self.go_route, route="opencode-go-subscription:second", model="second")
        for route in (self.go_route, other):
            self.assertEqual(self.openc.quota_retry_after(self.settings, route, self.now), 14400)
            self.assertEqual(self.openc.quota_retry_after(self.settings, route, self.now + 61), 14339)
        for elapsed, row, end in (
            (61, limited, 14461),
            (62, go_meter(self.now + 600, 100, "rate-limited"), 14461),
            (63, dict(status="ok", percent=20), 14461),
            (64, go_meter(self.now + 20000, 100, "rate-limited"), 20000),
            (65, limited, 20000),
            (66, go_meter(self.now + 600, 20), None),
        ):
            now = self.now + elapsed
            with mock.patch("time.time", return_value=now):
                self.publish_go_sample(dict(weekly=row), now)
            self.assertEqual(self.openc.quota_retry_after(self.settings, self.go_route, now), end and end - elapsed)

    def test_go_only_newer_valid_meter_evidence_clears_its_own_pause(self):
        short, long = self.now + 500, self.now + 800
        limited = {"rolling": go_meter(short, 100, "rate-limited"), "weekly": go_meter(long, 100, "rate-limited")}
        recovered = {"weekly": go_meter(long, 10)}
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go", usage=limited)
        for seconds, meters, remaining in (
            (0, recovered, 800),
            (100, {}, 700),
            (101, {"weekly": go_meter(self.now, 10)}, 699),
            (101, {"weekly": go_meter(long, 100, "ok")}, 699),
            (102, recovered, 398),
            (103, {"rolling": go_meter(short, 0)}, None),
        ):
            now = self.now + seconds
            with self.subTest(seconds=seconds), mock.patch("time.time", return_value=now):
                self.publish_go_sample(meters, now)
                self.assertEqual(self.openc.quota_retry_after(self.settings, self.go_route, now), remaining)

    def test_go_does_not_carry_a_pause_across_key_or_billing_fact_changes(self):
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go")
            first = self.openc.billing_fact(self.settings, self.go_route, self.now)
            self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now), "quota_exhausted")
            self.opencode("go", usage={}, key="NEXT-KEY-SENTINEL", force=True)
        source = self.observations.LocalSource(self.settings)
        self.assertIsNotNone(source.billing(self.go_route, self.now))
        self.assertIsNone(source.quota(self.go_route, self.now))
        with mock.patch.object(source, "billing", return_value=first):
            kept, excluded = self.observations.eligible([self.go_route], source, self.now)
        self.assertEqual(kept, [])
        self.assertEqual(excluded, [dict(route=self.go_route["route"], reason="billing_unverified")])

    def test_go_override_skips_quota_not_billing_and_keeps_prior_evidence(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.opencode("go")["state"], "stored")
            first = self.openc.billing_fact(self.settings, self.go_route, self.now)
            self.assertEqual(self.opencode("go", base_url="https://example.invalid/inference/go/v1",
                                           force=True)["state"], "stored")
            self.assertEqual(self.go_requests, [])
            self.assertEqual(self.openc.billing_fact(self.settings, self.go_route, self.now), first)
            self.assertIsNone(self.openc.quota_problem(self.settings, self.go_route, self.now))
            self.assertEqual(self.opencode("go", usage={}, force=True)["state"], "stored")
            self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now), "quota_exhausted")

    def test_go_transport_uses_fixed_tls_destination_and_rejects_untrusted_responses(self):
        body = json.dumps(dict(usage=dict(weekly=go_meter(self.now + 600, 100, "rate-limited")))).encode()
        for code, age, length, data, expected in (
            (200, None, 0, body, body),
            (302, None, 0, b"", None),
            (403, "60", 0, b"", None),
            (200, "60", 0, body, None),
            (200, None, 1, body, None),
            (200, None, 0, b"x" * 32769, None),
        ):
            with self.subTest(code=code, age=age, length=length), mock.patch("http.client.HTTPSConnection") as connect:
                connection = connect.return_value
                reply = connection.getresponse.return_value.__enter__.return_value
                reply.status = code
                reply.length = length
                reply.getheader.return_value = age
                reply.read1.side_effect = [data, b""]
                self.assertEqual(self.go.http_usage("SYNTHETIC-KEY", 5), expected)
                self.assertEqual(connect.call_args.args, ("opencode.ai",))
                method, path = connection.request.call_args.args
                self.assertEqual((method, path), ("GET", "/inference/go/v1/usage"))
                self.assertEqual(connection.request.call_args.kwargs["headers"]["Authorization"],
                                 "Bearer SYNTHETIC-KEY")
                connection.request.assert_called_once()
                connection.close.assert_called_once()
                if code != 200 or age is not None:
                    reply.read1.assert_not_called()

    def test_go_request_keeps_the_key_off_argv_and_enforces_a_child_deadline(self):
        with mock.patch.object(self.go.subprocess, "Popen") as start:
            self.assertIsNone(self.openc._go_request("SYNTHETIC-KEY", time.monotonic() + 5))
            start.assert_not_called()  # The test HOME disables the real request.
        with mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""}), \
                mock.patch("http.client.HTTPSConnection", side_effect=AssertionError("network must run in child")), \
                mock.patch.object(self.go.subprocess, "Popen") as start:
            worker = start.return_value.__enter__.return_value
            worker.poll.return_value = None
            worker.communicate.side_effect = subprocess.TimeoutExpired([], 0.1)
            clock = [10.0]
            with mock.patch("time.monotonic", side_effect=lambda: clock[0]):
                def expired():
                    clock[0] += 2
                    return False
                self.assertIsNone(self.openc._go_request("SYNTHETIC-KEY", 15.0, cancelled=expired))
        argv, options = start.call_args.args[0], start.call_args.kwargs
        self.assertNotIn("SYNTHETIC-KEY", " ".join(argv))
        self.assertNotIn("SYNTHETIC-KEY", options["env"].values())
        self.assertEqual(worker.communicate.call_args_list[0].args[0], b"SYNTHETIC-KEY\n")
        worker.kill.assert_called_once()
        worker.wait.assert_called_once()

    def test_go_request_cancellation_reaps_the_owned_usage_child(self):
        created = self.root / "go-child.pid"
        spawn = subprocess.Popen
        harness = ("import os, sys, time; from pathlib import Path; "
                   "assert sys.stdin.buffer.read() == b'SYNTHETIC-KEY\\n'; "
                   "Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(20)")

        def fake_child(argv, **kwargs):
            self.assertNotIn("SYNTHETIC-KEY", " ".join(argv))
            return spawn([sys.executable, "-I", "-B", "-c", harness, str(created)], **kwargs)

        with mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""}), \
                mock.patch.object(self.go.subprocess, "Popen", side_effect=fake_child):
            self.assertIsNone(self.openc._go_request("SYNTHETIC-KEY", time.monotonic() + 10,
                                                    cancelled=created.exists))
        with self.assertRaises(ProcessLookupError):
            os.kill(int(created.read_text()), 0)

    def test_go_discovery_reaps_a_cancelled_credential_child(self):
        created = self.root / "credential-child.pid"
        script = ("import os, sys, time; from pathlib import Path; "
                  "Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(20)")
        with self.assertRaises(KeyboardInterrupt):
            self.openc._read_command([sys.executable, "-I", "-B", "-c", script, str(created)],
                                      self.environ, time.monotonic() + 10, cancelled=created.exists)
        with self.assertRaises(ProcessLookupError):
            os.kill(int(created.read_text()), 0)

    def test_go_clock_rollback_does_not_delete_known_quota(self):
        reset = self.now + 800
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go", usage={"weekly": go_meter(reset, 100, "rate-limited")})
        with mock.patch("time.time", return_value=self.now - 60):
            self.opencode("go", force=True, usage={})
        self.assertIsNone(self.openc.quota_retry_after(self.settings, self.go_route, self.now - 60))
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.go_route, self.now), 800)

    def test_go_exhaustion_wins_a_same_second_tie_but_recovery_does_not(self):
        reset = self.now + 800
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go", usage={"weekly": go_meter(reset, 20)})
            self.publish_go_sample({"weekly": go_meter(reset, 100, "rate-limited")}, self.now)
            self.assertEqual(self.openc.quota_retry_after(self.settings, self.go_route, self.now), 800)
            self.publish_go_sample({"weekly": go_meter(reset, 20)}, self.now)
            self.assertEqual(self.openc.quota_retry_after(self.settings, self.go_route, self.now), 800)

    def publish_go_sample(self, meters, at):
        """Exercise storage ordering without asking the rate guard for impossible back-to-back reads."""
        sample = self.go.sample("unused", 0, reader=lambda *_: dict(usage=meters))
        def publish(part):
            account = part["account"]
            return dict(go_quota=self.openc._go_quota(part, account["key"], account["generation"], sample, at))
        self.openc._transition(self.settings, "go", publish)

    def test_go_pause_survives_a_normal_refresh_with_unavailable_usage(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.opencode("go")["state"], "stored")
        now = self.now + self.storage.FRESH_SECONDS + 1
        with mock.patch("time.time", return_value=now):
            self.assertEqual(self.opencode("go", usage={})["state"], "stored")
        self.assertEqual(self.go_requests, ["CREDENTIAL-SENTINEL"])
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.go_route, now), 3600 - (now - self.now))

    def go_recheck(self, at, marker=None, **options):
        subscriptions = importlib.import_module("runtime.accounts.subscription_billing")
        route = self.go_route
        marker = marker or subscriptions.marker(self.openc.billing_fact(self.settings, route, at), route, at)
        with mock.patch("time.time", return_value=at):
            return self.openc.recheck_go_quota(self.settings, route, marker=marker,
                                               deadline=options.get("deadline", time.monotonic() + 10),
                                               cancelled=options.get("cancelled", lambda: False),
                                               command=self.command, environ=self.environ)

    def test_go_recheck_refreshes_only_valid_newer_meters_without_renewing_billing(self):
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go", usage={"rolling": go_meter(start + 300, 100, "rate-limited"),
                                       "weekly": go_meter(start + 600, 100, "rate-limited"),
                                       "monthly": go_meter(start + 3600, 100, "rate-limited")})
        before = self.openc._account(self.settings, "go", start)
        healthy = dict(usage={"rolling": go_meter(start + 300, 5)})
        with mock.patch.object(self.openc, "_go_request", return_value=healthy) as read:
            self.go_recheck(start + 59)
            read.assert_not_called()
            self.go_recheck(start + 60)
            read.assert_called_once()
        after = self.openc._account(self.settings, "go", start + 60)
        self.assertEqual(after["observed_at"], before["observed_at"])
        self.assertEqual(after["generation"], before["generation"])
        self.assertFalse(after["go_quota"]["rolling"]["exhausted"])
        for meter in ("weekly", "monthly"):
            self.assertEqual(after["go_quota"][meter], before["go_quota"][meter])
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, start + 60), "quota_exhausted")

    def test_go_recheck_rejects_a_workspace_change_before_publication(self):
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go")
        before = self.openc._account(self.settings, "go", start)

        def rotate(*args, **kwargs):
            data = json.loads(self.fixture.read_text())
            console = data["answers"]["/api/credential"]["data"][1]
            console["value"]["metadata"]["orgID"] = "other-workspace"
            self.write(data)
            return dict(usage={"weekly": go_meter(start + 3600, 1)})

        with mock.patch.object(self.openc, "_go_request", side_effect=rotate) as read:
            self.go_recheck(start + 60)
        read.assert_called_once()
        self.assertEqual(self.openc._account(self.settings, "go", start + 60), before)

    def test_go_recheck_rejects_a_same_key_replacement_generation_and_expired_proof(self):
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go")
        before = self.openc._account(self.settings, "go", start)
        store = self.openc._store(self.settings)
        mark = self.marker_of(self.go_route, start)
        clock = [start + 60]

        def replace(*args, **kwargs):
            binding = dict(key=before["key"], generation="f" * 32)
            self.openc._transition(self.settings, "go", lambda part: dict(
                identity=binding, account=dict(part["account"], **binding)))
            return dict(usage={"weekly": go_meter(start + 3600, 5)})

        with mock.patch.object(self.openc, "_go_request", side_effect=replace) as read:
            self.go_recheck(clock[0], marker=mark)
            read.assert_called_once()
        state = self.storage._read(store)
        self.assertEqual(state["go"]["go_quota"]["meters"], before["go_quota"])
        self.assertEqual(state["go"]["account"]["generation"], "f" * 32)

        # Put the original proof back, then let it expire during a healthy exchange.
        original = dict(key=before["key"], generation=before["generation"])
        self.openc._transition(self.settings, "go", lambda part: dict(
            identity=original, account=dict(part["account"], **original)))
        persisted = store.read_bytes()
        clock[0] = start + 899

        def expire(*args, **kwargs):
            clock[0] += 1
            return dict(usage={"weekly": go_meter(start + 3600, 5)})

        with mock.patch("time.time", side_effect=lambda: clock[0]), \
                mock.patch.object(self.openc, "_go_request", side_effect=expire) as read:
            self.openc.recheck_go_quota(self.settings, self.go_route, marker=mark,
                                       deadline=time.monotonic() + 10, cancelled=lambda: False,
                                       command=self.command, environ=self.environ)
            read.assert_called_once()
        self.assertEqual(store.read_bytes(), persisted)

    def test_go_busy_observers_preserve_billing_and_the_owned_attempt(self):
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go")
        before = self.openc._account(self.settings, "go", start)
        attempts = self.settings.parent / self.go.ATTEMPTS
        previous = attempts.read_bytes()
        with self.storage._locked(self.openc._store(self.settings)), \
                mock.patch.object(self.openc, "_go_request") as read, \
                mock.patch.object(self.openc, "_api", wraps=self.openc._api) as discovery:
            self.go_recheck(start + 60)
            read.assert_not_called()
            discovery.assert_not_called()
        self.assertEqual(attempts.read_bytes(), previous)

        def healthy(*args, **kwargs):
            reserved = attempts.read_bytes()
            self.go_recheck(start + 60)
            self.assertEqual(self.openc.refresh(self.settings, families=("go",))["state"], "fresh")
            normal = self.openc.refresh(self.settings, families=("go",), force=True,
                                          command=self.command, environ=self.environ, timeout=0)
            self.assertEqual(normal["state"], "busy")
            self.assertEqual(attempts.read_bytes(), reserved)
            self.assertEqual(self.openc._account(self.settings, "go", start + 60), before)
            return dict(usage={"weekly": go_meter(start + 3600, 5)})

        with mock.patch.object(self.openc, "_go_request", side_effect=healthy) as read:
            self.go_recheck(start + 60)
            read.assert_called_once()
        self.assertIsNone(self.openc.quota_problem(self.settings, self.go_route, start + 60))

    def test_go_recheck_failure_backoff_blocks_the_next_native_read_for_300_seconds(self):
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go")
        before = self.openc._account(self.settings, "go", start)
        with mock.patch.object(self.openc, "_go_request", return_value=dict(usage={})) as read:
            self.go_recheck(start + 60)
            self.go_recheck(start + 359)
            read.assert_called_once()
            self.assertEqual(self.openc._account(self.settings, "go", start + 359), before)
            self.go_recheck(start + 360)
            self.assertEqual(read.call_count, 2)

    def test_go_recheck_cancellation_and_deadline_at_flush_leave_meters_unchanged(self):
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go")
        before = self.openc._account(self.settings, "go", start)
        for i, stop in enumerate(("deadline", "cancelled")):
            with self.subTest(stop=stop):
                clock, cancelled, writes = [10.0], [False], []
                original = os.fsync

                def flush(fd):
                    original(fd)
                    writes.append(fd)
                    if len(writes) == 2:
                        if stop == "deadline":
                            clock[0] = 18.0
                        else:
                            cancelled[0] = True

                at = start + 60 + i * 300
                with mock.patch("time.monotonic", side_effect=lambda: clock[0]), \
                        mock.patch.object(os, "fsync", side_effect=flush), \
                        mock.patch.object(self.openc, "_go_request", return_value=dict(
                            usage={"weekly": go_meter(start + 3600, 5)})) as read:
                    options = dict(deadline=18.0, cancelled=lambda: cancelled[0])
                    if stop == "cancelled":
                        with self.assertRaises(KeyboardInterrupt):
                            self.go_recheck(at, **options)
                    else:
                        self.go_recheck(at, **options)
                    self.go_recheck(at + 299, deadline=25.0)
                    read.assert_called_once()
                self.assertEqual(self.openc._account(self.settings, "go", at), before)

    def test_go_monthly_recovery_fills_a_named_seat_without_renewing_billing(self):
        fixtures = importlib.import_module("tests.runtime.test_selector")
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go", usage={"monthly": go_meter(start + 3600, 100, "rate-limited")})
        mark = self.openc.billing_fact(self.settings, self.go_route, start)
        at = start + 60
        with mock.patch("time.time", return_value=at), \
                mock.patch.object(self.openc, "default_command", return_value=self.command), \
                mock.patch.object(self.openc, "_go_request", return_value=dict(
                    usage={"monthly": go_meter(start + 3600, 5)})) as native:
            answer = self.council.roster(dict(v=1, models=[fixtures.model("opencode-go", "glm-5.3-flash")]),
                                        state_dir=self.settings.parent)
            self.assertEqual(answer["seats"][0]["status"], "ok", answer)
            native.assert_called_once()
        self.assertIs(answer["admission"], False)
        self.assertNotIn("quota_retry_at", answer)
        self.assertEqual(self.openc.billing_fact(self.settings, self.go_route, at), mark)

    def test_go_pick_and_automatic_seat_start_one_read_only_for_the_missing_route(self):
        fixtures = importlib.import_module("tests.runtime.test_selector")
        start = self.now
        fetch = fixtures.Fetch(fixtures.BODY3)
        models = [fixtures.model("opencode-go", "glm-5.3-flash")]
        for offset, choose in (
            (0, lambda: fixtures.select(dict(v=2, work_kind="implementation", task=fixtures.TASK, models=models),
                                          state_dir=self.settings.parent, fetch=fetch)),
            (180, lambda: self.council.pick(dict(v=1, count=1, models=models),
                                            state_dir=self.settings.parent, fetch=fetch)),
        ):
            at = start + offset
            with self.subTest(offset=offset), mock.patch("time.time", return_value=at):
                self.opencode("go", force=True, usage={"monthly": go_meter(start + 3600, 100, "rate-limited")})
            with mock.patch("time.time", return_value=at + 60), \
                    mock.patch.object(self.openc, "default_command", return_value=self.command), \
                    mock.patch.object(self.openc, "recheck_go_quota", wraps=self.openc.recheck_go_quota) as adapter, \
                    mock.patch.object(self.openc, "_go_request", return_value=dict(
                        usage={"monthly": go_meter(start + 3600, 5)})) as native:
                first, second = choose(), choose()
                for answer in (first, second):
                    picked = answer.get("route") or next(iter(answer.get("seats", [])), {})
                    self.assertEqual(picked.get("provider"), "opencode-go", answer)
                    self.assertNotIn("_quota_evidence", picked)
                native.assert_called_once()
                adapter.assert_called_once()

    def test_go_reports_first_retry_time_while_omitted_monthly_meter_still_blocks(self):
        fixtures = importlib.import_module("tests.runtime.test_selector")
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go", usage={"weekly": go_meter(start + 120, 100, "rate-limited"),
                                       "monthly": go_meter(start + 3600, 100, "rate-limited")})
        models = [fixtures.model("opencode-go", "glm-5.3-flash")]
        with mock.patch("time.time", return_value=start + 60), \
                mock.patch.object(self.openc, "default_command", return_value=self.command), \
                mock.patch.object(self.openc, "_go_request", return_value=dict(
                    usage={"rolling": go_meter(start + 600, 5),
                           "monthly": dict(status="ok", percent=100, resetsAt=iso(start + 3600))})) as native:
            answer = self.council.roster(dict(v=1, models=models), state_dir=self.settings.parent)
            self.assertEqual(answer["seats"][0]["status"], "quota_exhausted")
            self.assertEqual(answer["quota_retry_at"], start + 120)
            native.assert_called_once()
        source = self.observations.LocalSource(self.settings)
        self.assertEqual(source.quota_retry_at(self.go_route, start + 120), start + 3600)

    def test_go_missing_or_future_confirmation_cannot_reopen_a_withheld_route(self):
        start = self.now
        at = start + 60
        with mock.patch("time.time", return_value=start):
            self.opencode("go", usage={"monthly": go_meter(start + 3600, 100, "rate-limited")})
        source = self.observations.LocalSource(self.settings)
        route = dict(self.go_route, path="opencode-go-subscription")
        paused = []
        self.observations.eligible([route], source, at, paused=paused)
        self.assertEqual(len(paused), 1)
        for meters in ({}, {"monthly": dict(exhausted=False, observed_at=at + 1, reset_at=start + 3600)}):
            with self.subTest(meters=meters):
                self.openc._transition(self.settings, "go", lambda part: dict(
                    go_quota=dict(part["go_quota"], meters=meters)))
                fact = source.billing(route, at)
                self.assertEqual(source.rechecked_quota(paused[0], at, fact), "quota_exhausted")

    def test_go_entitlement_refusal_is_not_subscription_billing_proof(self):
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go")
        with mock.patch("time.time", return_value=self.now + 60):
            with mock.patch.object(self.openc, "_go_request", create=True,
                                   side_effect=self.openc.ReadError("opencode_go_unsupported")):
                result = self.openc.refresh(self.settings, families=("go",), force=True, command=self.command,
                                            environ=self.environ)
        self.assertEqual(result["families"]["go"], "opencode_go_unsupported")
        self.assertIsNone(self.openc.billing_fact(self.settings, self.go_route, self.now))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.go_route, self.now))

    def test_go_refusal_cannot_be_bypassed_by_a_throttled_or_empty_refresh(self):
        start = self.now
        for owner in ("refresh", "recheck"):
            with self.subTest(owner=owner):
                with mock.patch("time.time", return_value=start):
                    self.opencode("go", force=True)
                with mock.patch("time.time", return_value=start + 60), \
                        mock.patch.object(self.openc, "_go_request",
                                          side_effect=self.openc.ReadError("opencode_go_unsupported")):
                    if owner == "refresh":
                        self.openc.refresh(self.settings, families=("go",), force=True,
                                            command=self.command, environ=self.environ)
                    else:
                        self.go_recheck(start + 60)
                self.assertIsNone(self.openc.billing_fact(self.settings, self.go_route, start + 60))
                for elapsed in (61, 360):
                    with mock.patch("time.time", return_value=start + elapsed):
                        self.opencode("go", force=True, usage={})
                    self.assertIsNone(self.openc.billing_fact(self.settings, self.go_route, start + elapsed))
                with mock.patch("time.time", return_value=start + 660):
                    self.opencode("go", force=True, usage=dict(weekly=dict(status="rate-limited", percent=100)))
                self.assertIsNone(self.openc.billing_fact(self.settings, self.go_route, start + 660))
                with mock.patch("time.time", return_value=start + 960):
                    self.opencode("go", force=True, weekly=20)
                self.assertIsNotNone(self.openc.billing_fact(self.settings, self.go_route, start + 960))
                start += 1020

    def test_go_full_refusal_table_admits_a_fresh_binding_without_forgetting_denials(self):
        names = [f"DENIED-SYNTHETIC-{i}" for i in range(8)]
        for i, secret in enumerate(names):
            credential = dict(id="invented-key", value=dict(key=secret))
            key = self.openc._go_key((credential, "invented-account", "invented-org"))
            with mock.patch("time.time", return_value=self.now + i * 301):
                with self.go.guard(self.settings, key, time.monotonic() + 10, cancelled=lambda: False) as reserve:
                    with reserve() as (_, refuse):
                        refuse()

        at = self.now + 8 * 301
        with mock.patch("time.time", return_value=at):
            self.assertEqual(self.opencode("go", key="NINTH-SYNTHETIC")["state"], "stored")
            self.assertEqual(self.go_requests, ["NINTH-SYNTHETIC"])
            proof = self.openc.billing_fact(self.settings, self.go_route, at)
            self.assertIsNotNone(proof)
            self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, at), "quota_exhausted")
        at += 60
        with mock.patch.object(self.openc, "_go_request", return_value=dict(
                usage={"weekly": go_meter(self.now + 3600, 5)})):
            self.go_recheck(at)
        self.assertEqual(self.openc.billing_fact(self.settings, self.go_route, at), proof)
        self.assertIsNone(self.openc.quota_problem(self.settings, self.go_route, at))

        with mock.patch("time.time", return_value=at):
            attempts = self.settings.parent / self.go.ATTEMPTS
            with self.storage._locked(attempts, lock=self.go.LOCK):
                self.opencode("go", key=names[0], force=True)
                self.assertEqual(self.go_requests, [])
                self.assertIsNone(self.openc.billing_fact(self.settings, self.go_route, at))
            self.opencode("go", key=names[0], force=True, usage={})
            self.assertEqual(self.go_requests, [names[0]])
            self.assertIsNone(self.openc.billing_fact(self.settings, self.go_route, at))

    def test_go_rotation_during_final_provider_proof_cannot_publish_old_meters(self):
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go")
        before = self.openc._account(self.settings, "go", start)
        api = self.openc._api
        reading = False

        def healthy(*args, **kwargs):
            nonlocal reading
            reading = True
            return dict(usage={"weekly": go_meter(start + 3600, 5)})

        def rotate(command, path, *args, **kwargs):
            answer = api(command, path, *args, **kwargs)
            if reading and path == self.openc.PROVIDER:
                fixture = json.loads(self.fixture.read_text())
                fixture["answers"][self.openc.CREDENTIAL]["data"][0]["value"]["key"] = "NEXT-KEY-SENTINEL"
                self.write(fixture)
            return answer

        with mock.patch.object(self.openc, "_api", side_effect=rotate), \
                mock.patch.object(self.openc, "_go_request", side_effect=healthy):
            self.go_recheck(start + 60)
        self.assertEqual(self.openc._account(self.settings, "go", start + 60), before)

    def test_go_normal_proof_keeps_old_meters_when_the_key_changes_during_usage(self):
        start = self.now
        with mock.patch("time.time", return_value=start):
            self.opencode("go")
        store = self.openc._store(self.settings)
        original = self.storage._read(store)["go"]["go_quota"]

        def healthy(*args):
            fixture = json.loads(self.fixture.read_text())
            fixture["answers"][self.openc.CREDENTIAL]["data"][0]["value"]["key"] = "NEXT-KEY-SENTINEL"
            self.write(fixture)
            return dict(usage={"weekly": go_meter(start + 3600, 5)})

        at = start + 60
        with mock.patch("time.time", return_value=at), \
                mock.patch.object(self.openc, "_go_request", side_effect=healthy):
            self.openc.refresh(self.settings, families=("go",), force=True,
                                command=self.command, environ=self.environ)
        self.assertIsNone(self.openc.billing_fact(self.settings, self.go_route, at))
        self.assertEqual(self.storage._read(store)["go"]["go_quota"], original)

    def test_go_rejects_an_ambiguous_workspace_header(self):
        found = (dict(id="key", value=dict(key="synthetic")), "account", "org")
        provider = dict(id="opencode-go", settings=dict(baseURL="https://opencode.ai/inference/go/v1"),
                        headers={"x-opencode-org-id": "org", "X-OpenCode-Org-ID": "other"})
        with self.assertRaises(self.openc.ReadError):
            self.openc._go(found, dict(data=[provider]))

    def test_go_rejects_duplicate_meter_names_in_both_orders(self):
        rows = [json.dumps(go_meter(self.now + 3600, 100, "rate-limited")),
                json.dumps(go_meter(self.now + 3600, 5))]
        for first, last in (rows, rows[::-1]):
            raw = ('{"usage":{"monthly":%s,"monthly":%s}}' % (first, last)).encode()
            with self.subTest(first=first), mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""}), \
                    mock.patch.object(self.go.subprocess, "Popen") as start:
                worker = start.return_value.__enter__.return_value
                worker.communicate.return_value = raw, None
                worker.returncode = 0
                self.assertIsNone(self.openc._go_request("SYNTHETIC-KEY", time.monotonic() + 10))

    def test_go_legacy_console_meters_do_not_prove_key_bound_exhaustion(self):
        key, generation = "a" * 32, "b" * 32
        old_meter = dict(limited=True, percent=100, reset_at=self.now + 600)
        binding = dict(key=key, generation=generation)
        self.openc._transition(self.settings, "go", lambda part: dict(
            identity=binding, account=dict(binding, observed_at=self.now,
                                           usage=dict(rolling=old_meter, weekly=old_meter, monthly=old_meter))))
        self.assertIsNotNone(self.openc.billing_fact(self.settings, self.go_route, self.now))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.go_route, self.now))

    def test_wrong_go_workspace_does_not_prove_a_connection(self):
        found = (dict(id="key", value=dict(key="secret")), "account", "org")
        with self.assertRaisesRegex(self.openc.ReadError, "opencode_go_workspace_mismatch"):
            self.openc._go(found, dict(data=[dict(id="opencode-go", headers={"x-opencode-org-id": "other"})]))

    def claude_sample(self, at, percent, *, five=None, scoped=None):
        """One Claude usage reply received at `at`: `7d` at `percent`, `5h` at 20 unless `five` replaces it."""
        rate = self.data["usage"]["rate_limits"]
        rate["five_hour"] = five if five is not None else dict(utilization=20, resets_at=iso(self.now + 3600))
        rate["seven_day"] = dict(utilization=percent, resets_at=iso(at + 86400))
        rate["limits"] = []
        rate["model_scoped"] = [] if scoped is None else [
            dict(display_name="Invented", utilization=scoped, resets_at=iso(at + 86400))]
        self.write(self.data)
        with mock.patch("time.time", return_value=at):
            return self.refresh(need=(), force=True)

    def claude_hints(self, at, *, model="invented", native=None):
        current = self.native.account(self.settings, at)
        native = self.openc._native(current) if native is None else native
        return self.native.ranking_meters(self.settings, dict(self.route, model=model), at, native=native)

    def go_hints(self, at, *, route=None):
        route = self.go_route if route is None else route
        subscription_billing = importlib.import_module("runtime.accounts.subscription_billing")
        marker = subscription_billing.marker(self.openc.billing_fact(self.settings, route, at), route, at)
        return self.observations.LocalSource(self.settings).ranking_meters(dict(route, account_marker=marker), at)

    def ranking_store(self, path):
        return json.loads(path.read_text())

    def test_claude_hints_keep_bound_windows_with_discrete_durations(self):
        self.assertEqual(self.claude_sample(self.now, 30)["state"], "stored")
        hints = self.claude_hints(self.now)
        self.assertEqual((hints["7d"]["used_percent"], hints["5h"]["used_percent"]), (30, 20))
        self.assertEqual(hints["7d"]["earliest"], self.now - 60)
        self.assertEqual((hints["5h"]["duration"], hints["7d"]["duration"]), (18_000, 604_800))
        self.assertTrue(all(hints[key]["discrete"] is True for key in ("5h", "7d")))

    def test_malformed_five_hour_keeps_the_valid_sibling_of_a_newer_reply(self):
        self.claude_sample(self.now, 30)
        result = self.claude_sample(self.now + 120, 40, five=dict(utilization="bad", resets_at=iso(self.now + 3600)))
        self.assertEqual(result["reason"], "claude_usage_invalid")
        hints = self.claude_hints(self.now + 120)
        self.assertEqual(hints["7d"]["used_percent"], 40)
        self.assertNotIn("5h", hints)

    def test_overlapping_low_headroom_reply_drops_hints_until_a_later_reply(self):
        t1 = self.now
        self.claude_sample(t1, 100)
        native = self.openc._native(self.native.account(self.settings, t1))
        self.assertEqual(self.claude_hints(t1)["7d"]["used_percent"], 100)
        self.claude_sample(t1 + 30, 90)  # its earliest, t1 - 30, does not start after the batch's latest
        self.assertEqual(self.claude_hints(t1 + 30), {})
        self.assertEqual(self.native.exhaustion_left(self.settings, self.route, t1 + 30, native=native),
                         86400 - 30)  # the existing pause is not a ranking decision
        self.claude_sample(t1 - 400, 10)  # a delayed, provably older reply restores nothing
        self.assertEqual(self.claude_hints(t1 + 30), {})
        self.claude_sample(t1 + 200, 94)
        self.assertEqual(self.claude_hints(t1 + 200)["7d"]["used_percent"], 94)

    def test_scoped_hint_follows_only_the_route_its_bound_catalog_covers(self):
        self.claude_sample(self.now, 30, scoped=40)
        self.assertIn("family:invented", self.claude_hints(self.now))
        self.assertNotIn("family:invented", self.claude_hints(self.now, model="another-family"))
        native_catalog = importlib.import_module("runtime.plans.claude.catalog")
        with mock.patch.object(native_catalog, "stored", return_value=None):
            self.assertNotIn("family:invented", self.claude_hints(self.now))
        other = self.claude_hints(self.now, native="0" * 32)
        self.assertEqual(other, {})

    def test_cached_claude_hints_hold_only_meter_fields(self):
        self.claude_sample(self.now, 30, scoped=40)
        stored = self.ranking_store(self.native._store(self.settings))["quota"]["ranking"]
        self.assertEqual(set(stored), {"earliest", "latest", "meters"})
        for meter in stored["meters"].values():
            self.assertEqual(set(meter), {"used_percent", "earliest", "latest", "reset_at", "duration", "discrete"})
        self.assertNotIn("invented@example.invalid", json.dumps(stored))

    def test_corrupt_stored_claude_hints_are_dropped_alone(self):
        self.claude_sample(self.now, 30)
        current = self.native.account(self.settings, self.now)
        fields = dict(earliest=self.now - 60, latest=self.now, reset_at=self.now + 86400, duration=604800,
                      discrete=True)
        batch = dict(earliest=self.now - 60, latest=self.now, meters={
            "7d": dict(fields, used_percent=30),
            "5h": dict(fields, used_percent="bad", duration=18_000),
            "bogus": dict(fields, used_percent=30),
        })
        self.native._save(self.settings, quota=dict(key=current["key"], generation=current["generation"],
                                                    record=None, ranking=batch))
        self.assertEqual(sorted(self.claude_hints(self.now)), ["7d"])

    def test_claude_probe_weak_reply_replaces_the_batch_but_keeps_its_skip(self):
        self.baseline()
        before = self.quota_state()
        rate = self.data["usage"]["rate_limits"]
        self.data["usage"].update(rate_limits=dict(rate, five_hour=None, seven_day=None,
                                                   limits=[dict(kind="unknown_kind", scope=None)]))
        self.write(self.data)
        self.assertIn("7d", before["ranking"]["meters"])
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="skipped"))
        after = self.quota_state()
        self.assertEqual(after["record"], before["record"])
        self.assertEqual(after["ranking"]["meters"], {})

    def test_claude_probe_publishes_its_reply_as_the_ranking_batch(self):
        self.baseline()
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        hints = self.claude_hints(self.now)
        self.assertEqual(hints["7d"]["used_percent"], 100)
        self.assertNotIn("5h", hints)

    def test_unavailable_claude_transport_renews_no_hint(self):
        self.claude_sample(self.now, 30)
        before = self.quota_state()["ranking"]
        self.write(dict(mode="hang"))
        self.assertEqual(self.refresh(timeout=0.1, force=True, need=())["reason"], "claude_timeout")
        self.assertEqual(self.quota_state()["ranking"], before)

    def test_go_hints_map_windows_and_count_rate_limited_as_full(self):
        reset = self.now + 86400 * 3
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.opencode("go", usage={
                "rolling": go_meter(self.now + 3600, 20),
                "weekly": go_meter(reset, 80, "rate-limited"),
                "monthly": go_meter(self.now + 86400 * 10, 50),
            })["state"], "stored")
        hints = self.go_hints(self.now)
        self.assertEqual((hints["5h"]["used_percent"], hints["7d"]["used_percent"], hints["monthly"]["used_percent"]),
                         (20, 100, 50))
        self.assertEqual((hints["5h"]["duration"], hints["5h"]["discrete"]), (18_000, True))
        self.assertEqual(hints["7d"]["duration"], 604_800)
        self.assertIsNone(hints["monthly"]["duration"])
        self.assertEqual((hints["7d"]["earliest"], hints["7d"]["latest"]), (self.now, self.now))
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now), "quota_exhausted")

    def test_go_hints_stop_after_a_key_change_and_keep_no_raw_response(self):
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go")
        old = self.go_hints(self.now)
        self.assertIn("5h", old)
        subscription_billing = importlib.import_module("runtime.accounts.subscription_billing")
        marker = subscription_billing.marker(self.openc.billing_fact(self.settings, self.go_route, self.now),
                                             self.go_route, self.now)
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go", usage={}, key="NEXT-KEY-SENTINEL", force=True)
        source = self.observations.LocalSource(self.settings)
        self.assertEqual(source.ranking_meters(dict(self.go_route, account_marker=marker), self.now), {})
        stored = self.ranking_store(self.openc._store(self.settings))["go"]["go_quota"]["ranking"]
        self.assertNotIn("NEXT-KEY-SENTINEL", json.dumps(stored))
        self.assertNotIn("CREDENTIAL-SENTINEL", json.dumps(stored))

    def test_same_second_go_sample_drops_hints_and_a_later_one_restores_them(self):
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go", usage={"rolling": go_meter(self.now + 3600, 20)})
            self.publish_go_sample({"rolling": go_meter(self.now + 3600, 60)}, self.now)
        self.assertEqual(self.go_hints(self.now), {})
        later = self.now + 60
        with mock.patch("time.time", return_value=later):
            self.opencode("go", force=True, usage={"rolling": go_meter(self.now + 3600, 94)})
        self.assertEqual(self.go_hints(later)["5h"]["used_percent"], 94)
        with mock.patch("time.time", return_value=self.now):
            self.publish_go_sample({"rolling": go_meter(self.now + 3600, 10)}, self.now)
        self.assertEqual(self.go_hints(later)["5h"]["used_percent"], 94)

    def test_same_second_healthy_go_sample_keeps_the_pause_and_drops_the_hint(self):
        reset = self.now + 800
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go", usage={"weekly": go_meter(reset, 80, "rate-limited")})
            self.assertEqual(self.go_hints(self.now)["7d"]["used_percent"], 100)
            self.publish_go_sample({"weekly": go_meter(reset, 20)}, self.now)
        self.assertEqual(self.go_hints(self.now), {})
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now), "quota_exhausted")

    def test_unavailable_go_transport_renews_no_hint(self):
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go")
        before = self.go_hints(self.now)
        with mock.patch("time.time", return_value=self.now + 60), \
                mock.patch.object(self.openc, "_go_request", create=True, return_value=None):
            self.openc.refresh(self.settings, families=("go",), force=True, command=self.command, environ=self.environ)
        self.assertEqual(self.go_hints(self.now + 60), before)

    def test_ranking_reads_start_no_exchange_or_provider_request(self):
        self.claude_sample(self.now, 30)
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go")
        with mock.patch.object(self.native, "exchange", side_effect=AssertionError("no native read")), \
                mock.patch.object(self.openc, "_go_request", create=True, side_effect=AssertionError("no request")):
            self.assertIn("7d", self.claude_hints(self.now))
            self.assertIn("5h", self.go_hints(self.now))

    def marker_of(self, route, at):
        subscription_billing = importlib.import_module("runtime.accounts.subscription_billing")
        return subscription_billing.marker(self.openc.billing_fact(self.settings, route, at), route, at)

    def hints_for(self, route, at, marker):
        return self.observations.LocalSource(self.settings).ranking_meters(dict(route, account_marker=marker), at)

    def switch_on_account_read(self, switch, *, number, before, store=None):
        """Run `switch` once, around the `number`th read of `store` (the OpenCode account store unless named): before
        that read when `before`, otherwise right after it. Later reads, and the switch's own reads, then see the other
        login."""
        real, seen = self.observations._read, []
        store = self.openc.STORE_FILE if store is None else store

        def read(path):
            if path.name != store:
                return real(path)
            seen.append(path)
            if len(seen) == number and before:
                switch()
            value = real(path)
            if len(seen) == number and not before:
                switch()
            return value
        return mock.patch.object(self.observations, "_read", side_effect=read)

    def test_go_switch_between_the_marker_and_the_hint_read_keeps_the_marker_account_hints(self):
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go", usage={"rolling": go_meter(self.now + 3600, 20)})
        marker = self.marker_of(self.go_route, self.now)
        own = self.hints_for(self.go_route, self.now, marker)
        self.assertEqual(own["5h"]["used_percent"], 20)

        def switch():
            with mock.patch("time.time", return_value=self.now):
                self.opencode("go", usage={"rolling": go_meter(self.now + 3600, 90)}, key="NEXT-KEY-SENTINEL",
                              force=True)
        with self.switch_on_account_read(switch, number=1, before=False):
            hints = self.hints_for(self.go_route, self.now, marker)
        self.assertEqual(hints, own)  # the marker's own snapshot, never the other login's 90%
        self.assertNotEqual(self.marker_of(self.go_route, self.now), marker)  # the switch really happened
        self.assertEqual(self.go_hints(self.now)["5h"]["used_percent"], 90)

    def test_claude_switch_between_the_marker_and_the_hint_read_pairs_no_hints(self):
        self.claude_sample(self.now, 30)
        with mock.patch("time.time", return_value=self.now):
            self.opencode()
        marker = self.marker_of(self.route, self.now)
        own = self.hints_for(self.route, self.now, marker)
        self.assertEqual(own["7d"]["used_percent"], 30)
        # The marker's record is read from the OpenCode store first. The native store, the remaining read and the one
        # that could pair this marker with another login's meters, is read after the switch.
        with self.switch_on_account_read(self.become_second_login, number=1, before=True,
                                         store=self.native.STORE_FILE):
            hints = self.hints_for(self.route, self.now, marker)
        self.assertEqual(hints, {})  # the old marker gets nothing: never the other login's 100% weekly meter
        self.assertNotEqual(self.marker_of(self.route, self.now), marker)  # the switch really happened
        self.assertEqual(self.claude_hints(self.now)["7d"]["used_percent"], 100)

    def test_claude_publishes_the_pause_when_ranking_processing_fails(self):
        usage_balance = importlib.import_module("runtime.selection.usage_balance")
        with mock.patch.object(usage_balance, "batch_after", side_effect=RecursionError), \
                mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.claude_sample(self.now, 100)["state"], "stored")
            self.opencode()
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now), "quota_exhausted")

    def test_go_publishes_the_pause_when_ranking_processing_fails(self):
        usage_balance = importlib.import_module("runtime.selection.usage_balance")
        with mock.patch.object(usage_balance, "batch_after", side_effect=RecursionError), \
                mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.opencode("go", usage={"weekly": go_meter(self.now + 86400, 100,
                                                                             "rate-limited")})["state"], "stored")
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now), "quota_exhausted")

    def test_older_claude_reply_keeps_a_deep_corrupt_batch_and_publishes_the_pause(self):
        self.claude_sample(self.now - 200, 30)
        current = self.native.account(self.settings, self.now - 200)
        record = self.quota_state()["record"]
        corrupt = dict(earliest=self.now + 1000, latest=self.now + 1100, meters={"7d": dict(
            used_percent=deep(700), earliest=self.now + 1000, latest=self.now + 1100, reset_at=self.now + 2 * 86400,
            duration=604800, discrete=True)})
        self.native._save(self.settings, quota=dict(key=current["key"], generation=current["generation"],
                                                    record=record, ranking=corrupt))
        self.assertEqual(self.claude_sample(self.now, 100)["state"], "stored")
        native = self.openc._native(self.native.account(self.settings, self.now))
        self.assertEqual(self.native.exhaustion_left(self.settings, self.route, self.now, native=native), 86400)

    def test_older_go_reply_keeps_a_deep_corrupt_batch_and_publishes_the_pause(self):
        with mock.patch("time.time", return_value=self.now):
            self.opencode("go", usage={"rolling": go_meter(self.now + 3600, 20)})
        account = self.openc._account(self.settings, "go", self.now)
        corrupt = dict(earliest=self.now + 1000, latest=self.now + 1100, meters={"5h": dict(
            used_percent=deep(700), earliest=self.now + 1000, latest=self.now + 1100, reset_at=self.now + 19000,
            duration=18000, discrete=True)})
        self.openc._transition(self.settings, "go", lambda part: dict(go_quota=dict(
            key=account["key"], generation=account["generation"], meters={}, ranking=corrupt)))
        with mock.patch("time.time", return_value=self.now + 60):
            self.assertEqual(self.opencode("go", usage={"weekly": go_meter(self.now + 86400, 100, "rate-limited")},
                                           force=True)["state"], "stored")
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now + 60), "quota_exhausted")

    def test_an_unstorable_claude_hint_blocks_neither_a_publication_nor_the_confirmed_pause(self):
        store = self.native._store(self.settings)
        spoil = lambda value, token: value["quota"]["ranking"]["meters"]["7d"].update(used_percent=token)  # noqa: E731
        self.assertEqual(self.claude_sample(self.now - 200, 100)["state"], "stored")
        self.assertEqual(self.quota_state()["ranking"]["meters"]["7d"]["used_percent"], 100)
        unstorable(store, spoil)
        self.assertEqual(self.claude_sample(self.now, 100)["state"], "stored")  # a newer reply still publishes
        native = self.openc._native(self.native.account(self.settings, self.now))
        self.assertEqual(self.native.exhaustion_left(self.settings, self.route, self.now, native=native), 86400)
        self.assertEqual(strict(store)["quota"]["ranking"]["meters"]["7d"]["used_percent"], 100)  # its own batch
        record = self.quota_state()["record"]
        unstorable(store, spoil)
        self.write(dict(mode="hang"))  # a read that observes nothing: only the state's own bookkeeping is written
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.refresh(timeout=0.1, force=True, need=())["reason"], "claude_timeout")
        quota = strict(store)["quota"]
        self.assertEqual(quota["record"], record)  # the confirmed pause, exactly as it was
        self.assertIsNone(quota["ranking"])  # the batch that could not be stored is unknown, not repaired
        self.assertEqual(self.claude_hints(self.now), {})
        self.assertEqual(self.native.exhaustion_left(self.settings, self.route, self.now, native=native), 86400)

    def test_a_cached_go_month_beyond_the_provider_horizon_is_unknown_and_earns_no_boost(self):
        usage_balance = importlib.import_module("runtime.selection.usage_balance")
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.opencode("go", usage={
                "weekly": go_meter(self.now + 86400, 40),  # 60% left with a day of seven to go: 4.2
                "monthly": go_meter(self.now + 10 * 86400, 50)})["state"], "stored")
        hints = self.go_hints(self.now)
        self.assertEqual(sorted(hints), ["7d", "monthly"])
        self.assertIsNone(hints["monthly"]["duration"])  # the month keeps its unknown length
        self.assertAlmostEqual(usage_balance.expiry_score("go", hints, now=self.now), 4.2)
        horizon = self.now + 31 * 86400 + self.storage.CLOCK_MARGIN  # the native parser's own bound for a month

        def month(reset_at):
            def step(part):
                ranking = json.loads(json.dumps(part["go_quota"]["ranking"]))
                ranking["meters"]["monthly"]["reset_at"] = reset_at
                return dict(go_quota=dict(part["go_quota"], ranking=ranking))
            self.openc._transition(self.settings, "go", step)
            return self.go_hints(self.now)
        for label, reset_at in (("a year", self.now + 365 * 86400), ("one second past", horizon + 1)):
            with self.subTest(label=label):
                hints = month(reset_at)
                self.assertEqual(sorted(hints), ["7d"])  # the implausible month is unknown by itself
                self.assertEqual(usage_balance.expiry_score("go", hints, now=self.now), 1.0)  # so nothing is boosted
        hints = month(horizon)
        self.assertEqual(sorted(hints), ["7d", "monthly"])
        self.assertAlmostEqual(usage_balance.expiry_score("go", hints, now=self.now), 4.2)

    def test_stale_claude_batch_with_a_fresh_dated_meter_ranks_nothing(self):
        self.claude_sample(self.now, 30)
        current = self.native.account(self.settings, self.now)
        meter = dict(used_percent=30, earliest=self.now - 60, latest=self.now, reset_at=self.now + 86400,
                     duration=604800, discrete=True)
        stale = dict(earliest=self.now - 1000, latest=self.now - 900, meters={"7d": meter})
        self.native._save(self.settings, quota=dict(key=current["key"], generation=current["generation"],
                                                    record=self.quota_state()["record"], ranking=stale))
        self.assertEqual(self.claude_hints(self.now), {})

    def test_invalid_idle_and_unmodeled_limits_are_not_accepted(self):
        for meter in (dict(utilization=True, resets_at=None), dict(utilization=1, resets_at=None),
                      dict(utilization=0), dict(resets_at=None)):
            with self.subTest(meter=meter):
                use = payload(self.now)["usage"]
                use["rate_limits"]["five_hour"] = meter
                with self.assertRaises(self.native.ReadError):
                    self.native.parse_usage(use, self.now, self.now)
        use = payload(self.now, idle=True)["usage"]
        use["rate_limits"]["limits"] = [dict(kind="monthly", percent=3, resets_at=None)]
        with self.assertRaisesRegex(self.native.ReadError, "claude_limits_unsupported"):
            self.native.parse_usage(use, self.now, self.now)

    def test_inference_telemetry_is_refused_without_repeating_the_read(self):
        self.data["usage"]["session"]["total_cost_usd"] = 0.01
        self.write(self.data)
        self.assertEqual(self.refresh()["reason"], "claude_inference_observed")
        self.assertEqual(self.refresh()["state"], "backoff")
        self.assertEqual(len(self.trace.read_text().splitlines()), 2)
        self.assertIsNone(self.native.account(self.settings, int(time.time())))

    def test_transport_timeout_is_bounded_and_cannot_confirm_an_account(self):
        self.write(dict(mode="hang"))
        started = time.monotonic()
        self.assertEqual(self.refresh(timeout=0.1)["reason"], "claude_timeout")
        self.assertLess(time.monotonic() - started, 3)
        self.assertIsNone(self.native.account(self.settings, int(time.time())))

    def test_interrupted_generation_fence_cannot_restore_old_continuity(self):
        c = self.continuity
        state = dict(identity=dict(key="a" * 32, generation="b" * 32),
                     account=dict(key="a" * 32, generation="b" * 32))
        held = {}
        state.update(c._fence(state, held))
        self.assertIsNone(c._proved(state))
        next_held = {}
        state.update(c._fence(state, next_held))
        state.update(c._observe("a" * 32, next_held)(state))
        self.assertNotEqual(next_held["observed"], "b" * 32)

    def add_models(self, *pairs):
        self.data["initialize"]["models"] += [dict(value=alias, resolvedModel=resolved, supportsEffort=False)
                                              for alias, resolved in pairs]

    def baseline(self, at=None):
        """A proved OpenCode Claude login with a healthy reading and its stored catalog; the fixture is native again.
        It is observed before the probes, since only a provably newer observation may replace its meters."""
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now - 120 if at is None else at):
            self.assertEqual(self.refresh(need=())["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        self.write(self.data)

    def probe(self, reset_at=None):
        return self.openc.probe_claude_limit(self.settings, reset_at=self.now + 3600 if reset_at is None else reset_at,
                                             command=self.command, environ=self.environ)

    def recheck(self, at, *, expected=None, current=lambda: True, cancelled=lambda: False, deadline=None):
        from runtime.plans.claude import probe as claude_probe
        account = self.native.account(self.settings, at)
        expected = expected or (account["key"], account["generation"])
        with mock.patch("time.time", return_value=at):
            return claude_probe.recheck(self.settings, expected=expected, current=current, cancelled=cancelled,
                                        deadline=time.monotonic() + 8 if deadline is None else deadline,
                                        command=self.command, environ=self.environ)

    def test_claude_recheck_obeys_cache_overlap_and_preserves_omitted_meters(self):
        self.add_models(("other", "other-current"))
        self.baseline()
        self.weekly_only()
        self.data["usage"]["rate_limits"]["model_scoped"] = [
            dict(display_name="Other", utilization=100, resets_at=iso(self.now + 3600))]
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        original = self.quota_state()["record"]["meters"]
        self.weekly_only(percent=10)
        rates = self.data["usage"]["rate_limits"]
        rates["model_scoped"] = []
        rates["limits"].append(dict(kind="unknown-scope", percent=2))
        self.write(self.data)
        self.assertEqual(self.recheck(self.now + 59), dict(state="skipped"))
        self.assertEqual(self.recheck(self.now + 60), dict(state="stored"))
        self.assertEqual(self.quota_state()["record"]["meters"], original)
        self.clear_cooldown()  # isolate the independent provider-cache boundary from attempt spacing
        self.assertEqual(self.recheck(self.now + 61), dict(state="stored"))
        meters = self.quota_state()["record"]["meters"]
        self.assertFalse(meters["7d"]["exhausted"])
        self.assertEqual(meters["family:other"], original["family:other"])
        self.assertIsNone(self.native.exhaustion_left(self.settings, self.route, self.now + 61))

    def test_claude_recheck_cancellation_after_parse_keeps_meters_and_backs_off(self):
        self.baseline()
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        before = self.quota_state()
        self.weekly_only(percent=5)
        cancelled = False
        original = self.native.claude_quota.evidence

        def parse_then_cancel(*args, **kwargs):
            nonlocal cancelled
            result = original(*args, **kwargs)
            cancelled = True
            return result

        at = self.now + 61
        with mock.patch.object(self.native.claude_quota, "evidence", side_effect=parse_then_cancel):
            self.assertEqual(self.recheck(at, cancelled=lambda: cancelled), dict(state="failed"))
        self.assertEqual(self.quota_state(), before)
        self.assertEqual(self.recheck(at + 299), dict(state="skipped"))
        self.assertEqual(self.recheck(at + 300), dict(state="stored"))

    def test_claude_recheck_cannot_publish_after_client_proof_is_lost(self):
        self.baseline()
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.weekly_only(percent=5)
        before = self.quota_state()
        current = iter((True, False))
        self.assertEqual(self.recheck(self.now + 61, current=lambda: next(current, False)), dict(state="skipped"))
        self.assertEqual(self.quota_state(), before)

    def test_claude_recheck_preserves_valid_billing_on_indeterminate_identity(self):
        self.baseline()
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        before = self.quota_state()
        self.data["initialize"]["account"].pop("email")
        self.write(self.data)
        at = self.now + 61
        self.assertEqual(self.recheck(at), dict(state="failed"))
        self.assertEqual(self.quota_state(), before)
        self.assertIsNotNone(self.openc.billing_fact(self.settings, self.route, at))
        self.assertEqual(self.recheck(at + 299), dict(state="skipped"))

    def test_claude_recheck_does_not_clear_a_meter_that_disappears_without_evidence(self):
        self.baseline()
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        source = self.observations.LocalSource(self.settings)
        self.route.update(path="opencode-claude-subscription")
        paused = []
        self.observations.eligible([self.route], source, self.now + 1, paused=paused)
        original = self.quota_state()
        for meters in ({}, {"7d": {"exhausted": "unknown"}}):
            with self.subTest(meters=meters):
                record = dict(original["record"], meters=meters)
                self.native._save(self.settings, quota=dict(original, record=record))
                fact = source.billing(self.route, self.now + 1)
                self.assertEqual(source.rechecked_quota(paused[0], self.now + 1, fact), "quota_exhausted")

    def test_claude_recheck_refuses_publication_at_deadline_after_flush(self):
        self.baseline()
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        before = self.quota_state()
        self.weekly_only(percent=5)
        clock, fsync = [10.0], os.fsync
        writes = []

        def finish(fd):
            fsync(fd)
            writes.append(fd)
            if len(writes) == 2:  # owned attempt, then the native quota record
                clock[0] = 18.0

        with mock.patch("time.monotonic", side_effect=lambda: clock[0]), mock.patch.object(os, "fsync", side_effect=finish):
            self.assertEqual(self.recheck(self.now + 61, deadline=18.0), dict(state="failed"))
        self.assertEqual(self.quota_state(), before)
        self.assertEqual(self.recheck(self.now + 360), dict(state="skipped"))

    def test_claude_recheck_does_not_reserve_or_run_when_the_store_is_busy(self):
        self.baseline()
        self.trace.unlink(missing_ok=True)
        with self.storage._locked(self.native._store(self.settings)):
            self.assertEqual(self.recheck(self.now), dict(state="skipped"))
        self.assertFalse(self.cooldown_path().exists())
        self.assertFalse(self.trace.exists())

    def test_claude_retry_time_is_the_first_confirmed_expiry_even_when_another_meter_blocks(self):
        self.baseline()
        self.weekly_only()
        self.data["usage"]["rate_limits"]["five_hour"] = dict(utilization=100, resets_at=iso(self.now + 120))
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        source = self.observations.LocalSource(self.settings)
        self.assertEqual(source.quota_retry_at(self.route, self.now), self.now + 120)
        self.assertEqual(source.quota(self.route, self.now + 120), "quota_exhausted")
        self.assertEqual(source.quota_retry_at(self.route, self.now + 120), self.now + 600)

    def claude_cli_roster(self):
        executable, child_pid = self.root / "claude", self.root / "claude.pid"
        executable.write_text("#!%s\nimport os\nfrom pathlib import Path\n"
                              "Path(%r).write_text(str(os.getpid()))\nos.execv(%r, %r)\n"
                              % (sys.executable, str(child_pid), sys.executable, self.command))
        executable.chmod(0o700)
        worker = subprocess.Popen([sys.executable, "-B", str(SCRIPT), "--state-dir", str(self.settings.parent),
                                   "--council-roster"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, env=dict(self.environ, PATH=str(self.root) + ":/usr/bin:/bin"))
        request = dict(v=1, models=[dict(provider="claude-agent", id="invented", model=None, family=None,
                                       variants=["high"], context=None, released=5)])
        worker.stdin.write(json.dumps(request).encode())
        worker.stdin.close()
        return worker, child_pid

    def test_claude_council_cli_recovers_the_same_seat_without_renewing_billing(self):
        self.baseline(self.now - 180)
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now - 61):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.assertEqual(self.openc.quota_problem(self.settings, self.route, self.now), "quota_exhausted")
        before = self.openc._account(self.settings, "claude", self.now)
        self.weekly_only(percent=5)
        worker, child = self.claude_cli_roster()
        with worker:
            worker.wait(15)
            answer = json.loads(worker.stdout.read())
        self.assertEqual(answer["seats"][0]["status"], "ok", answer)
        self.assertTrue(child.exists())
        self.assertIs(answer["admission"], False)
        self.assertEqual(self.openc._account(self.settings, "claude", self.now), before)

    def test_claude_council_cli_cancellation_stops_the_child_and_keeps_backoff(self):
        self.baseline(self.now - 180)
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now - 61):
            self.assertEqual(self.probe(), dict(state="stored"))
        before = self.quota_state()
        self.weekly_only(percent=5)
        ready, release = self.root / "ready.fifo", self.root / "release.fifo"
        os.mkfifo(ready)
        os.mkfifo(release)
        self.write(dict(self.data, reached=str(ready), release=str(release)))
        worker, pid = self.claude_cli_roster()
        with worker:
            try:
                if not reached_barrier(ready, lambda: worker.poll() is None):
                    output = worker.stdout.read() if worker.poll() is not None else b''
                    self.fail(f"Claude quota child did not reach its barrier: {output!r}, started={pid.exists()}")
                worker.terminate()
                worker.wait(10)
                self.assertEqual(json.loads(worker.stdout.read()), {"state": "failed"})
            finally:
                if worker.poll() is None:
                    worker.kill()
        with self.assertRaises(ProcessLookupError):
            os.kill(int(pid.read_text()), 0)
        self.assertEqual(self.quota_state(), before)
        expected = self.native.account(self.settings, self.now)["key"]
        attempt = json.loads(self.cooldown_path().read_text())["accounts"][expected]["failed_at"]
        self.assertEqual(self.recheck(attempt + 299), dict(state="skipped"))

    def probe_requests(self):
        return [json.loads(line)["request"]["subtype"] for line in self.trace.read_text().splitlines()]

    def quota_state(self):
        return self.native._state(self.settings).get("quota")

    def clear_cooldown(self):
        self.cooldown_path().unlink(missing_ok=True)

    def cooldown_path(self):
        return self.native._store(self.settings).parent / "claude-limit-probe.json"

    def write_cooldown(self, accounts):
        self.write_raw_cooldown(json.dumps(dict(version=1, accounts=accounts)))

    def write_raw_cooldown(self, raw):
        """Private, as the probe writes it: an unsafe mode would fail for the wrong reason."""
        self.cooldown_path().write_text(raw)
        self.cooldown_path().chmod(0o600)

    def acquire_as(self, email, at):
        """Ordinary acquisition under another login at `at`: the native read, then OpenCode's fact of it. Neither
        touches the probe's cooldown."""
        self.data["initialize"]["account"]["email"] = email
        self.write(self.data)
        with mock.patch("time.time", return_value=at):
            self.assertEqual(self.refresh(need=(), force=True)["state"], "stored")
            self.assertEqual(self.opencode()["state"], "stored")
        self.write(self.data)

    def test_cooldown_is_kept_per_native_account_across_an_a_b_a_sequence(self):
        self.baseline()
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.acquire_as("other@example.invalid", self.now + 1)
        with mock.patch("time.time", return_value=self.now + 2):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.acquire_as("invented@example.invalid", self.now + 3)
        before = self.trace.read_text()
        with mock.patch("time.time", return_value=self.now + 3):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertEqual(self.trace.read_text(), before)
        with mock.patch("time.time", return_value=self.now + 60):
            self.assertEqual(self.probe(), dict(state="stored"))

    def test_cooldown_holds_at_most_eight_live_accounts_and_never_evicts(self):
        self.baseline()
        current = self.native.account(self.settings, self.now)["key"]
        seven = {f"{number:032x}": self.now for number in range(1, 8)}
        self.write_cooldown(seven)
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.assertEqual(len(json.loads(self.cooldown_path().read_text())["accounts"]), 8)
        self.write_cooldown(dict(seven, **{f"{8:032x}": self.now}))
        before = self.cooldown_path().read_text()
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertFalse(self.trace.exists())
        self.assertEqual(self.cooldown_path().read_text(), before)
        self.write_cooldown({f"{number:032x}": self.now for number in range(1, 8)} | {current: self.now - 10})
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertFalse(self.trace.exists())
        self.write_cooldown({f"{number:032x}": self.now for number in range(1, 9)})
        with mock.patch("time.time", return_value=self.now + 60):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.assertEqual(json.loads(self.cooldown_path().read_text())["accounts"], {current: self.now + 60})

    def test_negative_elapsed_fails_closed_for_its_own_account_only(self):
        self.baseline()
        current = self.native.account(self.settings, self.now)["key"]
        self.write_cooldown({current: self.now + 5})
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="skipped"))
        with mock.patch("time.time", return_value=self.now + 64):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertFalse(self.trace.exists())
        with mock.patch("time.time", return_value=self.now + 65):
            self.assertEqual(self.probe(), dict(state="stored"))

    def test_malformed_cooldown_map_fails_without_a_native_read_or_repair(self):
        self.baseline()
        current = self.native.account(self.settings, self.now)["key"]
        live = f"{1:032x}"
        bad = [
            json.dumps(dict(version=2, accounts={})), json.dumps(dict(version=1)),
            json.dumps(dict(version=1, accounts=[])), json.dumps(dict(version=1, accounts={"bad": self.now})),
            json.dumps(dict(version=1, accounts={live: "x"})), json.dumps(dict(version=1, accounts={live: True})),
            json.dumps(dict(version=1, accounts={live: -1})), json.dumps(dict(version=1, accounts={live: 10**80})),
            json.dumps(dict(version=1, accounts={live: self.now}, key=current)),
            json.dumps(dict(version=1, accounts={f"{number:032x}": self.now for number in range(1, 10)})),
            json.dumps(dict(version=1, key=current, started_at=self.now)), "[]",
        ]
        self.trace.unlink(missing_ok=True)
        for raw in bad:
            with self.subTest(raw=raw[:60]):
                self.write_raw_cooldown(raw)
                with mock.patch("time.time", return_value=self.now):
                    self.assertEqual(self.probe(), dict(state="failed"))
                self.assertEqual(self.cooldown_path().read_text(), raw)
                self.assertFalse(self.trace.exists())

    def test_probe_publishes_confirmed_weekly_exhaustion_under_the_proved_login(self):
        self.baseline()
        self.weekly_only()
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.assertEqual(self.probe_requests(), ["initialize", "get_usage"])
        source = self.observations.LocalSource(self.settings)
        kept, excluded = self.observations.eligible([self.route], source, self.now)
        self.assertEqual((kept, excluded), ([], [dict(route=self.route["route"], reason="quota_exhausted")]))

    def test_probe_pauses_only_the_scope_it_confirms_and_the_hint_is_not_a_meter_bound(self):
        self.add_models(("other", "other-current"))
        self.baseline()
        self.data["usage"]["rate_limits"]["model_scoped"] = [
            dict(display_name="Other", utilization=100, resets_at=iso(self.now + 7200))]
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(reset_at=self.now + 3600), dict(state="stored"))
        self.assertEqual(self.native.exhaustion_left(self.settings, dict(self.route, model="other"), self.now), 7200)
        self.assertIsNone(self.native.exhaustion_left(self.settings, self.route, self.now))

    def test_one_observation_can_apply_two_exhausted_scopes(self):
        self.add_models(("other", "other-current"), ("third", "third-current"))
        self.baseline()
        self.data["usage"]["rate_limits"]["model_scoped"] = [
            dict(display_name="Other", utilization=100, resets_at=iso(self.now + 7200)),
            dict(display_name="Third", utilization=100, resets_at=iso(self.now + 3600))]
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.assertEqual(self.native.exhaustion_left(self.settings, dict(self.route, model="other"), self.now), 7200)
        self.assertEqual(self.native.exhaustion_left(self.settings, dict(self.route, model="third"), self.now), 3600)

    def test_probe_classifies_scopes_from_the_stored_catalog_only(self):
        self.add_models(("other", "other-current"))
        self.baseline()
        self.data["usage"]["rate_limits"]["model_scoped"] = [
            dict(display_name="Other", utilization=100, resets_at=iso(self.now + 7200))]
        self.data["initialize"]["models"] = [dict(value="renamed", resolvedModel="renamed-current",
                                                  supportsEffort=False)]
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.assertEqual(self.native.exhaustion_left(self.settings, dict(self.route, model="other"), self.now), 7200)
        native_catalog = importlib.import_module("runtime.plans.claude.catalog")
        stored = native_catalog.stored(self.settings, "claude-code")
        self.assertEqual([item["alias"] for item in stored["models"]], ["invented", "other"])

    def test_absent_catalog_still_permits_a_valid_weekly_account_wide_mark(self):
        self.baseline()
        self.weekly_only()
        native_catalog = importlib.import_module("runtime.plans.claude.catalog")
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(native_catalog, "stored", return_value=None):
            self.assertEqual(self.probe(), dict(state="stored"))
        self.assertEqual(self.native.exhaustion_left(self.settings, self.route, self.now), 600)

    def test_probe_cooldown_skips_before_sixty_seconds_on_a_backwards_clock_and_across_generations(self):
        self.baseline()
        self.weekly_only()
        current = self.native.account(self.settings, self.now)
        key, first, second = current["key"], current["generation"], "e" * 32

        def run(at, generation=first, owner=key):
            with mock.patch("time.time", return_value=at):
                return self.native.probe_limit(self.settings, expected=(owner, generation), reset_at=self.now + 3600,
                                               command=self.command, environ=self.environ)
        self.assertEqual(run(self.now), dict(state="stored"))
        self.assertEqual(run(self.now + 59), dict(state="skipped"))
        self.assertEqual(run(self.now + 60), dict(state="stored"))
        self.assertEqual(run(self.now + 10), dict(state="skipped"))
        self.native._save(self.settings, identity=dict(key=key, generation=second),
                          account=dict(current, generation=second, observed_at=self.now + 90))
        self.assertEqual(run(self.now + 90, second), dict(state="skipped"))
        self.assertEqual(run(self.now + 120, second), dict(state="stored"))
        self.write_cooldown({"d" * 32: self.now + 120})
        self.assertEqual(run(self.now + 121, second), dict(state="stored"))

    def test_probe_limit_starts_only_for_the_login_it_is_given(self):
        self.baseline()
        self.weekly_only()
        current = self.native.account(self.settings, self.now)
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", return_value=self.now):
            for expected in ((current["key"], "f" * 32), ("e" * 32, current["generation"])):
                self.assertEqual(self.native.probe_limit(self.settings, expected=expected, reset_at=self.now + 3600,
                                                         command=self.command, environ=self.environ),
                                 dict(state="skipped"))
            self.assertEqual(self.native.probe_limit(self.settings, expected=("bad", current["generation"]),
                                                     reset_at=self.now + 3600, command=self.command,
                                                     environ=self.environ), dict(state="failed"))
        self.assertFalse(self.trace.exists())

    def test_probe_accepts_the_allowed_reset_range_and_rejects_its_edges_outside(self):
        self.baseline()
        self.weekly_only()
        margin = self.storage.CLOCK_MARGIN
        with mock.patch("time.time", return_value=self.now):
            for offset, expected in [(0, "skipped"), (1, "stored"), (7 * 86400 + margin, "stored"),
                                     (7 * 86400 + margin + 1, "skipped")]:
                with self.subTest(offset=offset):
                    self.clear_cooldown()
                    self.trace.unlink(missing_ok=True)
                    self.assertEqual(self.probe(reset_at=self.now + offset), dict(state=expected))
                    self.assertEqual(self.trace.exists(), expected == "stored")

    def test_probe_hint_expiring_during_its_exchange_publishes_nothing(self):
        self.baseline()
        self.weekly_only()
        clock, before, real = [self.now], self.quota_state(), self.native.exchange

        def expire(*args, **kwargs):
            clock[0] = self.now + 3600
            return real(*args, **kwargs)
        with mock.patch("time.time", side_effect=lambda: clock[0]), \
                mock.patch.object(self.native, "exchange", side_effect=expire):
            self.assertEqual(self.probe(reset_at=self.now + 3600), dict(state="skipped"))
        self.assertEqual(self.quota_state(), before)

    def test_reset_expiring_at_locked_admission_never_starts_or_records_a_probe(self):
        self.baseline()
        self.trace.unlink(missing_ok=True)
        clock, lock = [self.now], self.storage._locked

        @contextmanager
        def locked(*args, **kwargs):
            with lock(*args, **kwargs) as path:
                if kwargs.get("lock") == ".claude-limit-probe.lock":
                    clock[0] += 1
                yield path
        with mock.patch("time.time", side_effect=lambda: clock[0]), mock.patch.object(self.storage, "_locked", locked):
            self.assertEqual(self.probe(reset_at=self.now + 1), dict(state="skipped"))
        self.assertFalse(self.trace.exists())
        self.assertFalse(self.cooldown_path().exists())

    def test_reset_expiring_during_locked_state_read_never_admits_a_probe(self):
        self.baseline()
        self.trace.unlink(missing_ok=True)
        current = self.native.account(self.settings, self.now)
        clock, read = [self.now], self.observations._read

        def expire(path):
            state = read(path)
            clock[0] = self.now + 1
            return state

        with mock.patch("time.time", side_effect=lambda: clock[0]), \
                mock.patch.object(self.observations, "_read", side_effect=expire):
            self.assertEqual(self.native.probe_limit(
                self.settings, expected=(current["key"], current["generation"]), reset_at=self.now + 1,
                command=self.command, environ=self.environ), dict(state="skipped"))
        self.assertFalse(self.trace.exists())
        self.assertFalse(self.cooldown_path().exists())

    def test_probe_without_a_current_binding_skips_before_any_native_read(self):
        self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertFalse(self.settings.parent.exists())
        self.settings.parent.mkdir(mode=0o700)
        self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertFalse(self.trace.exists())

    def test_probe_with_an_expired_or_pending_binding_skips(self):
        self.baseline()
        self.weekly_only()
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", return_value=self.now + self.observations.FRESH_SECONDS + 1):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.native._save(self.settings, account=dict(pending=True, generation="a" * 32))
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertFalse(self.trace.exists())

    def test_probe_skips_unconfirmed_or_missing_usable_evidence_without_publishing(self):
        self.baseline()
        before = self.quota_state()
        rate = self.data["usage"]["rate_limits"]
        for change in (dict(rate_limits_available=False),
                       dict(rate_limits=dict(rate, five_hour=None, seven_day=None,
                                             limits=[dict(kind="unknown_kind", scope=None)]))):
            with self.subTest(change=sorted(change)):
                self.clear_cooldown()
                self.data["usage"].update(change)
                self.write(self.data)
                with mock.patch("time.time", return_value=self.now):
                    self.assertEqual(self.probe(), dict(state="skipped"))
                # A recognized but unusable reply may replace the ranking batch; the exhaustion record never changes.
                self.assertEqual(self.quota_state()["record"], before["record"])
                self.data["usage"].update(rate_limits_available=True, rate_limits=rate)

    def test_probe_refuses_relative_symlinked_and_malformed_private_state(self):
        self.baseline()
        self.weekly_only()
        before = self.quota_state()
        self.trace.unlink(missing_ok=True)
        link = self.root / "link"
        link.symlink_to(self.settings.parent)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.openc.probe_claude_limit(Path("relative-state/router.json"), reset_at=self.now + 3600,
                                                           command=self.command, environ=self.environ),
                             dict(state="failed"))
            self.assertEqual(self.openc.probe_claude_limit(link / "router.json", reset_at=self.now + 3600,
                                                           command=self.command, environ=self.environ),
                             dict(state="failed"))
            original = self.native._store(self.settings).read_text()
            self.native._store(self.settings).write_text(json.dumps(dict(version=2)))
            self.assertEqual(self.probe(), dict(state="failed"))
        self.native._store(self.settings).write_text(original)
        self.assertEqual(self.quota_state(), before)
        self.assertFalse(self.trace.exists())

    def test_probe_refuses_unsafe_or_malformed_cooldown_state(self):
        self.baseline()
        self.weekly_only()
        self.trace.unlink(missing_ok=True)
        self.write_cooldown({"bad": 1})
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.write_cooldown({self.native.account(self.settings, self.now)["key"]: self.now - 3600})
        self.cooldown_path().chmod(0o644)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertFalse(self.trace.exists())

    def test_probe_unsupported_identity_and_nonzero_telemetry_fail_without_publishing(self):
        self.baseline()
        self.weekly_only()
        before, current = self.quota_state(), self.native.account(self.settings, self.now)
        self.data["initialize"]["account"]["apiProvider"] = "bedrock"
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertEqual(self.native.account(self.settings, self.now), current)
        self.assertEqual(self.quota_state(), before)
        self.clear_cooldown()
        self.data["initialize"]["account"]["apiProvider"] = "firstParty"
        self.data["usage"]["session"]["total_cost_usd"] = 0.01
        self.write(self.data)
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertEqual(self.quota_state(), before)

    def test_a_proved_different_login_ends_only_the_still_current_binding(self):
        self.baseline()
        self.data["initialize"]["account"]["email"] = "other@example.invalid"
        self.weekly_only()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertIsNone(self.native.account(self.settings, self.now))
        self.assertIsNone(self.openc._account(self.settings, "claude", self.now))

    def competing_refresh(self, phase, *, rotate=False):
        """Finish an admitted probe for B at one exact point in an ordinary reassessment of A."""
        self.weekly_only()
        self.baseline()
        old = self.native.account(self.settings, self.now)
        self.assertEqual(self.native.exhaustion_left(self.settings, self.route, self.now), 600)
        self.data["initialize"]["account"]["email"] = "other@example.invalid"
        self.write(self.data)
        received, release = threading.Event(), threading.Event()
        exchange, results = self.native.exchange, []

        def probe_response(*args):
            reply = exchange(*args)
            received.set()
            self.assertTrue(release.wait(10))
            return reply

        def finish_probe(*args):
            if phase == "received":
                reply = proceed(*args)
            release.set()
            worker.join(10)
            self.assertEqual(results, [dict(state="skipped")])
            return reply if phase == "received" else proceed(*args)

        with mock.patch("time.time", return_value=self.now), mock.patch.object(self.native, "exchange", probe_response):
            worker = threading.Thread(target=lambda: results.append(self.probe()))
            worker.start()
            try:
                self.assertTrue(received.wait(10))
                self.data = payload(self.now)
                with mock.patch.object(self.native, "exchange", exchange):
                    if rotate:
                        self.acquire_as("third@example.invalid", self.now)
                        self.acquire_as("invented@example.invalid", self.now)
                    expected = self.native.account(self.settings, self.now)
                    self.assertEqual(old["generation"] != expected["generation"], rotate)
                    self.write({"mode": "hang"} if phase == "transport" else self.data)
                    if phase == "received":
                        self.weekly_only()
                    hook = "parse_account" if phase == "observed" else "exchange"
                    proceed = getattr(self.native, hook)
                    with mock.patch.object(self.native, hook, finish_probe):
                        refreshed = self.refresh(need=(), force=True, timeout=.2 if phase == "transport" else 8)
            finally:
                release.set()
                worker.join(10)
        return refreshed, expected, self.native.account(self.settings, self.now)

    def test_probe_retires_suspended_generation_before_refresh_transport_failure(self):
        refreshed, _, current = self.competing_refresh("transport")
        self.assertEqual(refreshed["reason"], "claude_timeout")
        self.assertIsNone(current)
        self.assertIsNone(self.native.exhaustion_left(self.settings, self.route, self.now))

    def test_retired_fence_discards_reply_even_when_child_starts_after_retirement(self):
        refreshed, _, current = self.competing_refresh("fenced")
        self.assertEqual(refreshed["state"], "failed")
        self.assertIsNone(current)

    def test_received_reply_cannot_publish_quota_after_probe_retires_its_fence(self):
        refreshed, old, current = self.competing_refresh("received")
        self.assertEqual(refreshed["state"], "failed")
        self.assertIsNone(current)
        self.assertIsNone(self.native.exhaustion_left(self.settings, self.route, self.now))
        self.write(payload(self.now))
        recheck = self.now + self.native.FAILURE_BACKOFF - 120  # Only the baseline's backoff has elapsed.
        with mock.patch("time.time", return_value=recheck):
            self.assertEqual(self.refresh(need=())["state"], "stored")
        current = self.native.account(self.settings, recheck)
        self.assertEqual(current["key"], old["key"])
        self.assertNotEqual(current["generation"], old["generation"])
        self.assertFalse(self.quota_state()["record"]["meters"]["7d"]["exhausted"])

    def test_probe_retires_matching_pending_reobservation_before_publication(self):
        refreshed, _, current = self.competing_refresh("observed")
        self.assertEqual(refreshed["state"], "failed")
        self.assertIsNone(current)

    def test_unrelated_suspended_generation_survives_old_probe(self):
        refreshed, expected, current = self.competing_refresh("transport", rotate=True)
        self.assertEqual(refreshed["reason"], "claude_timeout")
        self.assertEqual(current["generation"], expected["generation"])

    def test_unrelated_reobserved_generation_survives_old_probe(self):
        refreshed, expected, current = self.competing_refresh("observed", rotate=True)
        self.assertEqual(refreshed["state"], "stored")
        self.assertEqual(current["generation"], expected["generation"])

    def test_a_login_rotated_during_the_probe_is_not_invalidated(self):
        self.baseline()
        self.data["initialize"]["account"]["email"] = "other@example.invalid"
        self.weekly_only()
        real = self.native.exchange

        def rotate(*args, **kwargs):
            result = real(*args, **kwargs)
            current = self.native.account(self.settings, self.now)
            self.native._save(self.settings, identity=dict(key="d" * 32, generation="c" * 32),
                              account=dict(current, key="d" * 32, generation="c" * 32))
            return result
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.native, "exchange", side_effect=rotate):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertEqual(self.native.account(self.settings, self.now)["key"], "d" * 32)

    def test_a_binding_rotated_during_the_exchange_skips_the_commit(self):
        self.baseline()
        self.weekly_only()
        before, real = self.quota_state(), self.native.exchange

        def rotate(*args, **kwargs):
            result = real(*args, **kwargs)
            current = self.native.account(self.settings, self.now)
            self.native._save(self.settings, identity=dict(key="d" * 32, generation="c" * 32),
                              account=dict(current, key="d" * 32, generation="c" * 32))
            return result
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.native, "exchange", side_effect=rotate):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertEqual(self.native.account(self.settings, self.now)["key"], "d" * 32)
        self.assertEqual(self.quota_state(), before)

    def test_probe_skips_when_the_native_login_changes_between_its_reads(self):
        self.baseline()
        self.weekly_only()
        self.trace.unlink(missing_ok=True)
        real = self.native.account

        def rotate_after_read(settings, now):
            found = real(settings, now)
            self.native._save(settings, identity=dict(key="d" * 32, generation="c" * 32),
                              account=dict(found, key="d" * 32, generation="c" * 32))
            return found
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.native, "account", side_effect=rotate_after_read):
            self.assertEqual(self.probe(), dict(state="skipped"))
        self.assertFalse(self.trace.exists())

    def test_a_running_probe_blocks_no_ordinary_read_and_a_second_consumer_starts_no_exchange(self):
        self.baseline()
        self.weekly_only()
        entered, release, calls, results = threading.Event(), threading.Event(), [], []
        real = self.native.exchange

        def gated(*args, **kwargs):
            calls.append(args)
            if len(calls) > 1:
                raise AssertionError("second native exchange")
            entered.set()
            release.wait(10)
            return real(*args, **kwargs)

        class Local(self.observations.LocalSource):
            def acquire_billing(self, routes, now):
                return None
        models = [dict(provider="claude-agent", id="invented", model=None, family=None, variants=["high"],
                       context=None, released=5)]
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.native, "exchange", side_effect=gated):
            worker = threading.Thread(target=lambda: results.append(self.probe()))
            worker.start()
            self.assertTrue(entered.wait(10))
            self.assertIsNotNone(self.openc.billing_fact(self.settings, self.route, self.now))
            answer = self.council.roster(dict(v=1, models=models), state_dir=self.settings.parent,
                                         source=Local(self.settings), now=self.now)
            self.assertEqual([seat["status"] for seat in answer["seats"]], ["ok"])
            self.assertTrue(worker.is_alive())
            self.assertEqual(self.probe(), dict(state="skipped"))
            release.set()
            worker.join(10)
        self.assertEqual(results, [dict(state="stored")])
        self.assertEqual(len(calls), 1)

    def test_a_slow_usage_exchange_blocks_no_second_probe_or_selection(self):
        selector_tests = importlib.import_module("tests.runtime.test_selector")
        selector = importlib.import_module("runtime.selection.selector")
        scores = importlib.import_module("runtime.selection.scores")
        faulthandler.dump_traceback_later(60, exit=True)  # watchdog: a missing barrier handshake must not hang the run
        self.addCleanup(faulthandler.cancel_dump_traceback_later)
        self.data["initialize"]["models"] = [dict(value="claude-opus-5-5", resolvedModel="claude-opus-5-5",
                                                  supportsEffort=False)]
        self.baseline()
        fetch = selector_tests.Fetch(selector_tests.BODY)
        self.assertEqual(scores.refresh(self.settings.parent, [], self.now, fetch=fetch), "stored")
        reached, release = self.settings.parent / "reached.fifo", self.settings.parent / "release.fifo"
        os.mkfifo(reached)
        os.mkfifo(release)
        self.write(dict(self.data, mode="barrier", reached=str(reached), release=str(release)))
        self.trace.unlink(missing_ok=True)
        lifecycle = importlib.import_module("runtime.processes")
        native_refresh = self.native.refresh
        request = dict(v=2, work_kind="review", task=dict(files="1-2", spec="exact", risk="reversible"),
                       models=[selector_tests.model("claude-agent", "claude-opus-5-5")])
        forbidden = []

        def forbid(name):
            def launch(*args, **kwargs):
                forbidden.append(name)
                raise AssertionError("unexpected " + name + " launch")
            return launch
        results, reached_seen = [], False
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.openc, "_call", side_effect=forbid("opencode")), \
                mock.patch.object(self.native, "refresh", side_effect=forbid("native refresh")):
            worker = threading.Thread(target=lambda: results.append(self.probe()))
            worker.start()
            try:
                with open(reached) as signal:  # get_usage is in flight: the child is spawned and blocked on `release`
                    reached_seen = signal.read() == "1"
                self.assertTrue(reached_seen)
                self.assertIsNotNone(self.openc.billing_fact(self.settings, self.route, self.now))
                with self.native._lock(self.settings, 0) as held:  # the ordinary native lock is free, zero wait
                    self.assertTrue(held)
                with lifecycle._pool_lock(self.settings, self.native.POOL, 0) as held:
                    self.assertTrue(held)
                self.assertEqual(native_refresh(self.settings, need=(), command=self.command, environ=self.environ),
                                 dict(state="fresh"))
                self.assertEqual(self.probe(), dict(state="skipped"))
                source = self.observations.LocalSource(self.settings)
                answer = selector.select(request, state_dir=self.settings.parent, source=source, fetch=fetch,
                                         now=self.now)
                self.assertEqual(answer["state"], "selected", answer)
                self.assertEqual(answer["route"]["provider"], "claude-agent")
                self.assertTrue(worker.is_alive())
            finally:
                if reached_seen:
                    with open(release, "w"):
                        pass
                worker.join(10)
        self.assertEqual(forbidden, [])
        self.assertEqual(results, [dict(state="stored")])
        self.assertEqual(self.probe_requests(), ["initialize", "get_usage"])

    def test_probe_timeout_publishes_nothing(self):
        self.baseline()
        self.weekly_only()
        before = self.quota_state()
        self.write(dict(mode="hang"))
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.openc.probe_claude_limit(self.settings, reset_at=self.now + 3600,
                                                           command=self.command, environ=self.environ, timeout=0.2),
                             dict(state="failed"))
        self.assertEqual(self.quota_state(), before)

    def assert_probe_lock_free(self):
        with self.storage._locked(self.native._store(self.settings), block=False,
                                  lock=".claude-limit-probe.lock") as path:
            self.assertIsNotNone(path)

    def test_probe_interruption_publishes_nothing_and_releases_its_lock(self):
        self.baseline()
        self.weekly_only()
        before = self.quota_state()
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.native, "exchange", side_effect=KeyboardInterrupt):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertEqual(self.quota_state(), before)
        self.assert_probe_lock_free()

    def test_real_signal_during_spawn_handoff_or_cleanup_reaps_the_native_child(self):
        self.baseline()
        self.weekly_only()
        before = self.quota_state()
        harness = """
import json, os, runpy, signal, subprocess, sys
from runtime.plans.claude import usage as claude_usage
script, state, stage, signum, *command = sys.argv[1:]
claude_usage.default_command = lambda environ: command
children, spawn = [], subprocess.Popen
def capture(*args, **kwargs):
    child = spawn(*args, **kwargs)
    children.append(child)
    if stage == 'spawn':
        os.kill(os.getpid(), int(signum))
    return child
subprocess.Popen = capture
sys.argv = [script, '--state-dir', state, '--claude-limit']
try:
    runpy.run_path(script, run_name='__main__')
except SystemExit:
    pass
child, = children
try:
    os.killpg(child.pid, 0)
    gone = False
except ProcessLookupError:
    gone = True
print(json.dumps([gone, child.returncode is not None]), file=sys.stderr)
"""
        request = json.dumps(dict(reset_at=self.now + 3600)).encode()
        for stage, sig in (("cleanup", signal.SIGTERM), ("cleanup", signal.SIGINT), ("spawn", signal.SIGTERM)):
            with self.subTest(stage=stage, sig=sig):
                self.clear_cooldown()
                self.write(dict(self.data, interrupt_on_eof=sig) if stage == "cleanup" else dict(mode="hang"))
                done = subprocess.run([sys.executable, "-B", "-c", harness, str(SCRIPT), str(self.settings.parent),
                                       stage, str(int(sig)), *self.command], input=request, capture_output=True,
                                      timeout=10, cwd=SCRIPT.parents[1], env=self.environ)
                self.assertEqual(done.stdout, b'{"state":"failed"}\n', done.stderr)
                self.assertEqual(json.loads(done.stderr), [True, True], "group still exists or leader was not reaped")
                self.assertEqual(self.quota_state(), before)
                self.assert_probe_lock_free()

    @unittest.skipUnless(sys.platform == "darwin" and not hasattr(os, "waitid"), "needs macOS without waitid")
    def test_normal_shutdown_does_not_signal_an_exited_child_without_waitid(self):
        with subprocess.Popen([sys.executable, "-I", "-c", "pass"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              env=self.environ, start_new_session=True) as child:
            self.assertEqual(child.stdout.read(), b"")
            with mock.patch("os.killpg") as signal_group:
                self.native.lifecycle._stop(child, True)
            signal_group.assert_not_called()
            self.assertEqual(child.returncode, 0)

    def test_exit_observation_refuses_a_process_that_is_not_our_child(self):
        with self.assertRaises(ChildProcessError):
            self.native.lifecycle._exited(os.getpid(), 0)

    def test_group_shutdown_skips_escalation_when_ownership_cannot_be_checked(self):
        lifecycle = self.native.lifecycle
        with subprocess.Popen([sys.executable, "-I", "-c", "pass"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              env=self.environ, start_new_session=True) as child:
            with mock.patch.object(lifecycle, "_exited", side_effect=[False, OSError("observer unavailable")]), \
                    mock.patch("os.killpg") as signal_group:
                lifecycle._stop(child, False)
            signal_group.assert_called_once_with(child.pid, signal.SIGTERM)
            self.assertTrue(child.stdout.closed)

    def test_group_shutdown_does_not_signal_with_automatic_reaping(self):
        previous = signal.signal(signal.SIGCHLD, signal.SIG_IGN)
        try:
            command = [sys.executable, "-I", "-c", "import sys, time; sys.stdin.read(); time.sleep(0.5)"]
            with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  env=self.environ, start_new_session=True) as child:
                with mock.patch("os.killpg") as signal_group:
                    self.native.lifecycle._stop(child, False)
                signal_group.assert_not_called()
        finally:
            signal.signal(signal.SIGCHLD, previous)

    def test_group_shutdown_never_signals_a_reaped_leader(self):
        for reap in ("popen", "waitpid"):
            with self.subTest(reap=reap):
                with subprocess.Popen([sys.executable, "-I", "-c", "pass"], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, env=self.environ, start_new_session=True) as child:
                    if reap == "popen":
                        child.wait(timeout=5)
                    else:
                        os.waitpid(child.pid, 0)  # kernel has reaped the child; Popen has no returncode yet
                    with mock.patch("os.killpg") as signal_group:
                        self.native.lifecycle._stop(child, False)
                    signal_group.assert_not_called()

    def test_cancellation_in_the_exchange_cleans_up_publishes_nothing_and_releases_the_lock(self):
        self.baseline()
        self.weekly_only()
        before, stop = self.quota_state(), self.native.lifecycle._stop
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.native._Session, "response", side_effect=KeyboardInterrupt), \
                mock.patch.object(self.native.lifecycle, "_stop", side_effect=stop) as stopped:
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertEqual(stopped.call_count, 1)
        self.assertEqual(self.quota_state(), before)
        self.assert_probe_lock_free()

    def test_native_probe_returns_failed_when_cancelled_without_publishing(self):
        self.baseline()
        self.weekly_only()
        before, stop = self.quota_state(), self.native.lifecycle._stop
        current = self.native.account(self.settings, self.now)
        expected = (current["key"], current["generation"])
        cases = (
            (mock.patch.object(self.native, "exchange", side_effect=KeyboardInterrupt), None),
            (mock.patch.object(self.native._Session, "response", side_effect=KeyboardInterrupt),
             mock.patch.object(self.native.lifecycle, "_stop", side_effect=stop)),
        )
        for patch, stopping in cases:
            with self.subTest(patch=patch.attribute):
                self.clear_cooldown()
                with mock.patch("time.time", return_value=self.now), patch:
                    if stopping is None:
                        answer = self.native.probe_limit(self.settings, expected=expected, reset_at=self.now + 3600,
                                                         command=self.command, environ=self.environ)
                    else:
                        with stopping as stopped:
                            answer = self.native.probe_limit(self.settings, expected=expected,
                                                             reset_at=self.now + 3600, command=self.command,
                                                             environ=self.environ)
                        self.assertEqual(stopped.call_count, 1)
                self.assertEqual(answer, dict(state="failed"))
                self.assertEqual(self.quota_state(), before)
                self.assert_probe_lock_free()

    def test_cancellation_at_the_wrapper_boundary_returns_failed_without_a_native_read(self):
        self.baseline()
        self.weekly_only()
        before = self.quota_state()
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.openc, "_account", side_effect=KeyboardInterrupt):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertFalse(self.trace.exists())
        self.assertEqual(self.quota_state(), before)
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.native, "exchange", side_effect=KeyboardInterrupt):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertEqual(self.quota_state(), before)
        self.assert_probe_lock_free()

    def test_interrupt_at_the_wrapper_clock_read_returns_failed_without_an_exchange(self):
        self.baseline()
        self.weekly_only()
        before = self.quota_state()
        self.trace.unlink(missing_ok=True)
        with mock.patch("time.time", side_effect=KeyboardInterrupt), \
                mock.patch.object(self.native, "exchange") as exchange:
            answer = self.openc.probe_claude_limit(self.settings, reset_at=self.now + 3600, command=self.command,
                                                   environ=self.environ)
        self.assertEqual(answer, dict(state="failed"))
        exchange.assert_not_called()
        self.assertFalse(self.trace.exists())
        self.assertEqual(self.quota_state(), before)

    def test_interrupt_at_the_native_probes_deferred_catalog_import_returns_failed(self):
        self.baseline()
        self.weekly_only()
        before, real_import = self.quota_state(), __import__

        def interrupt_on_catalog(name, globals=None, locals=None, fromlist=(), level=0):
            if name == "runtime.plans.claude" and "catalog" in (fromlist or ()):
                raise KeyboardInterrupt
            return real_import(name, globals, locals, fromlist, level)
        current = self.native.account(self.settings, self.now)
        with mock.patch("time.time", return_value=self.now), \
                mock.patch("builtins.__import__", side_effect=interrupt_on_catalog), \
                mock.patch.object(self.native, "exchange") as exchange:
            answer = self.native.probe_limit(self.settings, expected=(current["key"], current["generation"]),
                                             reset_at=self.now + 3600, command=self.command, environ=self.environ)
        self.assertEqual(answer, dict(state="failed"))
        exchange.assert_not_called()
        self.assertEqual(self.quota_state(), before)

    # Finding 1: a current account must carry the complete native metadata to admit or commit a probe.
    def test_probe_refuses_a_partial_proved_account_before_any_exchange(self):
        self.baseline()
        self.weekly_only()
        current, before = self.native.account(self.settings, self.now), self.quota_state()
        for case in ("overflow", "client_version", "usage_at", "scoped", "overflow-value"):
            with self.subTest(case=case):
                partial = dict(current, overflow="maybe") if case == "overflow-value" else dict(current)
                if case != "overflow-value":
                    del partial[case]
                self.native._save(self.settings, account=partial)
                self.clear_cooldown()
                self.trace.unlink(missing_ok=True)
                with mock.patch("time.time", return_value=self.now):
                    self.assertEqual(self.probe(), dict(state="failed"))
                self.assertFalse(self.trace.exists())
                self.assertEqual(self.quota_state(), before)
                self.native._save(self.settings, account=current)

    def test_probe_refuses_an_account_that_turns_partial_during_its_exchange(self):
        self.baseline()
        self.weekly_only()
        before, real = self.quota_state(), self.native.exchange

        def strip_overflow(*args, **kwargs):
            result = real(*args, **kwargs)
            partial = dict(self.native.account(self.settings, self.now))
            del partial["overflow"]
            self.native._save(self.settings, account=partial)
            return result
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.native, "exchange", side_effect=strip_overflow):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertEqual(self.quota_state(), before)

    # Finding 2: a present cooldown file must hold the probe's own JSON object; a JSON null is malformed, not absent.
    def test_a_null_cooldown_file_is_malformed_not_absent(self):
        self.baseline()
        self.weekly_only()
        self.write_raw_cooldown("null")
        self.trace.unlink(missing_ok=True)
        before = self.quota_state()
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(self.probe(), dict(state="failed"))
        self.assertEqual(self.cooldown_path().read_text(), "null")
        self.assertFalse(self.trace.exists())
        self.assertEqual(self.quota_state(), before)


def jwt(sub):
    """An unsigned access token whose payload names `sub`, as the account reader decodes it."""
    part = lambda value: base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")  # noqa: E731
    return ".".join((part(dict(alg="none")), part(dict(sub=sub)), "signature"))


def codex_meter(at, used, left, duration, *, received=None, discrete=True):
    """One Codex ranking meter of a read spanning `at` to `received`, as `codex_reset.read_windows` returns it."""
    return dict(used_percent=used, earliest=at, latest=at if received is None else received, reset_at=at + left,
                duration=duration, discrete=discrete)


def reached_barrier(path, alive, timeout=20):
    """Whether the fake child announced itself on the FIFO `path` before `alive()` turned false or `timeout` passed.
    Bounded: a worker that never spawns the child fails the test and cannot hang it."""
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        end = time.monotonic() + timeout
        while True:
            try:
                if os.read(fd, 1) == b"1":
                    return True
            except BlockingIOError:
                pass
            if not alive() or time.monotonic() >= end:
                return False
            time.sleep(0.02)
    finally:
        os.close(fd)


def release_barrier(path, alive, timeout=5):
    """Let the fake child waiting on the FIFO `path` go on. Nonblocking and bounded: a child that already left, or
    never arrived, cannot hold the test."""
    end = time.monotonic() + timeout
    while True:
        try:
            os.close(os.open(path, os.O_WRONLY | os.O_NONBLOCK))
            return
        except OSError:
            if not alive() or time.monotonic() >= end:
                return
            time.sleep(0.02)


class ChatgptUsageTest(unittest.TestCase):
    """The on-demand Codex hint: bound to the proved OpenCode ChatGPT OAuth connection, one worker, durable spacing."""
    setUp = ReaderTest.setUp
    write = ReaderTest.write
    WEEK, FIVE = 604_800, 18_000

    def chatgpt(self, sub="invented-subject", *, value=None, force=False, at=None):
        """Observe OpenCode's selected `openai` credential: browser OAuth for `sub` unless `value` replaces it."""
        value = dict(type="oauth", methodID="chatgpt-token-sharing", access=jwt(sub)) if value is None else value
        self.write(dict(mode="opencode", answers={"/api/credential": dict(data=[
            dict(id="invented-openai", integrationID="openai", active=True, value=value)])}))
        with mock.patch("time.time", return_value=self.now if at is None else at):
            return self.openc.refresh(self.settings, families=("chatgpt",), command=self.command,
                                      environ=self.environ, force=force)

    @property
    def gpt_route(self):
        return dict(self.route, route="opencode-chatgpt-subscription:first", provider="openai",
                    pool="chatgpt-subscription", account="chatgpt-plan")

    def meters(self, at, *, weekly=(90, 7200), five=(40, 3600), received=None):
        found = {}
        if weekly is not None:
            found["7d"] = codex_meter(at, *weekly, self.WEEK, received=received)
        if five is not None:
            found["5h"] = codex_meter(at, *five, self.FIVE, received=received)
        return found

    def read(self, at, meters=None, *, finished=None, locked=None, published=None):
        """One refresh called at `at` whose Codex read returns `meters` (default: weekly and 5-hour) at `finished`.
        The worker reads the clock four times: when called, when it holds the account lock to start (`locked`), when
        the exchange returns (`finished`), and when it holds the lock again to publish (`published`)."""
        locked = at if locked is None else locked
        finished = locked if finished is None else finished
        clock = [at, locked, finished, finished if published is None else published]
        answer = self.meters(locked, received=finished) if meters is None else meters
        with mock.patch("time.time", side_effect=lambda: clock.pop(0) if len(clock) > 1 else clock[0]), \
                mock.patch.object(self.openc.codex_reset, "read_windows", return_value=(answer, answer or None)) as reader:
            state = self.openc.refresh_chatgpt_usage(self.settings, environ=self.environ)
        self.reads = getattr(self, "reads", 0) + reader.call_count
        return state

    def marker(self, at, route=None):
        route = self.gpt_route if route is None else route
        billing = importlib.import_module("runtime.accounts.subscription_billing")
        return billing.marker(self.openc.billing_fact(self.settings, route, at), route, at)

    def hints(self, at, *, marker=None, route=None):
        route = self.gpt_route if route is None else route
        marker = self.marker(at, route) if marker is None else marker
        return self.observations.LocalSource(self.settings).ranking_meters(dict(route, account_marker=marker), at)

    def due(self, at, *, marker=None):
        """Whether a read is due for the candidate whose marker is `marker` (the current one at `at` by default)."""
        marker = self.marker(at) if marker is None else marker
        return self.openc.chatgpt_usage_due(self.settings, self.gpt_route, at, marker=marker)

    def usage(self):
        return json.loads(self.openc._store(self.settings).read_text())["chatgpt"].get("chatgpt_usage")

    def assert_lock_free(self):
        with self.storage._locked(self.openc._store(self.settings), block=False,
                                  lock=self.openc.CHATGPT_LOCK) as path:
            self.assertIsNotNone(path)

    def mark_quota(self, at, event, meters=None):
        meters = {} if meters is None else meters
        with mock.patch("time.time", return_value=at), \
                mock.patch.object(self.openc.codex_reset, "read_windows", return_value=(meters, meters or None)):
            return self.openc.record_chatgpt_limit(self.settings, observed_at_ms=at * 1000, event_id=event * 32)

    def recheck_quota(self, at, meters, *, side_effect=None):
        with mock.patch("time.time", return_value=at), mock.patch.object(
                self.openc.codex_reset, "read_windows", return_value=(meters, meters or None),
                side_effect=side_effect) as reader:
            changed = self.openc.recheck_chatgpt_limit(self.settings, self.gpt_route, at, marker=self.marker(at))
        return changed, reader.call_count

    def test_codex_revision_only_releases_its_own_open_code_binding(self):
        self.chatgpt()
        start = self.now
        first = self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        self.assertEqual(first["until"], start + 518_400)
        at = start + 60
        self.assertEqual(self.recheck_quota(start + 59, {}), (False, 0))
        self.assertEqual(self.recheck_quota(at, self.meters(at, weekly=(5, 518_340), five=None)), (True, 1))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.gpt_route, at))
        self.assertIsNone(self.observations.LocalSource(self.settings).quota(self.gpt_route, at + 1))
        self.chatgpt(sub="another-invented-subject", force=True, at=at + 2)
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, at + 2), "quota_exhausted")

    def test_a_background_usage_read_ends_a_pause_the_plan_reset_early(self):
        """The plan's weekly window restarted days early. The background read a pick asked for, not only a pick's
        inline recheck, must let the paused route back; a read that still shows exhaustion keeps the pause."""
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))

        def background(at, meters):
            self.chatgpt(force=True, at=at)  # the account proof stays current, as billing keeps it
            with mock.patch("time.time", return_value=at), mock.patch.object(
                    self.openc.codex_reset, "read_windows", return_value=(meters, meters or None)) as reader:
                state = self.openc.background_chatgpt_usage(self.settings, environ=self.environ)
            return state, reader.call_count

        at = start + 900  # the mark's own read was a success: the next background read is due 900 seconds later
        self.assertEqual(background(at, self.meters(at, weekly=(100, 518_400 - 900), five=None)), ("stored", 1))
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, at), "quota_exhausted")
        at += 900
        self.assertEqual(background(at, self.meters(at, weekly=(0, self.WEEK), five=None)), ("stored", 1))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.gpt_route, at))
        self.assertEqual(background(at + 1, {}), ("not_due", 0))  # still spaced like any other read

    def test_a_limit_marked_during_a_background_read_keeps_its_pause(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 900
        self.chatgpt(force=True, at=at)

        def read(**kwargs):
            self.openc.chatgpt_limit.record(self.settings.parent, at, at * 1000, "2" * 32)  # a fresh limit
            meters = self.meters(at, weekly=(0, self.WEEK), five=None)
            return meters, meters

        with mock.patch("time.time", return_value=at), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=read):
            self.assertEqual(self.openc.background_chatgpt_usage(self.settings, environ=self.environ), "stored")
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, at), "quota_exhausted")

    def test_a_shorter_reset_on_a_new_failure_keeps_the_active_fallback_floor(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1")
        at = start + 900  # the failed Codex read has cooled down
        self.chatgpt(force=True, at=at)
        mark = self.mark_quota(at, "2", self.meters(at, weekly=None, five=(100, 7200)))
        self.assertTrue(self.usage()["ok"])
        self.assertEqual((mark["source"], mark["until"]), ("fallback", at + 14400))

    def test_a_shorter_five_hour_reference_cannot_replace_the_retained_weekly_reference(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60
        mark = self.mark_quota(at, "2", self.meters(at, weekly=None, five=(100, 7200)))
        self.assertEqual(mark["until"], start + 518_400)
        at += 60
        self.assertEqual(self.recheck_quota(at, self.meters(at, weekly=None, five=(1, 7140))), (False, 1))
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.gpt_route, at), 518_280)

    def test_distinct_equal_time_mark_blocks_publication_from_previous_mark(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 70

        def interleave(**kwargs):
            self.openc.record_chatgpt_limit(self.settings, observed_at_ms=start * 1000, event_id="2" * 32)
            self.openc.record_chatgpt_limit(self.settings, observed_at_ms=(start - 1) * 1000, event_id="3" * 32)
            meters = self.meters(at, weekly=(1, 518_330), five=None)
            return meters, meters

        self.assertEqual(self.recheck_quota(at, None, side_effect=interleave), (False, 1))
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.gpt_route, at), 518_330)
        self.assertEqual(self.recheck_quota(at + 1, {}), (False, 0))
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.gpt_route, at + 1), 518_329)

    def test_cancelled_chatgpt_read_leaves_the_reserved_attempt_without_a_batch(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60
        stopped = False
        meters = self.meters(at, weekly=(5, 518_340), five=None)

        def read(**kwargs):
            nonlocal stopped
            stopped = True
            return meters, meters

        with mock.patch("time.time", return_value=at), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=read):
            self.assertFalse(self.openc.recheck_chatgpt_limit(
                self.settings, self.gpt_route, at, marker=self.marker(at), cancelled=lambda: stopped))
        self.assertIs(self.usage()["ok"], False)
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.gpt_route, at), 518_340)

    def test_a_pre_limit_ranking_batch_cannot_replace_the_first_limit_estimate(self):
        self.chatgpt()
        start = self.now
        self.assertEqual(self.read(start, self.meters(start, weekly=None, five=(20, 600))), "stored")
        at = start + 20
        with mock.patch("time.time", return_value=at), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=AssertionError("not due")) as reader:
            mark = self.openc.record_chatgpt_limit(self.settings, observed_at_ms=at * 1000, event_id="1" * 32)
        reader.assert_not_called()
        self.assertEqual((mark["source"], mark["until"]), ("fallback", at + 14400))

    def test_quota_recheck_drops_a_read_when_the_binding_rotates(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60

        def rotate(**kwargs):
            self.chatgpt(sub="rotated", force=True, at=at)
            meters = self.meters(at, weekly=(1, 518_340), five=None)
            return meters, meters

        self.assertEqual(self.recheck_quota(at, None, side_effect=rotate), (False, 1))
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, at), "quota_exhausted")

    def test_a_failed_due_quota_recheck_keeps_its_pause_and_backoff(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60
        self.assertEqual(self.recheck_quota(at, {}), (False, 1))
        self.chatgpt(force=True, at=at + 899)
        self.assertEqual(self.recheck_quota(at + 899, {}), (False, 0))
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, at + 899), "quota_exhausted")
        self.assert_lock_free()

    def test_quota_recheck_does_not_read_through_busy_locks(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        store = self.openc._store(self.settings)
        at = start + 60
        recovered = self.meters(at, weekly=(5, 518_340), five=None)
        for lock in (self.openc.CHATGPT_LOCK, ".observations.lock"):
            with self.storage._locked(store, lock=lock), self.subTest(lock=lock):
                self.assertEqual(self.recheck_quota(at, recovered), (False, 0))
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.gpt_route, at), 518_340)

    def test_corrupt_revision_keeps_the_original_cooldown(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60
        self.assertEqual(self.recheck_quota(at, self.meters(at, weekly=(5, 518_340), five=None)), (True, 1))
        path = self.settings.parent / self.openc.chatgpt_limit.FILE
        mark = json.loads(path.read_text())
        for changed in (dict(mark, revision=dict(mark["revision"], reference={})),
                        dict(mark, source="fallback"),
                        dict(mark, binding=["0" * 32, "0" * 32]),
                        {key: value for key, value in mark.items() if key != "binding"},
                        dict(mark, event_id="2" * 32)):
            self.storage._write(path, changed)
            self.assertEqual(self.openc.quota_retry_after(self.settings, self.gpt_route, at), 518_340)

    def test_select_cancellation_stops_the_owned_codex_process_and_keeps_backoff(self):
        self.chatgpt()
        fixtures = importlib.import_module("tests.runtime.test_selector")
        scores = importlib.import_module("runtime.selection.scores")
        self.assertEqual(scores.refresh(self.settings.parent, [], self.now, fetch=fixtures.Fetch()), "stored")
        pause = self.settings.parent / self.openc.chatgpt_limit.FILE
        self.openc.chatgpt_limit.mark(self.settings.parent, self.now - 70,
                                      reader=lambda **kw: self.now + 518_400)
        before = pause.read_bytes()
        ready, pid, codex = (self.root / name for name in ("ready.fifo", "codex.pid", "codex"))
        os.mkfifo(ready)
        codex.write_text("#!%s\n" % sys.executable + "\n".join((
            "import os, sys, time",
            "sys.stdin.readline(); print('{\"id\":1,\"result\":{}}', flush=True)",
            "sys.stdin.readline(); sys.stdin.readline()",
            "open(%r, 'w').write(str(os.getpid()))" % str(pid),
            "open(%r, 'w').write('1')" % str(ready),
            "time.sleep(20)")) + "\n")
        codex.chmod(0o700)
        with subprocess.Popen([sys.executable, "-B", str(SCRIPT), "--state-dir", str(self.settings.parent)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              env=dict(self.environ, PATH=str(self.root) + ":/usr/bin:/bin")) as worker:
            try:
                body = dict(v=2, work_kind="review", task=fixtures.TASK,
                            models=[fixtures.model("openai", "gpt-6-2-sol")])
                worker.stdin.write(json.dumps(body).encode())
                worker.stdin.close()
                self.assertTrue(reached_barrier(ready, lambda: worker.poll() is None))
                worker.terminate()
                worker.wait(10)
                self.assertEqual(json.loads(worker.stdout.read())["reason"], "selector_unavailable")
            finally:
                if worker.poll() is None:
                    worker.kill()
        self.assertTrue(self.gone_within(int(pid.read_text()), 3, [True]))
        self.assertEqual(pause.read_bytes(), before)
        self.assert_lock_free()
        started = self.usage()["started"]
        self.chatgpt(force=True, at=started + 899)
        self.assertEqual(self.recheck_quota(started + 899, {}), (False, 0))

    def test_selector_explains_the_codex_estimate_after_reopening(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60
        fixtures = importlib.import_module("tests.runtime.test_selector")
        meters = self.meters(at, weekly=(5, 518_340), five=None)
        result = self.selection(at, models=[fixtures.model("openai", "gpt-6-2-sol")], codex=(meters, meters))
        self.assertEqual(result["state"], "selected")
        self.assertEqual(result["chatgpt_cooldown"], dict(estimated_until=at, recovery="unverified", source="codex"))
        self.assertEqual(result["route"]["paid_overflow"], "unknown")
        self.assertFalse(result["spend_permit"])

    def test_persisted_release_still_checks_for_a_new_limit_at_final_confirmation(self):
        fixtures = importlib.import_module("tests.runtime.test_selector")
        selector = importlib.import_module("runtime.selection.selector")
        for council in (False, True):
            with self.subTest(council=council):
                start = self.now + (120 if council else 0)
                self.chatgpt(force=True, at=start)
                self.mark_quota(start, "3" if council else "1",
                                self.meters(start, weekly=(100, 518_400), five=None))
                at = start + 60
                self.assertEqual(self.recheck_quota(at, self.meters(at, weekly=(5, 518_340), five=None)), (True, 1))
                models = [fixtures.model("openai", "gpt-6-2-sol")]
                request = dict(v=1, count=1, models=models) if council else \
                    dict(v=2, work_kind="review", task=fixtures.TASK, models=models)
                select = self.council.pick if council else selector.select
                source = self.observations.LocalSource(self.settings)
                state_dir = self.settings.parent
                original_confirm = selector._confirm
                observed = "4" if council else "2"

                def confirm(*args, **kwargs):
                    self.openc.chatgpt_limit.record(state_dir, at, at * 1000, observed * 32)
                    return original_confirm(*args, **kwargs)

                with mock.patch.object(source, "acquire_billing"), \
                        mock.patch.object(selector, "_confirm", side_effect=confirm):
                    result = select(request, state_dir=state_dir, source=source, now=at, fetch=fixtures.Fetch())
                self.assertFalse(result.get("seats") if council else result["route"])
                self.assertEqual(result["excluded"], [dict(
                    route="opencode-chatgpt-subscription:gpt-6-2-sol", reason="quota_exhausted")])

    def test_a_proved_oauth_connection_stores_bound_hints_and_nothing_else(self):
        self.assertEqual(self.chatgpt()["state"], "stored")
        self.assertTrue(self.due(self.now))
        self.assertEqual(self.hints(self.now), {})
        self.assertEqual(self.read(self.now, finished=self.now + 2), "stored")
        hints = self.hints(self.now + 2)
        self.assertEqual((hints["7d"]["used_percent"], hints["5h"]["duration"]), (90, 18_000))
        self.assertEqual((hints["7d"]["earliest"], hints["7d"]["latest"]), (self.now, self.now + 2))
        stored = self.usage()
        self.assertEqual(set(stored), {"key", "generation", "started", "finished", "ok", "reset", "ranking", "quota"})
        self.assertEqual(set(stored["ranking"]), {"earliest", "latest", "meters"})
        for meter in stored["ranking"]["meters"].values():
            self.assertEqual(set(meter), {"used_percent", "earliest", "latest", "reset_at", "duration", "discrete"})
        text = self.openc._store(self.settings).read_text()
        self.assertNotIn("invented-subject", text)
        self.assertNotIn(jwt("invented-subject"), text)
        self.assert_lock_free()

    def test_an_api_key_or_an_unproved_connection_starts_no_read(self):
        self.reads = 0
        self.assertEqual(self.openc.refresh_chatgpt_usage(self.settings, environ=self.environ), "unbound")
        self.assertFalse(self.settings.parent.exists())  # an absent store is not created to say so
        for label, value, expected in (
                ("api key", dict(type="key", key="CREDENTIAL-SENTINEL"), "opencode_chatgpt_unsupported"),
                ("legacy api key", dict(type="api", key="CREDENTIAL-SENTINEL"), "opencode_chatgpt_unsupported"),
                ("other method", dict(type="oauth", methodID="other", access=jwt("invented-subject")),
                 "opencode_chatgpt_unsupported"),
                ("unhashable method", dict(type="oauth", methodID=["chatgpt-headless"], access=jwt("invented-subject")),
                 "opencode_chatgpt_unsupported"),
                ("no subject token sharing", dict(type="oauth", methodID="chatgpt-token-sharing", access="opaque"),
                 "opencode_chatgpt_unproved"),
                ("no subject headless", dict(type="oauth", methodID="chatgpt-headless", access="opaque"),
                 "opencode_chatgpt_unproved"),
                ("no subject browser", dict(type="oauth", methodID="chatgpt-browser", access="opaque"),
                 "opencode_chatgpt_unproved"),
                ("blank accountID headless", dict(type="oauth", methodID="chatgpt-headless",
                                                  access=jwt("invented-subject"), metadata=dict(accountID="   ")),
                 "opencode_chatgpt_unproved"),
                ("non-string accountID browser", dict(type="oauth", methodID="chatgpt-browser",
                                                      access=jwt("invented-subject"), metadata=dict(accountID=123)),
                 "opencode_chatgpt_unproved"),
                ("non-dict metadata headless", dict(type="oauth", methodID="chatgpt-headless",
                                                    access=jwt("invented-subject"), metadata="bad"),
                 "opencode_chatgpt_unproved")):
            with self.subTest(label=label):
                self.assertEqual(self.chatgpt(value=value, force=True)["families"]["chatgpt"], expected)
                self.assertEqual(self.openc.refused(self.settings, "chatgpt"),
                                 expected == "opencode_chatgpt_unsupported")
                self.assertFalse(self.due(self.now))
                self.assertEqual(self.read(self.now), "unbound")
        self.chatgpt(force=True)
        self.openc._transition(self.settings, "chatgpt", lambda part: self.continuity._fence(part, {}))
        self.assertFalse(self.due(self.now))  # a pending account proves no binding
        self.assertEqual(self.read(self.now), "unbound")
        self.chatgpt(force=True)
        stale = self.now + self.storage.FRESH_SECONDS + 1
        self.assertFalse(self.due(stale))  # nor does an account read that is no longer current
        self.assertEqual(self.read(stale), "unbound")
        self.assertEqual(self.reads, 0)
        self.assertIsNone(self.usage())

    def test_legacy_oauth_methods_prove_account_and_isolate_workspace_account_id(self):
        creds = importlib.import_module("runtime.accounts.opencode_credentials")
        expected_token_sharing = creds.digest("chatgpt", "invented-subject", "invented-openai")
        self.assertIsNone(self.chatgpt(force=True)["families"]["chatgpt"])
        part = self.openc._part(self.observations._read(self.openc._store(self.settings)), "chatgpt")
        self.assertEqual(part["account"]["key"], expected_token_sharing)
        base_gen = part["account"]["generation"]

        for method in ("chatgpt-headless", "chatgpt-browser"):
            with self.subTest(method=method):
                no_acct = dict(type="oauth", methodID=method, access=jwt("invented-subject"))
                self.assertIsNone(self.chatgpt(value=no_acct, force=True)["families"]["chatgpt"])
                part = self.openc._part(self.observations._read(self.openc._store(self.settings)), "chatgpt")
                self.assertEqual(part["account"]["key"], expected_token_sharing)
                self.assertEqual(part["account"]["generation"], base_gen)

                personal = dict(type="oauth", methodID=method, access=jwt("invented-subject"),
                                metadata=dict(accountID="acct-personal"))
                self.assertIsNone(self.chatgpt(value=personal, force=True)["families"]["chatgpt"])
                p_part = self.openc._part(self.observations._read(self.openc._store(self.settings)), "chatgpt")
                self.assertEqual(p_part["account"]["key"],
                                 creds.digest("chatgpt", "invented-subject", "invented-openai", "acct-personal"))
                self.assertNotEqual(p_part["account"]["generation"], base_gen)

                team = dict(type="oauth", methodID=method, access=jwt("invented-subject"),
                            metadata=dict(accountID="acct-team"))
                self.assertIsNone(self.chatgpt(value=team, force=True)["families"]["chatgpt"])
                t_part = self.openc._part(self.observations._read(self.openc._store(self.settings)), "chatgpt")
                self.assertEqual(t_part["account"]["key"],
                                 creds.digest("chatgpt", "invented-subject", "invented-openai", "acct-team"))
                self.assertNotEqual(t_part["account"]["generation"], p_part["account"]["generation"])

                # Reset back to base key for the next subTest iteration.
                self.assertIsNone(self.chatgpt(force=True)["families"]["chatgpt"])
                base_gen = self.openc._part(
                    self.observations._read(self.openc._store(self.settings)), "chatgpt")["account"]["generation"]

    def test_a_second_worker_is_busy_while_the_first_holds_the_lock_and_blocks_nothing(self):
        faulthandler.dump_traceback_later(60, exit=True)  # watchdog: a missing barrier handshake must not hang the run
        self.addCleanup(faulthandler.cancel_dump_traceback_later)
        self.chatgpt()
        self.settings.parent.mkdir(mode=0o700, exist_ok=True)
        reached, release, spawned = (self.root / name for name in ("reached.fifo", "release.fifo", "spawned.log"))
        os.mkfifo(reached)
        os.mkfifo(release)
        answer = dict(rateLimitsByLimitId=dict(codex=dict(limitId="codex", primary=dict(
            usedPercent=90, windowDurationMins=10_080, resetsAt=self.now + 7200), secondary=None)))
        codex = self.root / "codex"
        codex.write_text("#!%s\n" % sys.executable + "\n".join((
            "import json, sys",
            "open(%r, 'a').write('spawned\\n')" % str(spawned),
            "json.loads(sys.stdin.readline()); print(json.dumps(dict(id=1, result={})), flush=True)",
            "sys.stdin.readline(); sys.stdin.readline()",
            "open(%r, 'w').write('1')" % str(reached),   # the rate-limit read is in flight
            "open(%r).read()" % str(release),             # until the test releases it
            "print(json.dumps(dict(id=2, result=json.loads(%r))), flush=True)" % json.dumps(answer))) + "\n")
        codex.chmod(0o700)
        run = lambda: self.openc.refresh_chatgpt_usage(  # noqa: E731
            self.settings, environ=self.environ, command=[str(codex)])
        results, reached_seen = [], False
        worker = threading.Thread(target=lambda: results.append(run()))
        worker.start()
        try:
            reached_seen = reached_barrier(reached, worker.is_alive)
            self.assertTrue(reached_seen)
            self.assertEqual(run(), "busy")
            self.assertEqual(run(), "busy")
            self.assertFalse(self.due(int(time.time())))  # the start record already spaces other instances
            current = int(time.time())
            self.assertIsNotNone(self.openc.billing_fact(self.settings, self.gpt_route, current))  # no store lock held
            with self.observations._locked(self.openc._store(self.settings), block=False) as path:
                self.assertIsNotNone(path)
            with mock.patch.object(self.openc, "_call", side_effect=AssertionError("no account exchange")):
                self.assertEqual(self.openc.refresh(self.settings, families=("chatgpt",), command=self.command,
                                                    environ=self.environ)["state"], "fresh")
            self.assertTrue(worker.is_alive())
        finally:
            release_barrier(release, worker.is_alive)
            worker.join(10)
        self.assertEqual(results, ["stored"])
        self.assertEqual(spawned.read_text().splitlines(), ["spawned"])  # one read while the first worker held the lock
        self.assertEqual(self.hints(int(time.time()))["7d"]["used_percent"], 90)
        self.assert_lock_free()

    def test_a_success_spaces_the_follow_up_by_age_or_the_earliest_known_reset(self):
        self.chatgpt()
        start = self.now
        self.assertEqual(self.read(start, self.meters(start, five=(40, 30))), "stored")  # 5-hour reset at +30
        self.assertFalse(self.due(start + 30))
        self.assertFalse(self.due(start + 59))
        self.assertTrue(self.due(start + 60))  # post-reset demand, never sooner than 60 seconds after that start
        self.assertEqual(self.read(start + 59), "not_due")
        self.assertEqual(sorted(self.hints(start + 59)), ["7d"])  # each meter expires alone, at its own reset
        self.assertEqual(self.read(start + 60, self.meters(start + 60)), "stored")
        self.assertEqual(self.reads, 2)
        again = start + 60
        self.assertFalse(self.due(again - 1))  # a clock behind the start record starts nothing
        self.chatgpt(force=True, at=again + 1)  # the account proof stays current through the checks below
        for later, expected in ((60, False), (899, False), (900, True)):  # no reset reached: only the 900-second age
            self.assertIs(self.due(again + later), expected, later)

    def test_a_wait_for_the_account_lock_cannot_shorten_the_spacing_of_the_next_read(self):
        self.chatgpt()
        start = self.now + 8  # called at `now`, but the account lock was only held eight seconds later
        self.assertEqual(self.read(self.now, self.meters(start, five=(40, 30)), locked=start), "stored")
        self.assertEqual(self.usage()["started"], start)
        for at, expected in ((self.now + 60, False), (start + 59, False), (start + 60, True)):
            self.assertIs(self.due(at), expected, at - self.now)
        self.assertEqual(self.read(start + 59), "not_due")
        self.assertEqual(self.reads, 1)

    def test_spacing_runs_from_the_exchange_start_the_meters_carry(self):
        self.chatgpt()
        exchange = self.now + 3  # the read stamps its own start, three seconds after the start record
        self.assertEqual(self.read(self.now, self.meters(exchange, five=(40, 30), received=exchange + 1),
                                   finished=exchange + 1), "stored")
        self.assertEqual((self.usage()["started"], self.usage()["finished"]), (exchange, exchange + 1))
        self.assertEqual(self.usage()["ranking"]["earliest"], exchange)
        for at, expected in ((self.now + 60, False), (exchange + 59, False), (exchange + 60, True)):
            self.assertIs(self.due(at), expected, at - self.now)

    def test_a_binding_that_expires_while_waiting_to_start_reads_nothing(self):
        self.chatgpt()
        expiry = self.now + self.storage.FRESH_SECONDS  # the proof is 900 seconds old: billing no longer accepts it
        route = self.gpt_route
        self.assertIsNotNone(self.marker(expiry - 1))
        self.assertIsNone(self.marker(expiry))  # ordinary billing's own boundary, which the worker shares
        self.assertEqual(self.read(expiry - 1, locked=expiry), "unbound")  # it expired while waiting for the lock
        self.assertEqual(self.read(expiry), "unbound")
        self.assertEqual(self.reads, 0)
        self.assertIsNone(self.usage())  # not even a start record
        self.assertFalse(self.openc.chatgpt_usage_due(self.settings, route, expiry, marker=self.marker(expiry - 1)))
        self.assertEqual(self.read(expiry - 1, locked=expiry - 1), "stored")  # held in time, the same call reads
        self.assertEqual(self.reads, 1)

    def test_a_binding_that_expires_exactly_at_publication_stores_no_reading(self):
        self.chatgpt()
        expiry = self.now + self.storage.FRESH_SECONDS
        self.assertEqual(self.read(expiry - 5, finished=expiry - 1, published=expiry), "unbound")
        self.assertEqual(self.reads, 1)
        usage = self.usage()
        self.assertEqual((usage["ok"], usage["finished"], usage["ranking"]), (False, None, None))
        self.chatgpt(force=True, at=expiry)
        self.assertEqual(self.hints(expiry), {})

    def test_a_due_check_answers_only_for_the_binding_of_its_candidate(self):
        self.chatgpt()
        self.assertEqual(self.read(self.now), "stored")  # the first login holds a fresh reading: nothing is due
        source = self.observations.LocalSource(self.settings)
        candidate = dict(self.gpt_route, account_marker=self.marker(self.now))  # as eligibility marked it
        self.assertIs(source.usage_refresh_due(candidate, self.now), False)
        # The login rotates after the candidate got its hints and before the due check.
        self.assertEqual(self.chatgpt("another-subject", force=True)["state"], "stored")
        rotated = dict(self.gpt_route, account_marker=self.marker(self.now))
        self.assertNotEqual(rotated["account_marker"], candidate["account_marker"])
        self.assertIs(source.usage_refresh_due(candidate, self.now), False)  # never the new login's answer
        self.assertIs(source.usage_refresh_due(rotated, self.now), True)  # which owes its own first read
        self.assertIs(source.usage_refresh_due(self.gpt_route, self.now), False)  # no marker: no answer
        self.assertIs(source.usage_refresh_due(dict(self.go_route, account_marker=rotated["account_marker"]),
                                               self.now), False)

    def test_a_binding_that_expires_while_waiting_to_publish_stores_no_reading(self):
        self.chatgpt()
        last = self.now + self.storage.FRESH_SECONDS
        self.assertEqual(self.read(last - 5, finished=last - 1, published=last + 1), "unbound")
        self.assertEqual(self.reads, 1)
        usage = self.usage()
        self.assertEqual((usage["ok"], usage["finished"], usage["ranking"]), (False, None, None))
        self.chatgpt(force=True, at=last + 1)
        self.assertEqual(self.hints(last + 1), {})
        self.assertFalse(self.due(last - 5 + 899))  # the interrupted start record keeps the durable cooldown
        self.chatgpt(force=True, at=last - 5 + 900)
        self.assertTrue(self.due(last - 5 + 900))

    def test_a_failure_cools_down_from_the_exchange_completion_not_from_a_late_publication(self):
        self.chatgpt()
        start, completed, published = self.now, self.now + 4, self.now + 12
        self.assertEqual(self.read(start, {}, finished=completed, published=published), "failed")
        self.assertEqual((self.usage()["ok"], self.usage()["started"], self.usage()["finished"]),
                         (False, start, completed))
        self.chatgpt(force=True, at=completed + 899)
        self.assertFalse(self.due(completed + 899))
        self.assertTrue(self.due(completed + 900))

    def racing_store(self, action, *, before):
        """Patch `os.open` so `action` runs once, around the first read-only open of the account store."""
        real, seen, target = os.open, [], str(self.openc._store(self.settings))

        def opened(path, flags, *args, **kwargs):
            racing = str(path) == target and flags & os.O_ACCMODE == os.O_RDONLY and not seen
            if racing:
                seen.append(path)
            if racing and before:
                action()
            fd = real(path, flags, *args, **kwargs)
            if racing and not before:
                action()
            return fd
        return mock.patch.object(self.storage.os, "open", side_effect=opened), seen

    def publish_usage(self):
        """The worker's publication: the shared account file is replaced while the ChatGPT account itself is unchanged."""
        self.openc._transition(self.settings, "chatgpt", lambda part: dict(chatgpt_usage=dict(
            part.get("chatgpt_usage") or {}, touched=True)))

    def test_a_publication_during_a_billing_read_leaves_the_unchanged_account_verified(self):
        self.chatgpt()
        route, source = self.gpt_route, self.observations.LocalSource(self.settings)
        marker = self.marker(self.now)
        for before in (True, False):
            with self.subTest(before=before):
                patched, seen = self.racing_store(self.publish_usage, before=before)
                with patched:
                    fact = self.openc.billing_fact(self.settings, route, self.now)
                self.assertEqual(len(seen), 1)
                self.assertIsNotNone(fact)
                billing = importlib.import_module("runtime.accounts.subscription_billing")
                self.assertEqual(billing.marker(fact, route, self.now), marker)  # never `account_changed`
                patched, seen = self.racing_store(self.publish_usage, before=before)
                with patched:
                    kept, excluded = self.observations.eligible([route], source, self.now)
                self.assertEqual(len(seen), 1)
                self.assertEqual(([item["account_marker"] for item in kept], excluded), ([marker], []))
                patched, seen = self.racing_store(self.publish_usage, before=before)
                with patched:
                    self.assertTrue(self.due(self.now, marker=marker))
                    self.assertEqual(self.hints(self.now, marker=marker), {})

    def test_a_publication_during_acquisition_starts_no_provider_read(self):
        self.chatgpt()
        for before in (True, False):
            with self.subTest(before=before):
                patched, seen = self.racing_store(self.publish_usage, before=before)
                with patched, mock.patch("time.time", return_value=self.now), \
                        mock.patch.object(self.openc, "_call", side_effect=AssertionError("no account exchange")):
                    result = self.openc.refresh(self.settings, families=("chatgpt",), command=self.command,
                                                environ=self.environ)
                self.assertEqual(len(seen), 1)
                self.assertEqual(result, dict(state="fresh", reason=None, families={}))

    def stubborn_worker(self, timeout):
        """An isolated worker process reading through a synthetic Codex child that never answers, ignores the end of
        its input and SIGHUP, and survives SIGTERM, acknowledging each one in the file `facts["acked"]`. Returns
        `(worker, facts, armed)` once the child is in the exchange: `facts` also holds the child's pid and process
        group, and clearing `armed` disarms the leftover cleanup."""
        reached, facts, acked = self.root / "reached.fifo", self.root / "codex.json", self.root / "sigterm.acked"
        os.mkfifo(reached)
        codex = self.root / "codex"
        codex.write_text("#!%s\n" % sys.executable + "\n".join((
            "import json, os, signal, sys, time",
            "signal.signal(signal.SIGTERM, lambda *args: open(%r, 'w').close())" % str(acked),
            "signal.signal(signal.SIGHUP, signal.SIG_IGN)",
            "open(%r, 'w').write(json.dumps(dict(pid=os.getpid(), group=os.getpgrp())))" % str(facts),
            "sys.stdin.readline()",
            "open(%r, 'w').write('1')" % str(reached),
            "time.sleep(20)")) + "\n")
        codex.chmod(0o700)
        harness = "\n".join((
            "import sys",
            "from runtime.plans.chatgpt import codex as codex_reset",
            "environ = dict(PATH='/usr/bin:/bin', HOME=sys.argv[1])",
            "print(codex_reset.read_windows(timeout=float(sys.argv[3]), environ=environ, command=[sys.argv[2]]))"))
        root = Path(__file__).resolve().parents[2]
        worker = subprocess.Popen([sys.executable, "-B", "-c", harness, str(self.root), str(codex), str(timeout)],
                                  cwd=root, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  env=dict(os.environ, PYTHONPATH=str(root)))
        self.addCleanup(worker.stdout.close)
        armed = [True]

        def reap():  # one bounded signal to a child this test left behind; disarmed once it was seen gone
            if armed and facts.exists():
                try:
                    os.kill(json.loads(facts.read_text())["pid"], signal.SIGKILL)
                except (OSError, ValueError, KeyError):
                    pass
        self.addCleanup(reap)

        def stop_worker():
            if worker.poll() is None:
                worker.kill()
            worker.wait(10)
        self.addCleanup(stop_worker)
        self.assertTrue(reached_barrier(reached, lambda: worker.poll() is None))
        return worker, dict(json.loads(facts.read_text()), acked=acked), armed

    def gone_within(self, pid, seconds, armed):
        """Whether `pid` disappears within `seconds`; seen gone, the leftover cleanup is disarmed."""
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            try:
                os.kill(pid, 0)
                time.sleep(0.05)
            except ProcessLookupError:
                armed.clear()
                return True
        return False

    def test_a_killed_worker_cannot_leave_a_codex_child_that_ignores_end_of_input(self):
        worker, child, armed = self.stubborn_worker(1.0)
        worker.kill()  # only the worker: nothing signals the Codex child or its group
        worker.wait(10)
        # The one-second read bound, plus its grace and margin.
        self.assertTrue(self.gone_within(child["pid"], 4, armed), "the Codex child outlived its killed worker")

    def test_a_worker_killed_between_its_group_sigterm_and_sigkill_leaves_the_deadline_armed(self):
        # The worker's own shutdown sends SIGTERM to the guard's group, waits, then sends SIGKILL. Here the worker
        # dies in between: the group got SIGTERM, which the child ignores, and no SIGKILL ever follows.
        worker, child, armed = self.stubborn_worker(2.0)
        self.assertNotIn(child["group"], (child["pid"], os.getpgrp(), worker.pid))  # the guard's own group
        os.killpg(child["group"], signal.SIGTERM)
        end = time.monotonic() + 5
        while not child["acked"].exists() and time.monotonic() < end:
            time.sleep(0.02)
        self.assertTrue(child["acked"].exists(), "the Codex child never received the group's SIGTERM")
        os.kill(child["pid"], 0)  # it received that SIGTERM and survived it: only the deadline is left to end it
        worker.kill()
        worker.wait(10)
        self.assertTrue(self.gone_within(child["pid"], 6, armed),
                        "SIGTERM to the group ended the deadline: the Codex child outlived its killed worker")

    def test_a_partial_valid_result_is_a_success_and_does_not_trigger_each_pick(self):
        self.chatgpt()
        self.assertEqual(self.read(self.now, self.meters(self.now, five=None)), "stored")
        self.assertEqual(sorted(self.hints(self.now)), ["7d"])
        for later in (0, 1, 60, 61, 600, 899):
            self.assertFalse(self.due(self.now + later), later)
            self.assertEqual(self.read(self.now + later), "not_due")
        self.assertEqual(self.reads, 1)

    def test_a_failed_read_cools_down_from_its_completion_and_keeps_a_still_fresh_batch(self):
        self.chatgpt()
        self.assertEqual(self.read(self.now, self.meters(self.now, five=(40, 30))), "stored")
        start, finish = self.now + 60, self.now + 64
        self.assertEqual(self.read(start, {}, finished=finish), "failed")  # nothing usable in the answer
        self.assertEqual((self.usage()["ok"], self.usage()["finished"]), (False, finish))
        self.assertEqual(self.hints(finish)["7d"]["used_percent"], 90)  # an unavailable read renews and removes nothing
        self.chatgpt(force=True, at=finish + 899)
        self.assertFalse(self.due(finish + 899))
        self.assertEqual(self.read(finish + 899), "not_due")
        self.assertTrue(self.due(finish + 900))
        self.assertEqual(self.reads, 2)
        self.assert_lock_free()

    def test_an_interrupted_worker_releases_the_lock_and_leaves_the_durable_cooldown(self):
        self.chatgpt()
        with mock.patch("time.time", return_value=self.now), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=KeyboardInterrupt) as reader:
            self.assertEqual(self.openc.refresh_chatgpt_usage(self.settings, environ=self.environ), "failed")
        self.assertEqual(reader.call_count, 1)
        self.assert_lock_free()
        self.assertEqual((self.usage()["ok"], self.usage()["finished"]), (False, None))
        self.chatgpt(force=True, at=self.now + 899)
        self.assertFalse(self.due(self.now + 899))
        self.assertEqual(self.read(self.now + 899), "not_due")
        self.assertTrue(self.due(self.now + 900))
        self.assertEqual(self.reads, 0)

    def test_a_killed_worker_releases_the_os_lock_and_the_start_record_suppresses_another_read(self):
        self.chatgpt()
        reached = self.root / "reached.fifo"
        os.mkfifo(reached)
        codex = self.root / "codex"
        codex.write_text("#!%s\n" % sys.executable + "\n".join((
            "import sys",
            "sys.stdin.readline()",
            "open(%r, 'w').write('1')" % str(reached),
            "sys.stdin.read()")) + "\n")  # never answers; the killed worker's closed pipe releases it
        codex.chmod(0o700)
        harness = "\n".join((
            "import sys",
            "from pathlib import Path",
            "from runtime.accounts import opencode_account",
            "environ = dict(PATH='/usr/bin:/bin', HOME=sys.argv[2])",
            "print(opencode_account.refresh_chatgpt_usage(Path(sys.argv[1]), environ=environ, command=[sys.argv[3]]))"))
        root = Path(__file__).resolve().parents[2]
        worker = subprocess.Popen([sys.executable, "-B", "-c", harness, str(self.settings), str(self.root), str(codex)],
                                  cwd=root, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  env=dict(os.environ, PYTHONPATH=str(root)))
        self.addCleanup(worker.stdout.close)
        try:
            self.assertTrue(reached_barrier(reached, lambda: worker.poll() is None))
            self.assertEqual(self.read(int(time.time())), "busy")  # the worker holds the OS lock mid-exchange
        finally:
            worker.kill()
            worker.wait(10)
        self.assertEqual(worker.stdout.read(), b"")  # it never reported
        self.assert_lock_free()
        started = self.usage()["started"]
        self.assertEqual((self.usage()["ok"], self.usage()["finished"]), (False, None))
        self.chatgpt(force=True, at=started + 899)
        self.assertFalse(self.due(started + 899))
        self.assertEqual(self.read(started + 899), "not_due")
        self.assertTrue(self.due(started + 900))
        self.assertEqual(self.reads, 0)

    def test_a_new_binding_gets_no_hints_after_the_old_read_releases(self):
        self.chatgpt()
        old = self.marker(self.now)
        entered, release, results = threading.Event(), threading.Event(), []

        def gated(**kwargs):
            entered.set()
            release.wait(10)
            return self.meters(self.now), self.meters(self.now)
        with mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=gated):
            worker = threading.Thread(target=lambda: results.append(
                self.openc.refresh_chatgpt_usage(self.settings, environ=self.environ)))
            worker.start()
            try:
                self.assertTrue(entered.wait(10))
                self.assertEqual(self.chatgpt("another-subject", force=True)["state"], "stored")  # rotation, observed
            finally:
                release.set()
                worker.join(10)
        self.assertEqual(results, ["unbound"])
        current = int(time.time())
        new = self.marker(current)
        self.assertNotEqual(new, old)
        self.assertEqual(self.hints(current, marker=new), {})
        self.assertEqual(self.hints(current, marker=old), {})
        self.assertIsNone(self.usage()["ranking"])  # the old login's start record holds no reading
        self.assertTrue(self.due(current))  # the new binding owes its own read
        self.assert_lock_free()

    def test_a_logout_or_rotation_invalidates_stored_hints(self):
        self.chatgpt()
        self.assertEqual(self.read(self.now), "stored")
        marker = self.marker(self.now)
        self.assertIn("7d", self.hints(self.now, marker=marker))
        self.chatgpt(value=dict(type="api", key="CREDENTIAL-SENTINEL"), force=True)  # logout to an API key
        self.assertEqual(self.observations.LocalSource(self.settings).ranking_meters(
            dict(self.gpt_route, account_marker=marker), self.now), {})
        self.chatgpt(force=True)  # the same subject again, but continuity ended: a new generation
        self.assertEqual(self.hints(self.now), {})
        self.assertTrue(self.due(self.now))

    def test_go_shaped_fields_in_a_chatgpt_record_yield_no_hints(self):
        self.chatgpt()
        record = self.openc._account(self.settings, "chatgpt", self.now)
        meter = lambda left, duration: dict(used_percent=20, earliest=self.now, latest=self.now,  # noqa: E731
                                            reset_at=self.now + left, duration=duration, discrete=True)
        batch = dict(earliest=self.now, latest=self.now, meters={
            "5h": meter(3600, 18_000), "7d": meter(86400, 604_800), "monthly": meter(10 * 86400, None)})
        self.openc._transition(self.settings, "chatgpt", lambda part: dict(
            account=dict(part["account"], go_usage=True),
            go_quota=dict(key=record["key"], generation=record["generation"], meters={}, ranking=batch)))
        self.assertIsNotNone(self.openc.billing_fact(self.settings, self.gpt_route, self.now))
        self.assertEqual(self.hints(self.now), {})  # Go's decoder never reads a ChatGPT record
        self.openc._transition(self.settings, "chatgpt", lambda part: dict(chatgpt_usage=dict(
            key=record["key"], generation=record["generation"], started=self.now, finished=self.now, ok=True,
            reset=self.now + 3600, ranking=batch)))
        self.assertEqual(sorted(self.hints(self.now)), ["5h", "7d"])  # and ChatGPT's own keeps no Go-only window

    def test_chatgpt_shaped_fields_in_a_go_record_yield_no_hints(self):
        opencode = ReaderTest.opencode
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(opencode(self, "go", usage={})["state"], "stored")
        record = self.openc._account(self.settings, "go", self.now)
        batch = dict(earliest=self.now, latest=self.now, meters=self.meters(self.now))
        self.openc._transition(self.settings, "go", lambda part: dict(chatgpt_usage=dict(
            key=record["key"], generation=record["generation"], started=self.now, finished=self.now, ok=True,
            reset=self.now + 3600, ranking=batch)))
        self.assertEqual(self.hints(self.now, route=self.go_route), {})

    def test_corrupt_usage_state_is_dropped_alone(self):
        self.chatgpt()
        record = self.openc._account(self.settings, "chatgpt", self.now)
        good = codex_meter(self.now, 90, 7200, self.WEEK)
        base = dict(key=record["key"], generation=record["generation"], started=self.now, finished=self.now, ok=True,
                    reset=self.now + 7200, ranking=dict(earliest=self.now, latest=self.now, meters={"7d": good}))
        mixed = dict(earliest=self.now, latest=self.now, meters={
            "7d": good, "5h": dict(good, used_percent="bad"), "monthly": good, "family:x": good, "duration:0": good,
            "duration:1209600": codex_meter(self.now, 50, 10 * 86400, 1_209_600, discrete=False),
            "duration:86400": dict(good, earliest=self.now - 5)})  # outside its batch's interval
        for label, usage, expected in (
                ("valid", base, ["7d"]), ("other key", dict(base, key="0" * 32), []),
                ("other generation", dict(base, generation="0" * 32), []), ("list", [1], []),
                ("deep", dict(base, ranking=deep(700)), []),
                ("bad batch", dict(base, ranking=dict(earliest=self.now, latest=self.now, meters=[good])), []),
                ("mixed", dict(base, ranking=mixed), ["7d", "duration:1209600"])):
            with self.subTest(label=label):
                self.openc._transition(self.settings, "chatgpt", lambda part: dict(chatgpt_usage=usage))
                self.assertEqual(sorted(self.hints(self.now)), expected)
                self.assertIsNotNone(self.openc.billing_fact(self.settings, self.gpt_route, self.now))

    def test_an_unstorable_chatgpt_hint_cannot_block_a_go_account_transition(self):
        self.chatgpt()
        self.assertEqual(self.read(self.now), "stored")
        store = self.openc._store(self.settings)
        before = strict(store)["chatgpt"]
        pause = {"weekly": go_meter(self.now + 86400, 100, "rate-limited")}

        def go(**options):
            with mock.patch("time.time", return_value=self.now):
                return ReaderTest.opencode(self, "go", usage=pause, **options)["state"]
        unstorable(store, lambda value, token: value["chatgpt"]["chatgpt_usage"]["ranking"]["meters"]["7d"].update(
            used_percent=token))
        self.assertEqual(go(), "stored")  # the other family's account and pause are still written
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now), "quota_exhausted")
        after = strict(store)["chatgpt"]
        self.assertEqual((after["account"], after["identity"]), (before["account"], before["identity"]))
        self.assertIsNone(after["chatgpt_usage"]["ranking"])  # only the batch that cannot be stored is gone
        self.assertEqual({name: value for name, value in after["chatgpt_usage"].items() if name != "ranking"},
                         {name: value for name, value in before["chatgpt_usage"].items() if name != "ranking"})
        self.assertEqual(self.hints(self.now), {})  # unknown: never a repaired reading with invented headroom
        self.assertFalse(self.due(self.now))  # and the read's own spacing still stands
        unstorable(store, lambda value, token: value["chatgpt"]["chatgpt_usage"].update(reset=token))
        self.assertEqual(go(force=True), "stored")
        after = strict(store)["chatgpt"]
        self.assertEqual((after["account"], after["identity"]), (before["account"], before["identity"]))
        self.assertIsNotNone(self.openc.billing_fact(self.settings, self.gpt_route, self.now))
        self.assertEqual(self.hints(self.now), {})
        self.assertFalse(self.due(self.now))  # corrupt reset does not erase the attempt's timing

    def test_an_unrelated_account_write_preserves_a_failed_read_cooldown_when_its_reset_is_corrupt(self):
        self.chatgpt()
        finished = self.now + 2
        self.assertEqual(self.read(self.now, {}, finished=finished), "failed")
        store = self.openc._store(self.settings)
        unstorable(store, lambda value, token: value["chatgpt"]["chatgpt_usage"].update(reset=token))

        at = finished + 1
        self.assertFalse(self.due(at))
        with mock.patch("time.time", return_value=at):
            self.assertEqual(ReaderTest.opencode(self, "go", usage={})["state"], "stored")
        self.assertEqual(self.read(at), "not_due")
        self.assertEqual(self.reads, 1)  # only the original failed read entered Codex
        self.assertEqual(self.hints(at), {})
        self.assertEqual(self.chatgpt(force=True, at=self.now + 400)["state"], "stored")
        self.assertFalse(self.due(finished + 899))
        self.assertTrue(self.due(finished + 900))

    def test_an_unstorable_chatgpt_hint_does_not_stop_its_own_next_read(self):
        self.chatgpt()
        self.assertEqual(self.read(self.now, self.meters(self.now, five=(40, 30))), "stored")
        store = self.openc._store(self.settings)
        unstorable(store, lambda value, token: value["chatgpt"]["chatgpt_usage"]["ranking"]["meters"]["7d"].update(
            used_percent=token))
        self.assertEqual(self.hints(self.now + 59), {})  # read as stored, the spoiled meter is dropped alone
        later = self.now + 60  # the 5-hour reset passed: the next read is due, and its start record must be storable
        self.assertEqual(self.read(later, self.meters(later, weekly=(70, 7200))), "stored")
        self.assertEqual(self.hints(later)["7d"]["used_percent"], 70)
        self.assertEqual(strict(store)["chatgpt"]["chatgpt_usage"]["ok"], True)

    def test_an_unstorable_go_hint_is_dropped_and_the_confirmed_go_pause_survives(self):
        with mock.patch("time.time", return_value=self.now):
            self.assertEqual(ReaderTest.opencode(self, "go", usage={
                "weekly": go_meter(self.now + 86400, 100, "rate-limited")})["state"], "stored")
        store = self.openc._store(self.settings)
        before = strict(store)["go"]
        self.assertEqual(before["go_quota"]["ranking"]["meters"]["7d"]["used_percent"], 100)
        unstorable(store, lambda value, token: value["go"]["go_quota"]["ranking"]["meters"]["7d"].update(
            used_percent=token))
        self.assertEqual(self.chatgpt()["state"], "stored")  # another family's account is still recorded
        self.assertIsNotNone(self.openc.billing_fact(self.settings, self.gpt_route, self.now))
        after = strict(store)["go"]
        self.assertEqual((after["account"], after["identity"]), (before["account"], before["identity"]))
        self.assertEqual(after["go_quota"]["meters"], before["go_quota"]["meters"])  # the confirmed pause, untouched
        self.assertIsNone(after["go_quota"]["ranking"])
        self.assertEqual(self.openc.quota_problem(self.settings, self.go_route, self.now), "quota_exhausted")
        self.assertEqual(self.hints(self.now, route=self.go_route), {})

    def test_a_healthy_hint_leaves_an_active_pause_unchanged(self):
        self.chatgpt()
        limit = importlib.import_module("runtime.plans.chatgpt.limit")
        state = self.settings.parent
        limit.mark(state, self.now, reader=lambda **kw: self.now + 7200)
        before = (state / limit.FILE).read_bytes()
        self.assertEqual(self.read(self.now, self.meters(self.now, weekly=(0, 7200), five=(0, 3600))), "stored")
        self.assertEqual((state / limit.FILE).read_bytes(), before)
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, self.now), "quota_exhausted")
        self.assertEqual(self.openc.quota_retry_after(self.settings, self.gpt_route, self.now), 7200)
        kept, excluded = self.observations.eligible([self.gpt_route], self.observations.LocalSource(self.settings),
                                                    self.now)
        self.assertEqual((kept, excluded), ([], [dict(route=self.gpt_route["route"], reason="quota_exhausted")]))


    def test_refresh_refuses_relative_or_unsafe_state_without_a_read(self):
        self.chatgpt()
        link = self.root / "link"
        link.symlink_to(self.settings.parent)
        with mock.patch.object(self.openc.codex_reset, "read_windows",
                               side_effect=AssertionError("no read")) as reader:
            for path in (Path("state/router.json"), "state/router.json", link / "router.json", None):
                with self.subTest(path=path):
                    self.assertEqual(self.openc.refresh_chatgpt_usage(path, environ=self.environ), "failed")
            self.openc._store(self.settings).chmod(0o644)
            self.assertEqual(self.openc.refresh_chatgpt_usage(self.settings, environ=self.environ), "failed")
            self.assertFalse(self.due(self.now))
        reader.assert_not_called()

    def selection(self, at, *, models=None, codex=None):
        """One ordinary pick at `at` through the real local source; the cached accounts are never reacquired."""
        selector_tests = importlib.import_module("tests.runtime.test_selector")
        selector = importlib.import_module("runtime.selection.selector")

        class Local(self.observations.LocalSource):
            def acquire_billing(self, routes, now):
                return None
        models = models or [selector_tests.model("claude-agent", "claude-sonnet-5-5"),
                            selector_tests.model("openai", "gpt-6-2-sol")]
        request = dict(v=2, work_kind="review", task=dict(selector_tests.TASK), models=models)
        with mock.patch("time.time", return_value=at), \
                mock.patch.object(self.openc.codex_reset, "read_windows", return_value=codex,
                                  side_effect=AssertionError("no read") if codex is None else None), \
                mock.patch.object(self.openc.codex_reset, "_exchange", side_effect=AssertionError("no exchange")):
            answer = selector.select(request, state_dir=self.settings.parent, source=Local(self.settings),
                                     fetch=selector_tests.Fetch(selector_tests.balance_body(
                                         extra=[("openai/gpt-6-2-terra", 60, 3, 20, 78)])), now=at)
        self.assertEqual(answer["state"], "selected", answer)
        for field in ("admission", "reservation", "spend_permit"):
            self.assertIs(answer[field], False)
        self.assertNotIn("used_percent", json.dumps(answer))
        return answer

    def accounts(self, at):
        """Proved Claude and ChatGPT accounts at `at`; Claude's weekly reading scores 1.4."""
        self.data["initialize"]["models"] = [dict(value="claude-sonnet-5-5", resolvedModel="claude-sonnet-5-5",
                                                  supportsEffort=False)]
        self.data["usage"]["rate_limits"].update(five_hour=dict(utilization=0, resets_at=iso(at + 5 * 3600)),
                                                 seven_day=dict(utilization=40, resets_at=iso(at + 72 * 3600)))
        self.write(self.data)
        with mock.patch("time.time", return_value=at):
            self.assertEqual(self.native.refresh(self.settings, command=self.command, environ=self.environ,
                                                 need=(), force=True)["state"], "stored")
            self.assertEqual(ReaderTest.opencode(self, force=True)["state"], "stored")
        self.assertEqual(self.chatgpt(force=True, at=at)["state"], "stored")

    def test_selection_follows_the_bound_hint_and_asks_for_a_read_only_when_one_is_due(self):
        claude, gpt = "opencode-claude-subscription:claude-sonnet-5-5", "opencode-chatgpt-subscription:gpt-6-2-sol"
        self.accounts(self.now)
        model = importlib.import_module("tests.runtime.test_selector").model
        aliases = self.selection(self.now, models=[model("openai", "gpt-6-2-sol"), model("openai", "gpt-6-2-terra")])
        self.assertNotIn("usage_refresh", aliases)  # one login's aliases only: nothing to compare, so no read
        first = self.selection(self.now)  # no ChatGPT hint: its slot is unknown, and a read is due
        self.assertEqual((first["route"]["route"], first.get("usage_refresh")), (claude, ["chatgpt"]))
        self.assertEqual(self.read(self.now, self.meters(self.now)), "stored")  # weekly 90% with two hours left: 8.4
        hinted = self.selection(self.now)
        self.assertEqual(hinted["route"]["route"], gpt)
        self.assertNotIn("usage_refresh", hinted)  # fresh: no read is due
        later = self.now + 7200  # the weekly window reset and was not reread: unknown again, never an imputed zero
        self.accounts(later)
        unread = self.selection(later)
        self.assertEqual((unread["route"]["route"], unread.get("usage_refresh")), (claude, ["chatgpt"]))
        self.assertEqual(self.read(later, self.meters(later, weekly=(0, self.WEEK), five=(0, self.FIVE))), "stored")
        reset = self.selection(later)  # a fresh reset scores 1.0: Claude's expiring quota keeps first place
        self.assertEqual(reset["route"]["route"], claude)
        self.assertNotIn("usage_refresh", reset)
        self.assertEqual(self.chatgpt("another-subject", force=True, at=later)["state"], "stored")
        rotated = self.selection(later)  # the hint belonged to the previous login
        self.assertEqual((rotated["route"]["route"], rotated.get("usage_refresh")), (claude, ["chatgpt"]))


class ClaudeLimitCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)

    def run_cli(self, raw, state=None, cwd=None):
        done = subprocess.run([sys.executable, "-B", str(SCRIPT), "--state-dir", str(state or self.state),
                               "--claude-limit"], input=raw, capture_output=True, timeout=60,
                              cwd=cwd or self.root, env=dict(os.environ, VCW_TEST_HOME=str(self.root)))
        return done.stdout

    def test_valid_request_without_a_binding_answers_only_the_state(self):
        request = json.dumps(dict(reset_at=int(time.time()) + 3600)).encode()
        self.assertEqual(self.run_cli(request), b'{"state":"skipped"}\n')

    def test_malformed_requests_answer_failed_only(self):
        for raw in (b"not json", b'{"reset_at": "3600"}', b'{"reset_at": true}', b'{"reset_at": 1.5}', b"{}", b"[1]",
                    b'{"reset_at": 1, "extra": 1}', b"x" * 65537):
            with self.subTest(raw=raw[:24]):
                self.assertEqual(self.run_cli(raw), b'{"state":"failed"}\n')

    def test_only_a_genuinely_absent_state_directory_skips(self):
        request = json.dumps(dict(reset_at=int(time.time()) + 3600)).encode()
        link = self.root / "link"
        link.symlink_to(self.state)
        self.assertEqual(self.run_cli(request, state=link), b'{"state":"failed"}\n')
        missing = self.root / "missing"
        self.assertEqual(self.run_cli(request, state=missing), b'{"state":"skipped"}\n')
        self.assertFalse(missing.exists())
        for unsafe in (link / "absent", self.state / ".." / "missing", Path("absent")):
            self.assertEqual(self.run_cli(request, state=unsafe), b'{"state":"failed"}\n')
        self.assertEqual(self.run_cli(request, state=Path("state"), cwd=self.root), b'{"state":"failed"}\n')
        (self.state / "claude-account.json").write_text(json.dumps(dict(version=2)))
        self.assertEqual(self.run_cli(request), b'{"state":"failed"}\n')


if __name__ == "__main__":
    unittest.main()
