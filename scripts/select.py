#!/usr/bin/env python3
"""One bounded advisory request. No launch, retry, installation or legacy state."""
import argparse
import json
import os
from pathlib import Path
import secrets
import signal
import sys
import time

# Run as a program, Python puts scripts/ first on the path, where this file would shadow the standard `select`
# module that subprocess needs. Drop that entry only when it is first (python -I omits it), then import from the root.
if sys.path and sys.path[0] and os.path.realpath(sys.path[0]) == os.path.dirname(os.path.realpath(__file__)):
    del sys.path[0]
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runtime.accounts import continuity, opencode_account
from runtime.selection import council, headless
from runtime.plans.antigravity import agy
from runtime.plans.chatgpt import reading_pause
from runtime.plans.google import limit as google_limit
from runtime.selection.selector import check_setup, feedback_submit, refresh, result, select

MAX_BYTES = 65536
_cancelled = False


def interrupted(signum, frame):
    global _cancelled
    _cancelled = True
    # Let native exchanges finish their existing finally-based cleanup.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    raise KeyboardInterrupt


def encode(answer):
    """The answer as compact UTF-8 JSON plus newline. Over the limit, `unmatched` is cut (with `unmatched_more`)
    before anything fails; text UTF-8 cannot carry falls back to ASCII escapes."""
    def dump(value):
        try:
            return (json.dumps(value, separators=(",", ":"), allow_nan=False, ensure_ascii=False) + "\n").encode()
        except UnicodeEncodeError:
            return (json.dumps(value, separators=(",", ":"), allow_nan=False) + "\n").encode()
    data = dump(answer)
    for field in ("unmatched", "unmatched_included"):
        if len(data) <= MAX_BYTES or type(answer) is not dict:
            break
        listed = answer.get(field)
        if type(listed) is not list or not listed:
            continue
        def cut(count):
            value = {key: item for key, item in answer.items() if key != field}
            if count:
                value[field] = listed[:count]
            value[field + "_more"] = answer.get(field + "_more", 0) + len(listed) - count
            return value
        low, high = 0, len(listed) - 1
        while low < high:
            middle = (low + high + 1) // 2
            low, high = (middle, high) if len(dump(cut(middle))) <= MAX_BYTES else (low, middle - 1)
        answer = cut(low)
        data = dump(answer)
    if len(data) > MAX_BYTES:
        raise ValueError()
    return data


def claude_limit(state_dir, raw):
    """The internal probe: `{"reset_at": <epoch seconds>}` in, only the probe's fixed state out."""
    if len(raw) > MAX_BYTES:
        raise ValueError()
    request = json.loads(raw)
    if type(request) is not dict or set(request) != {"reset_at"} or type(request["reset_at"]) is not int:
        raise ValueError()
    return opencode_account.probe_claude_limit(state_dir / "router.json", reset_at=request["reset_at"])


def chatgpt_limit(state_dir, raw):
    if len(raw) > MAX_BYTES or not state_dir.is_absolute():
        raise ValueError()
    now = time.time_ns() // 1_000_000
    request = json.loads(raw) if raw.strip() else None
    if request is None:
        request = dict(observed_at_ms=now, event_id=secrets.token_hex(16))
    if type(request) is not dict or set(request) != {"observed_at_ms", "event_id"} \
            or type(request["observed_at_ms"]) is not int or not 0 < request["observed_at_ms"] <= now \
            or not continuity._hex(request["event_id"]):
        raise ValueError()
    record = opencode_account.record_chatgpt_limit(state_dir / "router.json", **request)
    if record.get("source") not in ("codex", "fallback"):
        raise ValueError()
    return dict(state="marked", until=record["until"], source=record["source"])


