# Quota pause standard implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every plan pause a route from a usage reading at 100%, lengthen a pause from a later reading, and release early only on newer proof; bring ChatGPT into line.

**Architecture:** The rules become a conformance test that runs each plan's real adapter. Claude, Go and Antigravity already pass it. ChatGPT gains one pure function in its limit module that writes the existing pause record from a complete Codex batch, two call sites in the account module, and a selector change so a fallback pause also asks for the due background read.

**Tech Stack:** Python 3.11+ standard library, `unittest`.

**Spec:** [Quota pause standard for every plan](../specs/2026-12-22-quota-pause-standard-design.md)

**Affected:** `python3 -B -m unittest <dotted test modules>`, as each task lists.

**Full gate:** `ci` — `Check / test (ubuntu-latest, Python 3.11)` and `Check / test (ubuntu-latest, Python 3.x)`. Duration unknown. Node tests stop a hung test after 120 seconds; Python tests have no per-test timeout. Full command, for a local run through the queue:

```sh
python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js" && python3 -B scripts/package.py --output dist && python3 -B scripts/validate.py --root dist
```

## Global Constraints

- No polling, timer or retry. No wait for a usage read inside a pick. No new live call in the limit-mark worker.
- No new shipped file: `package.json` `files` and `scripts/manifest.py` stay unchanged.
- A reading starts a ChatGPT pause only from a fresh `5h` or `7d` window with `used_percent == 100`, `discrete is True`, the verified duration and a reset in the future. `usage_balance.fresh_meter` already bounds that reset to the window's length plus 60 seconds, which is inside the spec's eight-day bound (`MAX_PAUSE`), so no second bound check is added.
- The fallback stays `storage.QUOTA_FALLBACK_SECONDS` (14,400). No reading shortens an active pause.
- Early release stays with `limit.revised_end`. Do not add a second release rule.
- Ranking is unchanged. `README.md` is unchanged.
- Docs and comments speak in levels and facts, never model names.
- Run `python3 -B scripts/validate.py` before each commit, then the task's affected tests.
- Synthetic clocks, homes and fake commands only. No inference, no real Codex or OpenCode call.

## Execution Strategy

`superpowers:executing-plans`, in this session, tasks in order. Task 2 calls the function Task 1 defines and Task 3 deletes a method Task 2's tests no longer use, so nothing overlaps usefully. After Task 3, one fresh reviewer checks the whole branch for behavior and security, as `AGENTS.md` requires.

## Review Focus

1. A reading at 100% that arrives after an early release must pause again: compare against the effective deadline (the revision), not the raw `until`. Test in Task 1.
2. A batch with a stale, missing or time-mismatched meter must start no pause. Test in Task 1.
3. A full window of an unverified length (`duration:<n>`), or with a reset later than its own length allows, must start no pause. Test in Task 1.
4. A limit store that cannot be written must not turn a successful usage read into `failed`. Test in Task 2.
5. An OpenCode account rotation must not release a reading-started pause. Test in Task 2.

---

### Task 1: The standard as a conformance test, and ChatGPT's pause from a reading

**Files:**
- Modify: `runtime/plans/chatgpt/limit.py` (203 lines)
- Modify: `tests/runtime/test_quota_cooldown.py` (46 lines)
- Modify: `tests/runtime/test_chatgpt_limit.py` (461 lines)
- Modify: `docs/development.md`

**Interfaces:**
- Produces: `limit.from_reading(state_dir: Path, binding: tuple[str, str], batch: dict | None, now: int) -> dict | None`. `batch` is a stored quota batch `{earliest, latest, meters}`. Returns the record it wrote, or `None` when it wrote nothing.

- [ ] **Step 1: Add the conformance tests to `tests/runtime/test_quota_cooldown.py`**

Add `import time`, import `stamp` beside `usage` and `window` from `tests.runtime.test_claude_quota`, add these module-level helpers, and add the methods below inside `QuotaCooldownTest`. A "newer" reading is 120 seconds later: Claude backdates a reading's start by its 60-second usage cache.

