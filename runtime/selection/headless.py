"""Headless passes: the subscription pass, which says whether a paid pass may run, and one metered pass per tier.

Grants no launch or spending authority: `paid_eligible` only says a paid pass is allowed to be asked. The plugin runs
it only when the account's gate file allows paid tiers."""
from pathlib import Path

from runtime.accounts import metered_source, opencode_account
from runtime.selection import routing_paths, selector

PASSING = frozenset({'quota_exhausted', 'constraint', 'unscored', 'context_limit'})
ELIGIBLE = ('no_eligible_route', 'no_recommendation')  # `no_models` is never eligible: a failed list opens no paid pass


def _refused(settings, route):
    family = opencode_account.family({'route': route})
    return family is not None and opencode_account.refused(settings, family)


def _paid_eligible(request, answer, settings):
    """True only when no live route went unchosen and every exclusion is one a paid pass may follow."""
    try:
        if answer.get('reason') not in ELIGIBLE:
            return False
        routed = {item['route'] for item in routing_paths.routes(request.get('models', []))}
        excluded = answer.get('excluded', [])
        if not routed <= {entry['route'] for entry in excluded}:
            return False
        return all(entry['reason'] in PASSING
                   or entry['reason'] == 'billing_unverified' and _refused(settings, entry['route'])
                   for entry in excluded)
    except Exception:
        return False


def select_subscription(request, *, state_dir, cancelled=None):
    """The subscription pass: strict review order, default rules. A no-selection answer also says `paid_eligible`."""
    settings = Path(state_dir) / 'router.json'
    answer = selector.select(request, state_dir=state_dir, cancelled=cancelled, strict_lab=True)
    if answer.get('state') == 'no_selection':
        answer['paid_eligible'] = _paid_eligible(request, answer, settings)
    return answer


def _allowed(rule, settings):
    """A rule for a subscription's own provider (the OpenAI API beside ChatGPT) only after that subscription is refused."""
    family = rule.get('subscription_family')
    return family is None or opencode_account.refused(settings, family)


def select_metered(request, tier, *, state_dir, cancelled=None):
    """One metered tier: its shipped rules, pay-per-use billing, strict review order."""
    settings = Path(state_dir) / 'router.json'
    rules = [rule for rule in routing_paths.load_rules(routing_paths.METERED)['paths']
             if rule['paid_tier'] == tier and _allowed(rule, settings)]
    answer = selector.select(request, state_dir=state_dir, source=metered_source.MeteredSource(settings),
                             cancelled=cancelled, rules=rules, strict_lab=True)
    if answer.get('state') == 'selected':
        answer.update(billing='metered', paid_tier=tier)
    return answer
