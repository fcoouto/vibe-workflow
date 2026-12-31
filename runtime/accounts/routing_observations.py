"""Subscription-only cached eligibility; no ledger, gateway or executor."""
import copy
import time

from runtime.plans.chatgpt import limit as chatgpt_limit
from runtime.selection import routing_paths
from runtime.accounts import subscription_billing
from runtime.storage import (FRESH_SECONDS, EXHAUSTED_RECHECK_SECONDS, CLOCK_MARGIN, WINDOW_UNIT,
                             WINDOW_UNITS, RATE_WINDOWS, _resolved, _read, _locked, _write,
                             window_path, store_window, consumed_at, trust_left)


class LocalSource:
    def __init__(self, settings_path):
        self.settings_path = settings_path

    def acquire_billing(self, routes, now):
        from runtime.accounts import opencode_account
        families = tuple(name for name in opencode_account.FAMILIES
                         if any(opencode_account.family(route) == name for route in routes))
        # A pick: the only caller that lets Google read its allowance.
        opencode_account.refresh(self.settings_path, families=families, usage=True)

    def billing(self, route, now):
        from runtime.accounts import opencode_account
        return opencode_account.billing_fact(self.settings_path, route, now)

    def quota(self, route, now):
        from runtime.accounts import opencode_account
        return opencode_account.quota_problem(self.settings_path, route, now)

    def quota_for_billing(self, route, now, fact):
        """The quota of the account `fact` proved; a login changed since its billing read is `billing_unverified`."""
        from runtime.accounts import opencode_account
        return opencode_account.quota_problem(self.settings_path, route, now, producer=fact['producer'])

    def quota_recheck_key(self, route):
        from runtime.accounts import opencode_account
        family = opencode_account.family(route)
        return family if family in ('chatgpt', 'claude', 'go', 'antigravity') else None

    def recheck_quota(self, route, *, marker, deadline, cancelled):
        from runtime.plans.claude import probe as claude_probe, usage as claude_usage
        from runtime.accounts import opencode_account

        now = int(time.time())
        family = self.quota_recheck_key(route)
        if family == 'chatgpt':
            from runtime.plans.chatgpt import reading_pause
            return reading_pause.recheck(self.settings_path, route, now, marker=marker,
                                         deadline=deadline, cancelled=cancelled)
        if family == 'go':
            return opencode_account.recheck_go_quota(self.settings_path, route, marker=marker,
                                                      deadline=deadline, cancelled=cancelled)
        if family == 'antigravity':
            from runtime.plans.antigravity import agy
            return agy.refresh(self.settings_path, paused=True, deadline=deadline, cancelled=cancelled,
                               candidate=route, marker=marker)
        if family != 'claude':
            return None

        def current():
            at = int(time.time())
            fact = subscription_billing.fact(self, route, at)
            return subscription_billing.marker(fact, route, at) == marker

        account = claude_usage.account(self.settings_path, now)
        if account is not None and current() and self.quota(route, now) == 'quota_exhausted':
            claude_probe.recheck(self.settings_path, expected=(account['key'], account['generation']),
                                 deadline=deadline, cancelled=cancelled, current=current)
        return None

    def rechecked_quota(self, route, now, fact):
        from runtime.accounts import opencode_account
        return opencode_account.quota_problem(self.settings_path, route, now, producer=fact['producer'], rechecked=True)

    def quota_recheck_evidence(self, route, now, fact):
        from runtime.plans.claude import usage as claude_usage
        from runtime.accounts import opencode_account
        from runtime.plans.go import usage as opencode_go
        family = self.quota_recheck_key(route)
        if family not in ('claude', 'go'):
            return ()
        current = opencode_account._account(self.settings_path, family, now)
        if current is None or opencode_account._producer(family, current) != fact['producer']:
            return None
        if family == 'go':
            return opencode_go.active(current['go_quota'], now) or None
        bound, meters = claude_usage._bound_exhaustion(self.settings_path, route, now, current['native'], capture=True)
        return meters if bound and meters else None

    def quota_retry_at(self, route, now):
        from runtime.accounts import opencode_account
        if opencode_account.family(route) not in ('claude', 'go', 'google', 'antigravity'):
            return None
        fact = subscription_billing.fact(self, route, now)
        if subscription_billing.marker(fact, route, now) is None:
            return None
        reason, left = opencode_account._quota_gate(self.settings_path, route, now, fact['producer'], earliest=True)
        return now + left if reason == 'quota_exhausted' and left is not None else None

    def chatgpt_cooldown(self, now):
        from runtime.accounts import opencode_account
        account = opencode_account._account(self.settings_path, 'chatgpt', now)
        binding = (account['key'], account['generation']) if account else None
        failure = opencode_account.chatgpt_recheck_failure(self.settings_path, now, binding=binding)
        return chatgpt_limit.diagnostic(self.settings_path.parent, now, binding=binding,
                                        recheck_failure=failure, cooldown=opencode_account.CHATGPT_COOLDOWN)

    def windows(self, pool, now, stored=None):
        stored = _read(window_path(self.settings_path)) if stored is None else stored
        return [dict(value, id=key) for key, value in stored.get('pools', {}).get(pool, {}).items()]

    def ranking_meters(self, route, now):
        """Ranking hints of one kept candidate, bound to its `account_marker`. Only ranking reads them: a lost or
        corrupt hint is dropped here and never becomes a pick, a pause or a refusal."""
        from runtime.accounts import opencode_account
        try:
            return opencode_account.ranking_meters(self.settings_path, route, now, marker=route.get('account_marker'))
        except Exception:
            return {}

    def usage_refresh_due(self, route, now):
        """Whether the on-demand usage read behind this candidate's hints is due, asked for the binding its
        `account_marker` names and no other. Only ChatGPT and Antigravity have one; the answer schedules a background
        read and never changes a pick."""
        from runtime.accounts import opencode_account
        from runtime.plans.antigravity import agy
        try:
            family = opencode_account.family(route)
            due = opencode_account.chatgpt_usage_due if family == 'chatgpt' else agy.due if family == 'antigravity' \
                else None
            return due is not None and due(self.settings_path, route, now, marker=route.get('account_marker')) is True
        except Exception:
            return False