```python
NOW, DAY = 1_800_000_000, 86_400
BINDING = ("a" * 32, "b" * 32)
ACCOUNT = dict(key=BINDING[0], generation=BINDING[1])
EXEMPT = {"opencode-google-subscription": "no usage reading exists"}


class Plans:
    """Each plan's real adapter as `read(at, percent, reset, previous)` and `blocked(state, at)`."""
    def __init__(self, state):
        self.state = state

    def claude(self, at, percent, reset, previous=None):
        answer = usage(seven=window(percent, stamp(reset) if reset else None))
        return claude.merge(previous or {}, claude.evidence(answer, [], started=at, received=at), now=at)

    def go(self, at, percent, reset, previous=None):
        meter = dict(status="rate-limited" if percent == 100 else "ok", percent=percent)
        if reset:
            meter["resetsAt"] = stamp(reset)
        with mock.patch("time.time", return_value=at):
            reading = go.sample("unused", 0, reader=lambda *_: dict(usage=dict(weekly=meter)))
        return go.merge(previous or {}, reading, at, strictly_newer=True)

    def antigravity(self, at, percent, reset, previous=None):
        bucket = dict(id="3p-weekly", window="weekly", remaining_fraction=(100 - percent) / 100)
        if reset:
            bucket["reset_time"] = stamp(reset)
        answer = dict(status="SUCCESS", usage=dict(total_tokens=0),
                      command=dict(name="usage", data=dict(groups=[dict(buckets=[bucket])])))
        _, meters, exhausted, _ = agy.parse_usage(answer, at, at)
        return {agy.FIELD: agy.usage_record(ACCOUNT, started=at, finished=at, meters=meters, exhausted=exhausted,
                                            previous=previous[agy.FIELD] if previous else None)}

    def chatgpt(self, at, percent, reset, previous=None):
        if reset is None:  # ChatGPT's fallback starts from its limit event, not from a reading
            chatgpt.record(self.state, at, at * 1000, "2" * 32)
            return self.state
        meter = dict(used_percent=percent, earliest=at, latest=at, reset_at=reset, duration=7 * DAY, discrete=True)
        batch = dict(earliest=at, latest=at, meters={"7d": meter})
        with mock.patch("time.time", return_value=at):
            if chatgpt.from_reading(self.state, BINDING, batch, at) is None and percent < 100:
                original = chatgpt._valid(self.state, at)
                chatgpt.apply(self.state, original, BINDING, batch["meters"], at, time.monotonic() + 5)
        return self.state

    BLOCKED = {
        "opencode-claude-subscription": ("claude", lambda s, at: claude.remaining(s, "example", [], now=at) is not None),
        "opencode-go-subscription": ("go", lambda s, at: bool(go.active(s, at))),
        "agy-acp-subscription": ("antigravity", lambda s, at: agy.gate(
            s, ACCOUNT, dict(model_id="claude-example"), at)[0] == "quota_exhausted"),
        "opencode-chatgpt-subscription": ("chatgpt", lambda s, at: chatgpt.remaining(s, at, binding=BINDING) is not None),
    }
```

```python
    def for_each_plan(self, check):
        """Run `check(read, blocked)` per conforming path, each in a fresh state folder. Every configured path
        conforms or is exempt by name."""
        paths = [rule["path"] for rule in routing_paths.load_rules()["paths"]]
        self.assertCountEqual(paths, [*Plans.BLOCKED, *EXEMPT])
        for path, (name, blocked) in Plans.BLOCKED.items():
            with self.subTest(path=path), tempfile.TemporaryDirectory() as root:
                check(getattr(Plans(Path(root).resolve()), name), blocked)

    def test_a_full_reading_pauses_each_plan_until_its_reset(self):
        def check(read, blocked):
            state = read(NOW, 100, NOW + DAY)
            self.assertTrue(blocked(state, NOW + DAY - 1))
            self.assertFalse(blocked(state, NOW + DAY))
        self.for_each_plan(check)

    def test_only_a_newer_reading_releases_each_plan_early(self):
        def check(read, blocked):
            state = read(NOW, 100, NOW + DAY)
            self.assertTrue(blocked(read(NOW, 10, NOW + DAY, state), NOW + 120))  # same time: proves nothing
            self.assertFalse(blocked(read(NOW + 120, 10, NOW + DAY, state), NOW + 120))
        self.for_each_plan(check)

    def test_a_later_full_reading_lengthens_a_fallback_pause(self):
        def check(read, blocked):
            state = read(NOW, 100, None)
            self.assertFalse(blocked(state, NOW + 14_400))
            longer = read(NOW + 120, 100, NOW + 2 * DAY, state)
            self.assertTrue(blocked(longer, NOW + 2 * DAY - 1))
            self.assertFalse(blocked(longer, NOW + 2 * DAY))
        self.for_each_plan(check)

    def test_a_shorter_full_reading_never_shortens_a_fallback_pause(self):
        def check(read, blocked):
            shorter = read(NOW + 120, 100, NOW + 3600, read(NOW, 100, None))
            self.assertTrue(blocked(shorter, NOW + 14_399))
        self.for_each_plan(check)
```