def google_request(state_dir, raw, required, optional=()):
    """One strict JSON object: exactly the `required` keys plus any `optional` ones, a positive `observed_at_ms` no
    later than now, and a lowercase hex `event_id`. Any other shape raises, so the caller echoes nothing."""
    if len(raw) > MAX_BYTES or not state_dir.is_absolute():
        raise ValueError()
    request = json.loads(raw)
    if type(request) is not dict or not set(required) <= set(request) <= set(required) | set(optional):
        raise ValueError()
    observed = request["observed_at_ms"]
    if type(observed) is not int or not 0 < observed <= time.time_ns() // 1_000_000 \
            or not continuity._hex(request["event_id"]):
        raise ValueError()
    return request


def google_limit_mark(state_dir, raw):
    """The Google pause mark: `{observed_at_ms, event_id, kind[, retry_after_seconds]}` in, one fixed state out."""
    request = google_request(state_dir, raw, ("observed_at_ms", "event_id", "kind"), ("retry_after_seconds",))
    retry = request.get("retry_after_seconds")
    if request["kind"] not in google_limit.KINDS \
            or retry is not None and (type(retry) is not int or not 0 <= retry <= google_limit.MAX_PAUSE):
        raise ValueError()
    return google_limit.record_for_account(state_dir / "router.json", kind=request["kind"],
                                           observed_at_ms=request["observed_at_ms"], event_id=request["event_id"],
                                           retry_after_seconds=retry)


def google_limit_clear(state_dir, raw):
    """The Google clear: `{observed_at_ms, event_id}` in, one fixed state out."""
    request = google_request(state_dir, raw, ("observed_at_ms", "event_id"))
    return google_limit.clear_for_account(state_dir / "router.json", observed_at_ms=request["observed_at_ms"],
                                          event_id=request["event_id"])


def agy_limit_mark(state_dir, raw):
    """Live ACP quota pause mark: `{observed_at_ms, event_id, group[, retry_after_seconds]}` in, fixed state out."""
    request = google_request(state_dir, raw, ("observed_at_ms", "event_id", "group"), ("retry_after_seconds",))
    retry = request.get("retry_after_seconds")
    if request["group"] not in ("claude", "gemini-pro") \
            or retry is not None and (type(retry) is not int or not 0 < retry <= agy.MAX_PAUSE):
        raise ValueError()
    return agy.record_limit(state_dir / "router.json", group=request["group"],
                            observed_at_ms=request["observed_at_ms"], retry_after_seconds=retry)


USAGE_STATES = ("stored", "busy", "not_due", "unbound", "failed")
USAGE_PLANS = ("chatgpt", "antigravity")  # the order the reads run in
OTHER_MODES = ("check_setup", "allow_fetch", "refresh", "chatgpt_limit", "claude_limit", "council_roster",
               "council_pick", "feedback", "google_limit", "google_limit_clear", "agy_limit", "headless", "metered")


def _members(pairs):
    """A JSON object's members as a dict; a repeated key raises, so a later member never replaces a refused one."""
    found = dict(pairs)
    if len(found) != len(pairs):
        raise ValueError()
    return found


def usage_refresh(args, raw):
    """The internal usage reads: exactly `{"plans": [...]}` in, a nonempty list of distinct plan names, and no other
    mode beside it; only each named plan's fixed state out. One plan's failed read never costs the other's, but once
    the worker is told to stop, no further read starts: each remaining plan answers `failed`."""
    if len(raw) > MAX_BYTES or any(getattr(args, mode) for mode in OTHER_MODES):
        raise ValueError()
    request = json.loads(raw, object_pairs_hook=_members)
    plans = request["plans"] if type(request) is dict and set(request) == {"plans"} else None
    if type(plans) is not list or not plans \
            or not all(type(plan) is str and plan in USAGE_PLANS for plan in plans) or len(set(plans)) != len(plans):
        raise ValueError()
    settings = Path(args.state_dir) / "router.json"
    readers = dict(chatgpt=reading_pause.background, antigravity=agy.refresh)
    states = {}
    for plan in USAGE_PLANS:
        if plan in plans:
            state = "failed"
            if not _cancelled:  # a read that swallowed the stop signal must not let the next one launch
                try:
                    state = readers[plan](settings)
                except Exception:
                    pass
            states[plan] = state if state in USAGE_STATES else "failed"
    return dict(states=states)