PAID = {'provider_blocked': 'blocked', 'provider_managed': 'enabled', 'unknown': 'unknown'}
REFUSALS = ('quota_exhausted', 'billing_unverified')
RECHECK_BUDGET = 10.0


def _quota(source, route, now, fact):
    if callable(getattr(source, 'quota_for_billing', None)):
        return source.quota_for_billing(copy.deepcopy(route), now, fact)
    return source.quota(copy.deepcopy(route), now)


def quota_recheck_key(source, route):
    reader = getattr(source, 'quota_recheck_key', None)
    if not callable(reader) or not callable(getattr(source, 'recheck_quota', None)):
        return None
    try:
        key = reader(copy.deepcopy(route))
        return key if type(key) is str and key else None
    except Exception:
        return None


def eligible(routes, source, now=None, *, paused=None):
    now = int(time.time()) if now is None else now
    kept, excluded = [], []
    for route in routes:
        found = subscription_billing.fact(source, route, now)
        marker = subscription_billing.marker(found, route, now)
        reason = None
        if marker is None:
            reason = 'billing_unverified'
        else:
            try:
                reason = _quota(source, route, now, found)
                reason = reason if reason in REFUSALS else None
            except Exception:
                reason = None  # Only positive, fresh account-bound evidence refuses for quota.
        if reason:
            excluded.append(dict(route=route['route'], reason=reason))
            if paused is not None and reason == 'quota_exhausted' and quota_recheck_key(source, route) is not None:
                try:
                    capture = getattr(source, 'quota_recheck_evidence', None)
                    evidence = capture(route, now, found) if callable(capture) else ()
                    if evidence is not None:
                        candidate = dict(route, account_marker=marker, paid_overflow=PAID[found['paid_crossover']])
                        if evidence:
                            candidate['_quota_evidence'] = evidence
                        paused.append(candidate)
                except Exception:
                    pass  # The already confirmed pause remains in force.
        else:
            kept.append(dict(route, account_marker=marker, paid_overflow=PAID[found['paid_crossover']]))
    return kept, excluded


def is_chatgpt(route):
    return routing_paths.path_of(route['route']) == 'opencode-chatgpt-subscription'


def rechecked_problem(source, route, now, fact, *, required=True):
    """A previously withheld route needs a positive local recheck before it can join this decision."""
    try:
        check = getattr(source, 'rechecked_quota', None) if required else None
        reason = check(copy.deepcopy(route), now, fact) if callable(check) else _quota(source, route, now, fact)
        return reason if reason in REFUSALS else None
    except Exception:
        return 'quota_exhausted' if required else None