The ChatGPT same-time case relies on `apply` refusing a batch that did not start after the pause's evidence.

- [ ] **Step 2: Run them and confirm only ChatGPT fails**

Run: `python3 -B -m unittest tests.runtime.test_quota_cooldown`
Expected: the four new tests FAIL on the `opencode-chatgpt-subscription` subtest with `AttributeError: ... has no attribute 'from_reading'`; the Claude, Go and Antigravity subtests pass; `test_each_path_expires_at_four_hours` passes. If another plan's subtest fails, stop and report it: the spec says that plan is fixed in this change, and the fix needs its own task.

- [ ] **Step 3: Add unit tests for `from_reading` to `ChatgptLimitTest` in `tests/runtime/test_chatgpt_limit.py`**

```python
    BINDING = ("a" * 32, "b" * 32)

    def batch(self, at, **windows):
        """A stored quota batch read at `at`: `week=(used, left)`, `five=(used, left)`."""
        length = dict(week=("7d", 604_800), five=("5h", 18_000))
        meters = {length[name][0]: dict(used_percent=used, earliest=at, latest=at, reset_at=at + left,
                                        duration=length[name][1], discrete=True)
                  for name, (used, left) in windows.items()}
        return dict(earliest=at, latest=at, meters=meters)

    def test_a_full_window_starts_a_codex_pause_until_the_latest_full_reset(self):
        record = chatgpt_limit.from_reading(self.state, self.BINDING, self.batch(NOW, week=(100, 86_400), five=(100, 3600)), NOW)
        self.assertEqual((record["source"], record["until"], record["binding"]), ("codex", NOW + 86_400, list(self.BINDING)))
        self.assertEqual(record["reference"]["window"], "7d")
        self.assertEqual(record["reference"]["siblings"], ["5h"])
        self.assertEqual(chatgpt_limit.remaining(self.state, NOW, binding=self.BINDING), 86_400)
        self.assertEqual(stat.S_IMODE((self.state / chatgpt_limit.FILE).stat().st_mode), 0o600)

    def test_a_reading_without_a_usable_full_window_starts_nothing(self):
        stale = self.batch(NOW - 900, week=(100, 86_400))
        mismatched = self.batch(NOW, week=(100, 86_400), five=(40, 3600))
        mismatched["meters"]["5h"]["earliest"] = NOW - 1
        unverified = self.batch(NOW, week=(100, 86_400))
        unverified["meters"]["duration:1209600"] = dict(unverified["meters"].pop("7d"), duration=1_209_600, discrete=False)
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
            released = chatgpt_limit.apply(self.state, first, self.BINDING, healthy["meters"], at, time.monotonic() + 5)
        self.assertIsNotNone(released)
        self.assertIsNone(chatgpt_limit.remaining(self.state, at, binding=self.BINDING))
        later = at + 120
        again = chatgpt_limit.from_reading(self.state, self.BINDING, self.batch(later, week=(100, 86_160)), later)
        self.assertEqual(again["until"], NOW + 86_400)
        self.assertEqual(chatgpt_limit.remaining(self.state, later, binding=self.BINDING), 86_160)
```

- [ ] **Step 4: Run them and confirm they fail**

