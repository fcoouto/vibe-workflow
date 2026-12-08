"""Subscription-only cached eligibility; no ledger, gateway or executor."""
import copy
import time

from runtime import chatgpt_limit, routing_paths, subscription_billing
from runtime.storage import (FRESH_SECONDS, EXHAUSTED_RECHECK_SECONDS, CLOCK_MARGIN, WINDOW_UNIT,
                             WINDOW_UNITS, RATE_WINDOWS, _resolved, _read, _locked, _write,
                             window_path, store_window, consumed_at, trust_left)


class LocalSource:
    def __init__(self, settings_path):
        self.settings_path = settings_path

    def acquire_billing(self, routes, now):
        from runtime import opencode_account
        families = tuple(name for name in opencode_account.FAMILIES
                         if any(opencode_account.family(route) == name for route in routes))
        opencode_account.refresh(self.settings_path, families=families)

    def billing(self, route, now):
        from runtime import opencode_account
        return opencode_account.billing_fact(self.settings_path, route, now)

    def quota(self, route, now):
        from runtime import opencode_account
        return opencode_account.quota_problem(self.settings_path, route, now)

    def quota_for_billing(self, route, now, fact):
        """The quota of the account `fact` proved; a login changed since its billing read is `billing_unverified`."""
        from runtime import opencode_account
        return opencode_account.quota_problem(self.settings_path, route, now, producer=fact['producer'])

    def recheck_chatgpt_limit(self, route, now):
        from runtime import opencode_account
        return opencode_account.recheck_chatgpt_limit(self.settings_path, route, now, marker=route['account_marker'])

    def rechecked_quota(self, route, now, fact):
        from runtime import opencode_account
        return opencode_account.quota_problem(self.settings_path, route, now, producer=fact['producer'], rechecked=True)

    def chatgpt_cooldown(self, now):
        from runtime import opencode_account
        account = opencode_account._account(self.settings_path, 'chatgpt', now)
        binding = (account['key'], account['generation']) if account else None
        return chatgpt_limit.diagnostic(self.settings_path.parent, now, binding=binding)

    def windows(self, pool, now, stored=None):
        stored = _read(window_path(self.settings_path)) if stored is None else stored
        return [dict(value, id=key) for key, value in stored.get('pools', {}).get(pool, {}).items()]

    def ranking_meters(self, route, now):
        """Ranking hints of one kept candidate, bound to its `account_marker`. Only ranking reads them: a lost or
        corrupt hint is dropped here and never becomes a pick, a pause or a refusal."""
        from runtime import opencode_account
        try:
            return opencode_account.ranking_meters(self.settings_path, route, now, marker=route.get('account_marker'))
        except Exception:
            return {}

    def usage_refresh_due(self, route, now):
        """Whether the on-demand usage read behind this candidate's hints is due, asked for the binding its
        `account_marker` names and no other. Only ChatGPT has one; the answer schedules a background read and never
        changes a pick."""
        from runtime import opencode_account
        try:
            return opencode_account.chatgpt_usage_due(self.settings_path, route, now,
                                                      marker=route.get('account_marker'))
        except Exception:
            return False

PAID = {'provider_blocked': 'blocked', 'provider_managed': 'enabled', 'unknown': 'unknown'}
REFUSALS = ('quota_exhausted', 'billing_unverified')


def _quota(source, route, now, fact):
    if callable(getattr(source, 'quota_for_billing', None)):
        return source.quota_for_billing(copy.deepcopy(route), now, fact)
    return source.quota(copy.deepcopy(route), now)


def eligible(routes, source, now=None, *, chatgpt_paused=None):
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
            if chatgpt_paused is not None and reason == 'quota_exhausted' and is_chatgpt(route):
                chatgpt_paused.append(dict(route, account_marker=marker, paid_overflow=PAID[found['paid_crossover']]))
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
        return 'quota_exhausted'


def reconsider_chatgpt(source, route, paused, clock):
    """Try one read. A concurrent caller may publish even when this caller did not read."""
    recheck = getattr(source, 'recheck_chatgpt_limit', None)
    if not callable(recheck):
        return []
    try:
        recheck(copy.deepcopy(route), clock())
    except Exception:
        pass  # Failure of the optional read is not failure of the original decision.
    current = clock()
    kept = []
    for candidate in paused:
        fact = subscription_billing.fact(source, candidate, current)
        if subscription_billing.marker(fact, candidate, current) == candidate['account_marker'] \
                and rechecked_problem(source, candidate, current, fact) is None:
            kept.append(candidate)
    return kept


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