def headless_answer(args, request, cancelled):
    """The headless pass: `--metered` names one paid tier, otherwise the subscription pass runs."""
    if args.metered:
        return headless.select_metered(request, args.metered, state_dir=Path(args.state_dir), cancelled=cancelled,
                                       paid_only=args.paid_only)
    return headless.select_subscription(request, state_dir=Path(args.state_dir), cancelled=cancelled)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--check-setup", action="store_true")
    parser.add_argument("--allow-fetch", action="store_true")
    parser.add_argument("--refresh", action="store_true")
    parser.add_argument("--chatgpt-limit", action="store_true")
    parser.add_argument("--claude-limit", action="store_true")
    parser.add_argument("--council-roster", action="store_true")
    parser.add_argument("--council-pick", action="store_true")
    parser.add_argument("--feedback", action="store_true")
    parser.add_argument("--usage-refresh", action="store_true")
    parser.add_argument("--google-limit", action="store_true")
    parser.add_argument("--google-limit-clear", action="store_true")
    parser.add_argument("--agy-limit", action="store_true")
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--metered", choices=("api", "aggregator"))
    parser.add_argument("--paid-only", action="store_true")
    args = parser.parse_args()
    # The worker mode reports its own fixed state for conflicting flags.
    if args.allow_fetch and not (args.check_setup or args.usage_refresh):
        parser.error("--allow-fetch needs --check-setup")
    if args.metered and not args.headless:
        parser.error("--metered needs --headless")
    if args.paid_only and not args.metered:
        parser.error("--paid-only needs --metered")
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        if args.usage_refresh:  # first: a combined invocation fails here, before any other mode's work
            answer = usage_refresh(args, sys.stdin.buffer.read(MAX_BYTES + 1))
        elif args.headless:
            raw = sys.stdin.buffer.read(MAX_BYTES + 1)
            if len(raw) > MAX_BYTES:
                raise ValueError()
            answer = headless_answer(args, json.loads(raw), lambda: _cancelled)
        elif args.chatgpt_limit:
            answer = chatgpt_limit(Path(args.state_dir), sys.stdin.buffer.read(MAX_BYTES + 1))
        elif args.claude_limit:
            answer = claude_limit(Path(args.state_dir), sys.stdin.buffer.read(MAX_BYTES + 1))
        elif args.google_limit:
            answer = google_limit_mark(Path(args.state_dir), sys.stdin.buffer.read(MAX_BYTES + 1))
        elif args.google_limit_clear:
            answer = google_limit_clear(Path(args.state_dir), sys.stdin.buffer.read(MAX_BYTES + 1))
        elif args.agy_limit:
            answer = agy_limit_mark(Path(args.state_dir), sys.stdin.buffer.read(MAX_BYTES + 1))
        elif args.check_setup:
            answer = check_setup(state_dir=Path(args.state_dir), allow_fetch=args.allow_fetch)
        else:
            raw = sys.stdin.buffer.read(MAX_BYTES + 1)
            if len(raw) > MAX_BYTES:
                raise ValueError()
            call = council.roster if args.council_roster else council.pick if args.council_pick \
                else feedback_submit if args.feedback else refresh if args.refresh else select
            options = dict(cancelled=lambda: _cancelled) if call in (select, council.roster, council.pick) else {}
            answer = call(json.loads(raw), state_dir=Path(args.state_dir), **options)
        encoded = encode(answer)
    except (Exception, KeyboardInterrupt):
        answer = dict(state="failed") if args.usage_refresh or args.chatgpt_limit or args.claude_limit \
            or args.google_limit or args.google_limit_clear or args.agy_limit or args.council_roster \
            or args.council_pick or args.feedback else \
            dict(state="setup_needed", reason="selector_unavailable") if args.check_setup \
            else result("blocked", "selector_unavailable")
        encoded = (json.dumps(answer, separators=(",", ":")) + "\n").encode()
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