Run: `python3 -B -m unittest tests.runtime.test_chatgpt_limit.ChatgptLimitTest`
Expected: the four new tests FAIL with `AttributeError` on `from_reading`.

- [ ] **Step 5: Implement `from_reading` in `runtime/plans/chatgpt/limit.py`**

Add `import secrets`. Extend the module docstring's first sentence to say a pause also starts from a complete Codex reading that shows a full window. The comparison against the effective deadline and the watermark rule are the parts the tests do not fully determine:

```python
def from_reading(state_dir, binding, batch, now):
    """Start or lengthen the pause from one complete Codex batch with a full window. The record written, or None:
    an incomplete batch, no full verified window, or an active pause that already lasts as long."""
    meters = usage_balance.batch_meters(batch, now=now, keep=lambda key: True)
    if not meters or len(meters) != len(batch['meters']):
        return None
    full = [(meter['reset_at'], window) for window, meter in meters.items()
            if window in usage_balance.LENGTHS and meter['used_percent'] == 100 and meter['discrete'] is True
            and meter['duration'] == usage_balance.LENGTHS[window]]  # fresh: the reset is ahead and bounded
    if not full:
        return None
    end, window = max(full)
    with storage._locked(state_dir / FILE, lock='.chatgpt-limit.lock') as path:
        left = remaining(state_dir, now, binding=binding)  # the effective deadline: a revision may have released it
        if left is not None and now + left >= end:
            return None
        old = _valid(state_dir, now)
        observed = max(batch['latest'] * 1000, old.get('observed_at_ms', 0) if old else 0)
        value = dict(version=1, marked_at=min(batch['latest'], now), until=end, source='codex', observed_at_ms=observed,
                     event_id=secrets.token_hex(16), reference=_reference(window, meters), binding=list(binding))
        storage._write(path, value)
    return value
```

- [ ] **Step 6: Run both test modules and confirm they pass**

Run: `python3 -B -m unittest tests.runtime.test_chatgpt_limit tests.runtime.test_quota_cooldown`
Expected: OK.

- [ ] **Step 7: Update "Quota cooldowns for every plan" in `docs/development.md`**

After the section's first paragraph, add the spec's five rules as a numbered list, in the spec's wording. Replace "Google AI and ChatGPT use their existing limit events." with: "Google AI uses its limit events and has no usage reading. ChatGPT uses its limit event and a complete Codex reading that shows a window at 100%." Replace the sentence that begins "For each new path in `config/routes.json`" with: "For each new path in `config/routes.json`, add a real adapter case to every test in `tests/runtime/test_quota_cooldown.py`, or list the path in `EXEMPT` there with its reason."

- [ ] **Step 8: Validate and commit**

```bash
python3 -B scripts/validate.py
git add -- runtime/plans/chatgpt/limit.py tests/runtime/test_quota_cooldown.py tests/runtime/test_chatgpt_limit.py docs/development.md
git commit -m "pause ChatGPT from a full Codex reading and test the pause standard on every plan"
python3 -B -m unittest tests.runtime.test_chatgpt_limit tests.runtime.test_quota_cooldown
```

---

### Task 2: Apply a stored Codex reading after each background and inline read

**Files:**
- Modify: `runtime/accounts/opencode_account.py` (999 lines, over the 600-line target: wiring only)
- Create: `tests/runtime/test_chatgpt_reading_pause.py` (`tests/runtime/test_readers.py` is 3,929 lines, over the 1,000-line target, so new tests do not go there)
- Modify: `tests/runtime/test_readers.py` (one deletion)
- Modify: `docs/development.md`

**Interfaces:**
- Consumes: `chatgpt_limit.from_reading(state_dir, binding, batch, now)` from Task 1.
- Produces: `opencode_account._pause_from_chatgpt_reading(settings_path) -> None`, which never raises.

- [ ] **Step 1: Write `tests/runtime/test_chatgpt_reading_pause.py`**

Reuse the fixtures by assignment, the way `ChatgptUsageTest` reuses `ReaderTest.setUp`. Do not import the test classes by name: `unittest` discovery would run them twice.