def reconsider_quota(source, wanted, paused, clock, *, needs_more, cancelled=None, excluded=None):
    """Try each worthwhile plan once; a busy reader may have published by confirmation."""
    deadline = time.monotonic() + RECHECK_BUDGET
    cancelled = cancelled if cancelled is not None else lambda: False
    groups, kept, lost = {}, {}, set()
    for candidate in wanted:
        key = quota_recheck_key(source, candidate)
        if key is not None:
            groups.setdefault(key, []).append(candidate)
    for group in groups.values():
        if cancelled():
            raise KeyboardInterrupt
        gap = needs_more(list(kept.values()))
        if not gap or time.monotonic() >= deadline:
            break
        possible = {item['route']: item for item in group}
        if needs_more(list((kept | possible).values())) >= gap:
            continue
        current = clock()
        valid = []
        for candidate in group:
            fact = subscription_billing.fact(source, candidate, current)
            if subscription_billing.marker(fact, candidate, current) == candidate['account_marker']:
                valid.append(candidate)
            else:
                lost.add(candidate['route'])
        route = valid[0] if valid else None
        if route is None:
            continue
        try:
            source.recheck_quota(copy.deepcopy(route), marker=route['account_marker'],
                                 deadline=deadline, cancelled=cancelled)
        except Exception:
            pass
        if cancelled():
            raise KeyboardInterrupt
        current = clock()
        kept = {}
        for candidate in paused:
            fact = subscription_billing.fact(source, candidate, current)
            if subscription_billing.marker(fact, candidate, current) != candidate['account_marker']:
                lost.add(candidate['route'])
                continue
            problem = rechecked_problem(source, candidate, current, fact)
            if problem is None:
                kept[candidate['route']] = candidate
            elif problem == 'billing_unverified':
                lost.add(candidate['route'])
    if excluded is not None:
        excluded[:] = [dict(entry, reason='billing_unverified') if entry['route'] in lost.difference(kept) else entry
                       for entry in excluded]
    return list(kept.values())


def quota_retry_details(source, routes, now, excluded):
    read = getattr(source, 'quota_retry_at', None)
    if not callable(read):
        return {}
    blocked = {item['route'] for item in excluded if item['reason'] == 'quota_exhausted'}
    first = None
    for route in routes:
        if route['route'] not in blocked:
            continue
        try:
            stamp = read(route, now)
            if type(stamp) is int and now < stamp < 2 ** 53 and (first is None or stamp < first):
                first = stamp
        except Exception:
            continue
    return {'quota_retry_at': first} if first is not None else {}


def cooldown_details(source, state_dir, now, excluded, chosen):
    refused = any(entry['reason'] == 'quota_exhausted' and is_chatgpt(entry) for entry in excluded)
    if not refused and not any(is_chatgpt(item) for item in chosen):
        return {}
    try:
        reader = getattr(source, 'chatgpt_cooldown', None)
        detail = reader(now) if callable(reader) else chatgpt_limit.diagnostic(state_dir, now)
        return {'chatgpt_cooldown': detail} if detail and (refused or detail.get('source') == 'codex') else {}
    except Exception:
        return {}  # A diagnostic reread must not change eligibility.


def signed_in_families(settings_path, *, by_failure=True):
    """The OpenCode families the account store shows as signed in: a stored account record (complete, or one that has
    aged out or is pending) or a stored failure that is not a settled refusal. A family never recorded, or whose last
    failure is a settled "not this subscription" refusal, is absent. Raises OSError or ValueError on a failed read.
    `by_failure=False`: only a stored account record counts, since a passing error proves no sign-in."""
    from runtime.accounts import opencode_account
    state = _read(opencode_account._store(settings_path))
    found = set()
    for family in opencode_account.FAMILIES:
        part = opencode_account._part(state, family)
        failure = part.get('failure')
        refused = type(failure) is dict and failure.get('reason') in opencode_account.REFUSED
        if not refused and (type(part.get('account')) is dict or by_failure and type(failure) is dict):
            found.add(family)
    return found


def refusal_reason(settings_path, family):
    """The settled refusal `refused` finds for the family (its stored failure reason), or None."""
    from runtime.accounts import opencode_account
    try:
        part = opencode_account._part(_read(opencode_account._store(settings_path)), family) \
            if settings_path is not None else {}
    except (OSError, ValueError):
        return None
    failure = part.get('failure')
    if opencode_account._complete(part, int(time.time())) is None and type(failure) is dict \
            and failure.get('reason') in opencode_account.REFUSED:
        return failure['reason']
    return None


def refused(settings_path, family):
    """True when the family's stored part has no complete record and its last failure is a settled refusal."""
    from runtime.accounts import opencode_account
    try:
        part = opencode_account._part(_read(opencode_account._store(settings_path)), family) \
            if settings_path is not None else {}
    except (OSError, ValueError):
        return False
    failure = part.get('failure')
    return opencode_account._complete(part, int(time.time())) is None and type(failure) is dict \
        and failure.get('reason') in opencode_account.REFUSED
