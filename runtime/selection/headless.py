"""Headless passes: the subscription pass, which says whether a paid pass may run, and one metered pass per tier.

Grants no launch or spending authority: `paid_eligible` only says a paid pass is allowed to be asked. The plugin runs
it only when the account's gate file allows paid tiers."""
from pathlib import Path

from runtime.accounts import metered_source, opencode_account, routing_observations
from runtime.selection import routing_paths, selector

# `image_input_unknown` is not here: a reading that is missing never opens a paid tier.
PASSING = frozenset({'quota_exhausted', 'constraint', 'context_limit', 'no_image_input'})
ELIGIBLE = ('no_eligible_route', 'no_recommendation')  # `no_models` is never eligible: a failed list opens no paid pass


def _chatgpt_unsupported(settings, route):
    """True only for a ChatGPT route whose sign-in OpenCode is stored as unable to serve. An unprovable Claude, an
    unavailable Antigravity and every other refusal are not proof the subscription is spent: paid tiers stay shut."""
    return opencode_account.family({'route': route}) == 'chatgpt' \
        and routing_observations.refusal_reason(settings, 'chatgpt') == 'opencode_chatgpt_unsupported'


def _quota_confirmed(routes, settings):
    """True when one fresh local read still refuses every given route for quota, and nothing else. A read that raises
    keeps its route, so a failed reading never confirms a label."""
    kept, found = routing_observations.eligible(routes, routing_observations.LocalSource(settings))
    return not kept and {(entry['route'], entry['reason']) for entry in found} \
        == {(item['route'], 'quota_exhausted') for item in routes}


def _paid_eligible(request, answer, settings):
    """True only when no live route went unchosen, every signed-in subscription family lists a model, and every
    exclusion is one a paid pass may follow."""
    try:
        if answer.get('reason') not in ELIGIBLE:
            return False
        built = {item['route']: item for item in routing_paths.routes(request.get('models', []))}
        excluded = answer.get('excluded', [])
        if not set(built) <= {entry['route'] for entry in excluded}:
            return False
        # A catalog that has not loaded lists no model for its subscription: every signed-in family must be listed.
        listed = {opencode_account.family({'route': route}) for route in built}
        if not routing_observations.signed_in_families(settings) <= listed:
            return False
        if not all(entry['reason'] in PASSING
                   or entry['reason'] == 'billing_unverified' and _chatgpt_unsupported(settings, entry['route'])
                   for entry in excluded):
            return False
        quota = list({entry['route']: built[entry['route']] for entry in excluded
                      if entry['reason'] == 'quota_exhausted'}.values())
        return not quota or _quota_confirmed(quota, settings)
    except Exception:
        return False


def select_subscription(request, *, state_dir, cancelled=None):
    """The subscription pass: strict review order, default rules. A no-selection answer also says `paid_eligible`."""
    settings = Path(state_dir) / 'router.json'
    answer = selector.select(request, state_dir=state_dir, cancelled=cancelled, strict_lab=True)
    if answer.get('state') == 'no_selection':
        answer['paid_eligible'] = _paid_eligible(request, answer, settings)
    return answer


def _signed_in(settings, family):
    """True also when the store cannot be read: that closes this one rule, not the whole tier."""
    try:
        return family in routing_observations.signed_in_families(settings, by_failure=False)
    except Exception:
        return True


def _allowed(rule, settings, paid_only):
    """A rule for a subscription's own provider (the OpenAI API beside ChatGPT) only after that subscription is refused.
    `paid_only`: the owner says there is no subscription here, so nothing stored a refusal; a stored sign-in proves the
    owner wrong. Google's API counts on such a machine only: elsewhere `google` can be a sign-in of another kind."""
    if rule['provider'] == 'google':
        return paid_only
    family = rule.get('subscription_family')
    return family is None or opencode_account.refused(settings, family) \
        or paid_only and not _signed_in(settings, family)


def select_metered(request, tier, *, state_dir, cancelled=None, paid_only=False):
    """One metered tier: its shipped rules, pay-per-use billing, strict review order."""
    settings = Path(state_dir) / 'router.json'
    rules = [rule for rule in routing_paths.load_rules(routing_paths.METERED)['paths']
             if rule['paid_tier'] == tier and _allowed(rule, settings, paid_only)]
    answer = selector.select(request, state_dir=state_dir, source=metered_source.MeteredSource(settings),
                             cancelled=cancelled, rules=rules, strict_lab=True)
    if answer.get('state') == 'selected':
        answer.update(billing='metered', paid_tier=tier)
    return answer