```python
"""A ChatGPT pause that starts from, or is lengthened by, a stored Codex reading, through the real entry points."""
import json
import unittest
from unittest import mock

from tests.runtime import test_readers

Base = test_readers.ChatgptUsageTest


class ChatgptReadingPauseTest(unittest.TestCase):
    setUp, write = test_readers.ReaderTest.setUp, test_readers.ReaderTest.write
    WEEK, FIVE = Base.WEEK, Base.FIVE
    chatgpt, gpt_route, meters, marker = Base.chatgpt, Base.gpt_route, Base.meters, Base.marker
    mark_quota, recheck_quota = Base.mark_quota, Base.recheck_quota

    def background(self, at, meters):
        self.chatgpt(force=True, at=at)  # the account proof stays current, as billing keeps it
        with mock.patch("time.time", return_value=at), mock.patch.object(
                self.openc.codex_reset, "read_windows", return_value=(meters, meters or None)) as reader:
            return self.openc.background_chatgpt_usage(self.settings, environ=self.environ), reader.call_count

    def pause(self):
        return json.loads((self.settings.parent / "chatgpt-limit.json").read_text())

    def left(self, at):
        return self.openc.quota_retry_after(self.settings, self.gpt_route, at)

    def test_a_full_background_reading_pauses_the_route_until_its_reset(self):
        start = self.now
        self.assertEqual(self.background(start, self.meters(start, weekly=(100, 518_400), five=None)), ("stored", 1))
        self.assertEqual(self.pause()["source"], "codex")
        self.assertEqual(self.left(start), 518_400)
        kept, excluded = self.observations.eligible([self.gpt_route], self.observations.LocalSource(self.settings), start)
        self.assertEqual((kept, excluded), ([], [dict(route=self.gpt_route["route"], reason="quota_exhausted")]))

    def test_a_newer_reading_releases_a_reading_started_pause_early(self):
        start = self.now
        self.background(start, self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60
        self.assertEqual(self.recheck_quota(at, self.meters(at, weekly=(100, 518_340), five=None)), (False, 1))
        self.assertEqual(self.left(at), 518_340)
        at += 900  # a success allows the next background read 900 seconds after its start
        self.assertEqual(self.background(at, self.meters(at, weekly=(0, self.WEEK), five=None)), ("stored", 1))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.gpt_route, at))

    def test_a_full_reading_turns_a_fallback_pause_into_a_codex_pause(self):
        self.chatgpt()
        start = self.now
        self.assertEqual(self.mark_quota(start, "1")["source"], "fallback")
        at = start + 900  # the failed Codex read has cooled down
        self.assertEqual(self.background(at, self.meters(at, weekly=None, five=(100, 3600))), ("stored", 1))
        self.assertEqual((self.pause()["source"], self.left(at)), ("fallback", 13_500))  # shorter: the fallback stays
        at += 900
        self.assertEqual(self.background(at, self.meters(at, weekly=(100, 518_400), five=None)), ("stored", 1))
        self.assertEqual((self.pause()["source"], self.left(at)), ("codex", 518_400))

    def test_an_inline_recheck_lengthens_a_pause_to_a_later_full_window(self):
        self.chatgpt()
        start = self.now
        self.assertEqual(self.mark_quota(start, "1", self.meters(start, weekly=None, five=(100, 7200)))["until"], start + 7200)
        at = start + 60
        both = self.meters(at, weekly=(100, 518_340), five=(100, 7140))
        self.assertEqual(self.recheck_quota(at, both), (False, 1))
        self.assertEqual(self.left(at), 518_340)

    def test_an_unwritable_limit_store_leaves_the_read_stored(self):
        start = self.now
        with mock.patch.object(self.openc.chatgpt_limit, "from_reading", side_effect=OSError):
            self.assertEqual(self.background(start, self.meters(start, weekly=(100, 518_400), five=None)), ("stored", 1))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.gpt_route, start))

    def test_an_account_rotation_keeps_a_reading_started_pause(self):
        start = self.now
        self.background(start, self.meters(start, weekly=(100, 518_400), five=None))
        self.chatgpt(sub="another-invented-subject", force=True, at=start + 2)
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, start + 2), "quota_exhausted")
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `python3 -B -m unittest tests.runtime.test_chatgpt_reading_pause`
Expected: FAIL. The first, third and fourth tests find no pause or an unchanged one; the unwritable-store and rotation tests may already pass or fail for the same reason. If a fixture attribute is missing, add the assignment beside the others; do not copy fixture bodies.

- [ ] **Step 3: Add `_pause_from_chatgpt_reading(settings_path)` to `runtime/accounts/opencode_account.py`, after `_apply_chatgpt_snapshot`**

It reads the account store once (`_part`, `_billable`, `_usage`), and when the usage record is bound to the current billable account and has `ok is True`, calls `chatgpt_limit.from_reading(Path(settings_path).parent, (account['key'], account['generation']), usage.get('quota'), now)` with `now = int(time.time())`. It catches `(OSError, ValueError, TypeError, LookupError, RecursionError)` and returns `None`: the reading stays a ranking hint and the next read tries again.

- [ ] **Step 4: Call it from the two readers**

- `background_chatgpt_usage`: when `state == 'stored'`, after the existing release attempt (outside its `try`), call `_pause_from_chatgpt_reading(settings_path)`.
- `recheck_chatgpt_limit`: for the final `_apply_chatgpt_snapshot` (the one after `refresh_chatgpt_usage` returned `'stored'`), keep its result as the return value, and when it is `None` call `_pause_from_chatgpt_reading(settings_path)` first.

Do not call it from `refresh_chatgpt_usage` or `record_chatgpt_limit`: the mark path's own `apply(floor=...)` must see the untouched failure record.

- [ ] **Step 5: Delete `test_a_full_hint_creates_no_pause` from `tests/runtime/test_readers.py`**

Its claim is the rule this change reverses. The first test in the new file covers the new behavior.

- [ ] **Step 6: Run the affected tests and confirm they pass**

Run: `python3 -B -m unittest tests.runtime.test_chatgpt_reading_pause tests.runtime.test_readers tests.runtime.test_chatgpt_limit tests.runtime.test_select_cli`
Expected: OK. An existing test that fails here stored a full batch through a background or inline read and assumed no pause: report it before changing it.

- [ ] **Step 7: Update `docs/development.md`**

- In "Accepted limits, not guarantees": replace "With different accounts a pick can be misordered; it cannot be paused or authorized by a hint." with "With different accounts a pick can be misordered, and a reading at 100% can pause ChatGPT until a newer reading drops below 100%. A hint never authorizes a pick."
- Replace the "Proxy." item's second sentence with: "It cannot see an app-specific cap. OpenCode's own limit error and a complete Codex reading at 100% are the two sources of a ChatGPT pause."
- In "On-demand ChatGPT cooldown recheck", add after the first paragraph: "A stored complete Codex batch with a `5h` or `7d` window at 100% starts a Codex-sourced pause until that window's reset, or lengthens an active pause, after each background read and each inline recheck that released nothing. It never shortens a pause."

- [ ] **Step 8: Validate and commit**

```bash
python3 -B scripts/validate.py
git add -- runtime/accounts/opencode_account.py tests/runtime/test_chatgpt_reading_pause.py tests/runtime/test_readers.py docs/development.md
git commit -m "apply a full Codex reading to the ChatGPT pause after background and inline reads"
python3 -B -m unittest tests.runtime.test_chatgpt_reading_pause tests.runtime.test_readers tests.runtime.test_chatgpt_limit tests.runtime.test_select_cli
```

---

### Task 3: A fallback pause also asks for the due background read

**Files:**
- Modify: `runtime/selection/selector.py` (920 lines, over target: this task removes lines)
- Modify: `runtime/accounts/routing_observations.py` (291 lines)
- Modify: `tests/runtime/test_selector.py` (2,929 lines, over target: edits an existing test, adds none)
- Modify: `tests/runtime/test_readers.py` (deletions only)
- Modify: `docs/development.md`

**Interfaces:**
- Removes: `LocalSource.chatgpt_pause_revisable`. `opencode_account._revisable_chatgpt_pause` stays; the release path still uses it.

- [ ] **Step 1: Change the selector test**

In `tests/runtime/test_selector.py`: remove the `revisable` parameter, attribute and `chatgpt_pause_revisable` method from `DueRecheckFacts`. `grep -n "revisable" tests/runtime/test_selector.py` must then show no other use. In `test_a_paused_chatgpt_route_the_pick_does_not_need_asks_for_a_background_read`, delete the last three lines (the `DueRecheckFacts(revisable=False)` case). The `due=True` subtest now states the rule for every pause: the fake has no way to say the pause is a fallback.

- [ ] **Step 2: Run it and confirm it fails**

Run: `python3 -B -m unittest tests.runtime.test_selector`
Expected: `test_a_paused_chatgpt_route_the_pick_does_not_need_asks_for_a_background_read` FAILS on the `due=True` subtest: `usage_refresh` is missing because the selector still requires `chatgpt_pause_revisable`.

- [ ] **Step 3: Simplify `_paused_usage_refresh` in `runtime/selection/selector.py`**

It asks only `usage_refresh_due` for the first held ChatGPT route. Remove the `chatgpt_pause_revisable` lookup and condition. New docstring: "Whether the usage read of a ChatGPT route this pick held for quota is due. That background read can end the pause when the plan resets early, or give a fallback pause its real reset, even when no pick needs the route. Never changes the pick."

- [ ] **Step 4: Remove the dead method and its assertions**

- Delete `LocalSource.chatgpt_pause_revisable` from `runtime/accounts/routing_observations.py`.
- In `tests/runtime/test_readers.py`: delete the `source = ...` and `chatgpt_pause_revisable` assertion lines in `test_a_limit_marked_during_a_background_read_keeps_its_pause`, and delete `test_a_fallback_pause_asks_for_no_background_read` (Task 2's fallback test replaces it).
- Run `grep -rn chatgpt_pause_revisable runtime scripts tests index.js src`. Expected: no output.

- [ ] **Step 5: Run the affected tests and confirm they pass**

Run: `python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_readers tests.runtime.test_select_cli tests.runtime.test_chatgpt_reading_pause`
Expected: OK.

- [ ] **Step 6: Update `docs/development.md`**

In "On-demand ChatGPT cooldown recheck", replace "A fallback pause, which no Codex batch can revise, asks for nothing." with "A fallback pause asks for it too: no batch can release it, but a batch at 100% gives it the plan's real reset."

- [ ] **Step 7: Validate and commit**

```bash
python3 -B scripts/validate.py
git add -- runtime/selection/selector.py runtime/accounts/routing_observations.py tests/runtime/test_selector.py tests/runtime/test_readers.py docs/development.md
git commit -m "ask for the due ChatGPT usage read under a fallback pause too"
python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_readers tests.runtime.test_select_cli tests.runtime.test_chatgpt_reading_pause
```

## Follow-ups, not in this plan

- `runtime/accounts/opencode_account.py` (999 lines), `runtime/selection/selector.py` (920), `tests/runtime/test_readers.py` (3,929) and `tests/runtime/test_selector.py` (2,929) are over their size targets. Each is a split candidate for a separate, approved change.
- A Go limit-error handler, as the spec lists.

## Execution notes

Decisions taken while executing, where the plan above was wrong:

- **New shipped module.** `scripts/validate.py` rejects a shipped Python module over 1,000 lines, and
  `runtime/accounts/opencode_account.py` is at 999. Task 2's wiring therefore lives in the new
  `runtime/plans/chatgpt/reading_pause.py` (`apply`, `background`, `recheck`), listed in `package.json`,
  `scripts/manifest.py` and `tests/tooling/test_package.py`. `scripts/select.py` and
  `LocalSource.recheck_quota` call it; `opencode_account.py` is unchanged. The "no new shipped file"
  constraint above was the plan's own, not the spec's.
- **Test fixtures.** The new reader test module takes fixtures through a `_fixture(name)` helper. A test
  class bound to a module-level name is discovered and run a second time.
- **Docs.** "Add tests for scope and recovery" stays in "Quota cooldowns for every plan" as its own sentence.
