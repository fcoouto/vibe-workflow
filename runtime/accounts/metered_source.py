"""Observation source for metered routes: billing is pay-per-use, so no account is read and no quota can refuse.

Grants no launch or spending authority: a metered route is only a candidate. Paid use is decided by the caller."""
from runtime.accounts import subscription_billing

FRESH = 60  # seconds a metered billing fact stays valid


class MeteredSource:
    def __init__(self, settings_path):
        self.settings_path = settings_path

    def acquire_billing(self, routes, now):
        return None

    def billing(self, route, now):
        return dict(subscription_billing.scope(route), producer='metered', observed_at=now, valid_until=now + FRESH,
                    paid_crossover='provider_managed')

    def quota(self, route, now):
        return None

    def quota_for_billing(self, route, now, fact):
        return None

    def quota_recheck_key(self, route):
        return None

    def windows(self, pool, now, stored=None):
        return []

    def ranking_meters(self, route, now):
        return {}

    def usage_refresh_due(self, route, now):
        return False

    def quota_retry_at(self, route, now):
        return None

    def chatgpt_cooldown(self, now):
        return None
