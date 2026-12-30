"""Compose the tested advisory flow; never dispatch, admit, reserve or retry."""
from functools import partial
from pathlib import Path
from fractions import Fraction
import copy
import math
import re
import time

from runtime.plans.antigravity import route as antigravity
from runtime.selection import feedback, review, routing, routing_paths, scores, usage_balance
from runtime.plans.claude import catalog as native_catalog
from runtime.accounts import opencode_account, routing_observations, subscription_billing

CLAUDE = 'opencode-claude-subscription'


def result(state, reason=None, **extra):
    return dict(dict(state=state, reason=reason, route=None, alternatives=[], excluded=[], level=None,
                     attribution=scores.ATTRIBUTION, below_level=False), **extra, admission=False, reservation=False,
                spend_permit=False)


def _has_scores(cache):
    return cache is not None and any(entry['score'] is not None for entry in cache['models'].values())


def _fetch_first(state_dir, wanted, now, fetch):
    try:
        scores.refresh(state_dir, wanted, now, fetch=fetch, timeout=scores.FIRST_TIMEOUT)
    except (OSError, ValueError):
        pass  # Unwritable state is the same as no scores.
    return scores.load(state_dir)


def check_setup(*, state_dir, allow_fetch=False, fetch=None):
    """Local readiness only; the optional fetch is public scores, never an account or quota read."""
    try:
        state_dir = Path(state_dir)
        if not state_dir.is_absolute() or state_dir.is_symlink():
            raise ValueError('invalid_request')
        cache = scores.load(state_dir)
        if allow_fetch and not _has_scores(cache):
            cache = _fetch_first(state_dir, [], int(time.time()), fetch)
        reason = None if _has_scores(cache) else 'scores_unavailable'
    except (ValueError, TypeError, KeyError, OSError, RecursionError):
        reason = 'selector_unavailable'
    return dict(state='ready' if reason is None else 'setup_needed', reason=reason)


def refresh(request, *, state_dir, fetch=None):
    try:
        wanted = request['wanted']
        if type(request) is not dict or set(request) != {'wanted'} or type(wanted) is not list \
                or len(wanted) > 512 or not all(routing._text(key) for key in wanted):
            raise ValueError('invalid_request')
        state_dir = Path(state_dir)
        if not state_dir.is_absolute() or state_dir.is_symlink():
            raise ValueError('invalid_request')
        return dict(state=scores.refresh(state_dir, wanted, int(time.time()), fetch=fetch))
    except (ValueError, TypeError, KeyError, OSError, RecursionError):
        return dict(state='failed')


def _key(route, catalog):
    if route['path'] == CLAUDE:
        for item in (catalog or {}).get('models', []):
            if item['alias'] == route['model'] and item['resolved']:
                return scores.normalize(item['resolved'])
    return scores.normalize(route['model_id'] or route['model'])


def _excluded(item, key, entries, rules=None):
    """True when an excluded_models entry names this route: its bare model name, its catalog key or its route name
    exactly, or its provider/model with any #variant dropped from the entry."""
    names = (item['model'],)
    pairs = [f"{item['provider']}/{name}" for name in names]
    for entry in entries:
        if entry.split('#', 1)[0] in pairs or entry in (key, item['route']):
            return True
        if entry in names:
            # A failed provider can disappear from discovery before reselection.
            if '/' not in entry or not any(rule['provider'] == entry.partition('/')[0]
                                           for rule in (routing_paths.load_rules()['paths'] if rules is None else rules)):
                return True
    return False


def _model_name(text):
    # Keep namespaces: a provider-qualified org/id must not match another org's id.
    return '/'.join(re.sub(r'[\W_]+', '-', part.casefold()).strip('-') for part in text.split('/'))


def _inclusions(models, routed, keys, entries, cache):
    """Resolve names against the whole catalog, including routes currently out of quota."""
    labels = {(m['provider'], m['id']): m['name'] for m in models if routing._text(m.get('name'))}
    names, owners, creators = {}, {}, {}
    for item in routed:
        route, provider = item['route'], item['provider']
        key = keys[route]
        creator = _fixed(item['path'], item['model_id']) or _creator(cache, key)
        namespace = (item['model_id'] or item['model']).rpartition('/')[0]
        owner = namespace.casefold() or creator
        owners[route] = owner
        if owner:
            creators.setdefault(key, set()).add(owner)
        ids = (item['model'],)
        aliases = (*ids, key, *(labels.get((provider, ident)) for ident in ids))
        names[route] = {_model_name(name) for name in aliases if name}

    def identity(item):
        route = item['route']
        key = keys[route]
        # An unknown creator cannot join two conflicting labs.
        return key or route, owners[route] if len(creators.get(key, ())) > 1 else None

    allowed, missing, unsupported = {}, [], False
    for entry in dict.fromkeys(entries):
        ref, _, effort = entry.partition('#')
        provider, _, text = ref.partition('/') if '/' in ref else (None, '', ref)
        query = _model_name(text)
        scope = [item for item in routed if provider is None or item['provider'] == provider]
        matches = [item for item in scope if query and query in names[item['route']]]
        versionless = not matches and query and '/' not in query and not any(c.isdigit() for c in query)
        if versionless:
            matches = [item for item in scope if any(scores.family_key(name) == query for name in names[item['route']])]
        if not matches:
            missing.append(entry)
            continue
        choices = {}
        for item in matches:
            pair = f"{item['provider']}/{item['model']}"
            ident = identity(item)
            choices[ident] = min(pair, choices.get(ident, pair))
        if len(choices) > 1:
            return {}, dict(reason='ambiguous_model', candidates=sorted(choices.values())[:5])
        supported = False
        for item in matches if provider else scope:
            if identity(item) not in choices or effort and effort not in item['variants']:
                continue
            supported = True
            route = item['route']
            if not effort:
                allowed[route] = None
            elif allowed.setdefault(route, []) is not None:
                allowed[route].append(effort)
        if not supported:
            missing.append(entry)
            unsupported = True
    details = dict(unmatched_included=missing) if missing else {}
    if not allowed:
        details['reason'] = 'unsupported_effort' if unsupported else 'model_not_found'
    return allowed, details


def _usable_row(entry):
    """A catalog row can name an identity only with a non-empty key and a real canonical creator (not openrouter)."""
    creator = entry.get('creator')
    return type(entry.get('key')) is str and bool(entry['key']) and type(creator) is str \
        and feedback._lab(creator) not in ('', 'openrouter')


def _fixed(path, model_id):
    """The creator a plan fixes for its models. The Antigravity pool carries several labs, so its creator comes from
    the backend model; None when the plan or the model names none."""
    return antigravity.creator_of(model_id) if path == antigravity.PATH else scores.CREATOR.get(path)


def _creator(cache, key, fixed=None):
    """The one identity rule: the creator of the model's own catalog row (exact key, else the unique date-suffix
    row), scored or not; else the plan's fixed creator; never a family-borrowed score donor. None when unknown."""
    rows = [] if cache is None else [entry for entry in cache.get('models', {}).values()
                                     if type(entry) is dict and _usable_row(entry)]
    exact = {entry['creator'] for entry in rows if entry['key'] == key}
    if not exact:
        exact = {entry['creator'] for entry in rows if scores._month_day(entry['key'], key)}
    return next(iter(exact)) if len(exact) == 1 else fixed


def _identify(path, name, model_id, state_dir):
    """(creator or None, key) of a model: the catalog key (alias resolved) and its one creator. Never raises."""
    anchor = Path(state_dir) / 'router.json'
    try:
        catalog = native_catalog.stored(anchor, 'claude-code') if path == CLAUDE else None
    except Exception:
        catalog = None
    key = _key(dict(path=path, model=name, model_id=model_id), catalog)
    try:
        cache = scores.load(Path(state_dir))
    except Exception:
        cache = None
    return _creator(cache, key, _fixed(path, model_id)), key


def _known_lab(creator):
    """The canonical lab of a creator, or None when it is not a real lab (unknown, malformed or openrouter)."""
    if not feedback._text(feedback.LAB, creator):
        return None
    lab = feedback._lab(creator)
    return None if lab == 'openrouter' else lab


def _reviewing_ok(value):
    """A model_ref: provider/model or provider/creator/model, either with an optional #variant. All parts non-empty."""
    if not routing._text(value):
        return False
    parts = value.split('#', 1)[0].split('/')
    return len(parts) in (2, 3) and all(parts)


def select(request, *, state_dir, source=None, fetch=None, now=None, cancelled=None, rules=None, strict_lab=False):
    # Only the caller's own fields are its mistake; everything after them is the selector's.
    try:
        if type(request) is not dict or type(request.get('v')) is not int or request['v'] != 2 \
                or not {'v', 'work_kind', 'task'} <= set(request) \
                <= {'v', 'work_kind', 'task', 'models', 'constraints', 'reviewing', 'area'} \
                or ('area' in request and not routing.area_ok(request['area'])) \
                or ('reviewing' in request and not _reviewing_ok(request['reviewing'])):
            raise ValueError('invalid_request')
        level = routing.task_level(request['work_kind'], request['task'])
        constraints = routing.check_constraints(request.get('constraints', {}))
    except (ValueError, TypeError, KeyError, RecursionError):
        return result('blocked', 'invalid_request')
    entries = constraints.get('excluded_models', [])
    unmatched = _unmatched_for(request.get('models', []), entries, state_dir, rules)
    seen = {}
    try:
        answer = _select(request, level, constraints, state_dir=state_dir, source=source, fetch=fetch, now=now,
                          unmatched=unmatched, seen=seen, cancelled=cancelled, rules=rules, strict_lab=strict_lab)
    except Exception:
        if seen:
            unmatched = _unmatched(seen['routed'], seen['allkeys'], entries, rules)
        answer = result('blocked', 'selector_unavailable', **_reported(unmatched))
    if 'reviewing' in request:
        answer.setdefault('reviewer_independent', False)
    return answer


def _candidates(models, level, constraints, tokens, *, state_dir, source, fetch, fixed, task=None, seen=None,
                work_kind=None, rules=None):
    """The selection steps up to the scored candidates, shared by Smart Router and council picks."""
    long = task is not None and routing.size_group(task) == 'long'
    state_dir = Path(state_dir)
    now = int(time.time()) if fixed is None else fixed
    if not state_dir.is_absolute() or state_dir.is_symlink():
        raise ValueError('selector_unavailable')
    anchor = state_dir / 'router.json'
    unique = {}
    for item in routing_paths.routes(models, rules):
        unique.setdefault(item['route'], item)
    pool = dict(reason=None, excluded=[], candidates=[], kept=0, unscored=0, blind=0, keys={}, creators={}, labs={}, named=set(),
                allkeys=None, routed=[], had=False, cache=None, wanted=set(), now=now, fixed=fixed, source=source)
    if not unique:
        if 'included_models' in constraints:
            pool['details'] = dict(unmatched_included=list(dict.fromkeys(constraints['included_models'])))
        return dict(pool, reason='no_models')
    source = pool['source'] = source if source is not None else routing_observations.LocalSource(anchor)
    source.acquire_billing(list(unique.values()), now)
    # Readers stamp the facts they just acquired, so an earlier clock would see them as future.
    now = pool['now'] = int(time.time()) if fixed is None else fixed
    # One route-to-key map per request, read after acquisition, serves both the exclusion filter and `unmatched`.
    routed = pool['routed'] = list(unique.values())
    exclusions = constraints.get('excluded_models', [])
    catalog = native_catalog.stored(anchor, 'claude-code') if any(r['path'] == CLAUDE for r in routed) else None
    allkeys = pool['allkeys'] = {item['route']: _key(item, catalog) for item in routed}
    if seen is not None:
        seen.update(routed=routed, allkeys=allkeys)
    paused = []
    kept, excluded = routing_observations.eligible(routed, source, now, paused=paused)
    held = pool['held'] = []
    cache = scores.load(state_dir) if kept or paused else None
    had = _has_scores(cache)
    if not had and (kept or paused):
        cache = _fetch_first(state_dir, sorted({allkeys[item['route']] for item in kept + paused}), now, fetch)
    allowed = {}
    if 'included_models' in constraints:
        allowed, details = _inclusions(models, routed, allkeys, constraints['included_models'], cache)
        pool['included'] = True
        pool['details'] = details
        if 'reason' in details:
            return dict(pool, reason=details.pop('reason'))
        allowed = {route: efforts for route, efforts in allowed.items()
                   if not _excluded(unique[route], allkeys[route], exclusions, rules)}
        if not allowed:
            return dict(pool, reason='no_recommendation')
        kept, paused, excluded = ([item for item in rows if item['route'] in allowed]
                                  for rows in (kept, paused, excluded))
    pool.update(excluded=excluded, kept=len(kept), rechecked=set())
    if not kept and not paused:
        return dict(pool, reason='no_eligible_route')
    pending = {item['route'] for item in paused}
    keys = pool['keys'] = {item['route']: allkeys[item['route']] for item in kept + paused}
    if not _has_scores(cache):
        return dict(pool, reason='scores_unavailable' if kept else 'no_eligible_route')
    pool.update(had=had, cache=cache)
    plans = {}  # catalog key to the plans that carry it: only a model on two plans has a home to prefer
    for item in kept + paused:
        plans.setdefault(keys[item['route']], set()).add(item['path'])
    for item in kept + paused:
        on_hold = item['route'] in pending
        if item.get('blind'):
            # A model on hold is in the list already, for a quota that would not help when it returns.
            excluded[:] = [entry for entry in excluded if entry['route'] != item['route']]
            excluded.append(dict(route=item['route'], reason=item['blind']))
            pool['blind'] += not on_hold
            continue
        key = keys[item['route']]
        efforts = allowed.get(item['route'])
        effort = routing.effort_for(level, efforts or item['variants'], long=long, work_kind=work_kind)
        if efforts and effort is None:
            effort = efforts[0]
        fixed = _fixed(item['path'], item['model_id'])
        own = scores.lookup(cache, key, fixed)
        if item['path'] == antigravity.PATH and fixed is None and own is not None \
                and own['score_source'] != 'openrouter':
            own = None  # No lab bounds this model's lookup, so a borrowed score could come from another lab.
        if not on_hold and (own is None or own['score_source'] != 'openrouter'):
            pool['wanted'].add(key)
        if own is None or own['price'] is None:
            if not on_hold:
                pool['unscored'] += 1
                excluded.append(dict(route=item['route'], reason='unscored'))
        elif item['context_limit'] is not None and item['context_limit'] < tokens:
            if not on_hold:
                excluded.append(dict(route=item['route'], reason='context_limit'))
        elif not allowed and _excluded(item, key, exclusions, rules):
            if not on_hold:
                excluded.append(dict(route=item['route'], reason='constraint'))
        else:
            creator = _creator(cache, key, fixed)
            # Without an identity of its own the score's creator still keys the card; it never names a lab.
            pool['creators'][item['route']] = creator or own['creator']
            if creator is not None:
                pool['named'].add(item['route'])
            pool['labs'][item['route']] = _known_lab(creator)
            target = held if on_hold else pool['candidates']
            target.append(dict(item, effort=effort, score=own['score'], score_source=own['score_source'], price=own['price'],
                               released=item['released'] or own['released'], key=key,
                               home=len(plans[key]) > 1 and routing.HOME.get(pool['labs'][item['route']]) == item['path']))
    if not kept:
        pool['reason'] = 'no_eligible_route'
    return pool


def _unmatched(routed, keys, entries, rules=None):
    """Entries (request order, no duplicates) that name no route, whatever its eligibility, quota or score.
    `keys` maps each route name to its catalog key."""
    return [entry for entry in dict.fromkeys(entries)
            if not any(_excluded(item, keys[item['route']], [entry], rules) for item in routed)]


def _catalog_or_none(state_dir):
    """The stored Claude catalog for alias resolution; None when it cannot be read, which only drops alias names."""
    try:
        state_dir = Path(state_dir)
        if not state_dir.is_absolute() or state_dir.is_symlink():
            return None
        return native_catalog.stored(state_dir / 'router.json', 'claude-code')
    except Exception:
        return None


def _unmatched_for(models, entries, state_dir, rules=None):
    """Entries that name no route built from `models`, whatever its eligibility, quota or score. Models that do
    not route leave nothing to match, so they report none."""
    if not entries:
        return []
    try:
        routed = routing_paths.routes(models, rules)
    except Exception:
        return []
    catalog = _catalog_or_none(state_dir) if any(r['path'] == CLAUDE for r in routed) else None
    return _unmatched(routed, {item['route']: _key(item, catalog) for item in routed}, entries, rules)


def _reported(unmatched):
    return dict(unmatched=unmatched) if unmatched else {}


def _confirm(ordered, pool, limit, qualifies=None, *, binding_wide=False):
    """Recheck each account in order; a route whose account changed since eligibility is dropped.
    With `qualifies`, keep checking past the limit until a qualifying route passes, and keep it among the picks.
    A balanced decision also drops other aliases of any binding it observes changing during a confirmation pass."""
    chosen, found, lost = [], False, set()
    for item in ordered:
        if len(chosen) >= limit and (qualifies is None or found):
            break
        binding = _binding(item) if binding_wide else None
        if binding in lost:
            pool['excluded'].append(dict(route=item['route'], reason='account_changed'))
            continue
        current = int(time.time()) if pool['fixed'] is None else pool['fixed']
        fact = subscription_billing.fact(pool['source'], item, current)
        changed = subscription_billing.marker(fact, item, current) != item['account_marker']
        problem = None if changed else routing_observations.rechecked_problem(
            pool['source'], item, current, fact, required=item['route'] in pool.get('rechecked', ()))
        if changed or problem == 'billing_unverified':
            pool['excluded'].append(dict(route=item['route'], reason='account_changed'))
            if binding_wide:
                lost.add(binding)
                stale = [candidate for candidate in chosen if _binding(candidate) == binding]
                if stale:
                    pool['excluded'].extend(dict(route=candidate['route'], reason='account_changed')
                                            for candidate in stale)
                    chosen = [candidate for candidate in chosen if candidate not in stale]
                    found = bool(qualifies and any(qualifies(candidate) for candidate in chosen))
        elif problem:
            pool['excluded'].append(dict(route=item['route'], reason=problem))
        elif len(chosen) < limit:
            chosen.append(item)
            found = found or bool(qualifies and qualifies(item))
        elif qualifies(item):
            chosen[-1], found = item, True
    return chosen


def _empty_reason(pool):
    if pool['kept'] and pool['blind'] == pool['kept']:
        return 'no_image_input'
    return 'no_eligible_route' if pool['candidates'] \
        else 'unscored' if pool['unscored'] == pool['kept'] else 'no_recommendation'


def _hints(source, item, now):
    """The route's ranking meters. A failed or absent read is no hint and never changes the pick."""
    reader = getattr(source, 'ranking_meters', None)
    try:
        return reader(copy.deepcopy(item), now) if callable(reader) else {}
    except Exception:
        return {}


def _scope(item):
    """The account scope a route's billing marker covers: its path, account and pool, hashable."""
    return tuple(sorted(subscription_billing.scope(item).items()))


def _binding(item):
    """The account binding a route was marked with: its scope and the marker `eligible` gave it. Aliases of one login
    share it; a newer marker of the same scope is another binding."""
    return _scope(item), item['account_marker']


def _clock(pool):
    """The time of this step of the decision; a fixed clock stays fixed."""
    return int(time.time()) if pool['fixed'] is None else pool['fixed']


def _multiplier(source, item, now):
    """The route's multiplier and, when non-neutral, the first supporting reading's expiry."""
    hints = _hints(source, item, now)
    value = usage_balance.multiplier(opencode_account.family(item), hints, now=now)
    return value, usage_balance.expires_at(hints, now=now) if value != 1 else None


def _group(ordered, qualifies):
    """Qualifying routes within the baseline's price band, when at least two subscription paths participate."""
    if qualifies is None or not ordered or not usage_balance._number(ordered[0].get('score')) \
            or not qualifies(ordered[0]):
        return None  # below level, or a near-floor winner: the original baseline behavior
    base = ordered[0]
    group = [item for item in ordered if usage_balance._number(item.get('score')) and qualifies(item)
             and usage_balance.in_band(item, base)]
    return group if len({item['path'] for item in group}) >= 2 else None


def _balance(ordered, pool, qualifies):
    """Order by quota-weighted price within the band, retaining account and reading-expiry safety."""
    try:
        found, now = _group(ordered, qualifies), _clock(pool)
        if found is None:
            return ordered  # fewer than two subscriptions can compete: read nothing
        multipliers, ends = {}, []
        for item in found:
            value, end = _multiplier(pool['source'], item, now)
            if value != 1:
                multipliers[item['route']] = value
                if end is not None:
                    ends.append(end)
        group = [item for item in found if item is ordered[0] or item['route'] in multipliers]
        balanced = usage_balance.weigh(ordered, multipliers)
        if [item['route'] for item in balanced] == [item['route'] for item in ordered]:
            return ordered
        # One current marker per participating scope (path, account, pool); every candidate in a drifted scope is changed.
        current = int(time.time()) if pool['fixed'] is None else pool['fixed']
        scopes = {_scope(item) for item in group}
        returned = {}
        for item in group:
            if _scope(item) not in returned:
                returned[_scope(item)] = subscription_billing.marker(
                    subscription_billing.fact(pool['source'], item, current), item, current)
        changed = [item['route'] for item in ordered
                   if _scope(item) in scopes and returned[_scope(item)] != item['account_marker']]
        if not changed:
            pool['reordered'] = frozenset(item['route'] for item in group)  # the participants `_settle` guards
            # The readings support the reorder from the clock they were ranked at until the first of them ends.
            pool['ranked'], pool['expires'] = now, min(ends, default=None)
            return balanced
        pool['excluded'].extend(dict(route=route, reason='account_changed') for route in changed)
        return [item for item in ordered if item['route'] not in changed]
    except Exception:
        return ordered


def _settle(ordered, pool, qualifies):
    """`_balance`, then the final `_confirm`. A reorder is discarded when that final check proves the binding of one of
    its participants gone, or when a supporting reading no longer holds once the check ends: it reset or aged out, or
    the clock stepped back behind the one it was ranked at. A route that changes at the final check proves its binding
    (scope and original marker) gone for every alias carrying it, one confirmed a moment earlier included; a newer
    marker of the same scope is untouched. The surviving routes are then confirmed once more, in their original group
    order, with no new reads beyond that confirmation and no restored exclusions."""
    pool['reordered'], pool['ranked'], pool['expires'] = None, None, None
    balanced = _balance(ordered, pool, qualifies)
    participants = pool['reordered']
    if not participants:
        return _confirm(balanced, pool, 3, qualifies)
    mark = len(pool['excluded'])
    chosen = _confirm(balanced, pool, 3, qualifies, binding_wide=True)
    drifted = {entry['route'] for entry in pool['excluded'][mark:] if entry['reason'] == 'account_changed'}
    lost = {_binding(item) for item in ordered if item['route'] in drifted}
    stale = [item['route'] for item in ordered if _binding(item) in lost]
    clock = _clock(pool)
    if not participants.intersection(stale) and pool['ranked'] <= clock \
            and (pool['expires'] is None or clock < pool['expires']):
        return chosen
    changed = {entry['route'] for entry in pool['excluded'] if entry['reason'] == 'account_changed'}
    pool['excluded'].extend(dict(route=route, reason='account_changed') for route in stale if route not in changed)
    survivors = [item for item in ordered if item['route'] not in changed.union(stale)]
    return _confirm(survivors, pool, 3, qualifies, binding_wide=True)


def _usage_refresh(group, pool, qualifies, *, band=True):
    """Sorted plans with a due read among competing routes beside another subscription; never changes the pick."""
    try:
        changed = {entry['route'] for entry in pool['excluded'] if entry['reason'] == 'account_changed'}
        live = [item for item in group if item['route'] not in changed]
        found = _group(live, qualifies) if band else (live if len({item['path'] for item in live}) >= 2 else None)
        due = getattr(pool['source'], 'usage_refresh_due', None)
        if found is None or not callable(due):
            return []
        current = int(time.time()) if pool['fixed'] is None else pool['fixed']
        return [plan for plan in ('antigravity', 'chatgpt')
                if any(due(copy.deepcopy(item), current) is True for item in found
                        if opencode_account.family(item) == plan)]
    except Exception:
        return []


def _paused_usage_refresh(held, pool):
    """Whether the usage read of a ChatGPT route this pick held for quota is due. That background read can end the
    pause when the plan resets early, or give a fallback pause its real reset, even when no pick needs the route.
    Never changes the pick."""
    try:
        due = getattr(pool['source'], 'usage_refresh_due', None)
        wanted = [item for item in held if opencode_account.family(item) == 'chatgpt']
        if not wanted or not callable(due):
            return False
        current = int(time.time()) if pool['fixed'] is None else pool['fixed']
        return due(copy.deepcopy(wanted[0]), current) is True
    except Exception:
        return False


def _refresh_flag(answer, pool):
    if pool['had'] and scores.due(pool['cache'], sorted(pool['wanted']), pool['now']):
        answer['refresh'] = dict(wanted=sorted(pool['wanted']))
    return answer


def _store(state_dir, area=None):
    try:
        return feedback.load(Path(state_dir), area)
    except Exception:  # feedback never breaks a pick
        return None


def _adjusted(pool, rated, item, work_kind, size_group, anchor):
    """A candidate with its feedback adjustment in `score`; the catalog score stays in `catalog_score`."""
    key, creator = pool['keys'][item['route']], pool['creators'][item['route']]
    family = scores.family_key(key)
    if item['route'] not in pool['named']:
        # An identity that only a score donor gave is not the model's own: recommend it, but it cannot be rated.
        return dict(item, catalog_score=item['score'], feedback=dict(sessions=0, adjustment=0.0))
    try:
        facts = rated(key=key, creator=creator, family=family, work_kind=work_kind, size_group=size_group,
                      anchor=anchor, now=pool['now'])
        delta = float(facts['adjustment'])
        if not math.isfinite(delta):
            raise ValueError('non_finite_adjustment')
    except Exception:  # any feedback problem means no adjustment for this candidate
        facts, delta = dict(sessions=0, adjustment=0.0), 0.0
    return dict(item, catalog_score=item['score'], score=item['score'] + delta, feedback=facts,
                catalog_id=dict(key=key, creator=creator, family=family))


def _is_author(item, pool, author):
    return author is not None and review.is_author(
        item, pool['keys'][item['route']], pool['labs'].get(item['route']), author)


def _is_independent(chosen, pool, author):
    return bool(chosen) and author is not None and author.lab is not None \
        and pool['labs'].get(chosen[0]['route']) not in (None, author.lab)


def _review_basis(chosen, pool, author, independent, qualified_other, other, qualifies, *, strict=False):
    if not chosen or author is None or independent:
        return None
    if strict and author.lab is not None:
        return 'quota'  # strict: no other lab could take the work, so the same lab did
    if qualifies is None or not qualifies(chosen[0]):
        return 'level'
    if qualified_other and not other and not _is_author(chosen[0], pool, author):
        return 'price'
    return 'level'


def _peer_prices(peers, pool):
    now = _clock(pool)
    prices = {}
    for item in peers:
        try:
            value, _ = _multiplier(pool['source'], item, now)
        except Exception:
            value = Fraction(1)
        prices[item['route']] = review.effective(item['price'], value)
    return prices


def _named_fallback(ordered, candidates, pool, qualifies, *, author=None, peers=(), qualified_other=(), other=(),
                    mark=None, strict=False):
    """Keep the baseline model order. Only subscription copies of one identity compete on price."""
    mark = len(pool['excluded']) if mark is None else mark
    groups = {}
    if author is not None and qualifies is not None:
        qualifying = [item for item in ordered if qualifies(item)]
        sequence = [item for item in qualifying if not _is_author(item, pool, author)] \
            + [item for item in qualifying if _is_author(item, pool, author)] + routing.strongest(candidates)
    else:
        sequence = ordered + ([] if not qualifies else routing.strongest(candidates))
    if strict:
        sequence = [item for item in sequence if not _is_author(item, pool, author)]  # strict: never the author
    for item in sequence:
        identity = item['key'], pool['creators'][item['route']]
        groups.setdefault(identity, {})[item['route']] = item
    by_route = {item['route']: item for item in candidates}
    lost, checked = set(), 0
    for copies in groups.values():
        for failure in pool['excluded'][checked:]:
            if failure['reason'] == 'account_changed' and failure['route'] in by_route:
                lost.add(_binding(by_route[failure['route']]))
            by_route.pop(failure['route'], None)
        checked = len(pool['excluded'])
        group = [item for route, item in copies.items() if route in by_route and _binding(item) not in lost]
        if not group:
            continue
        chosen = _settle(group, pool, _any_copy)
        if chosen:
            independent = _is_independent(chosen, pool, author)
            basis = _review_basis(chosen, pool, author, independent, qualified_other, other, qualifies, strict=strict)
            excluded_here = {entry['route'] for entry in pool['excluded'][mark:]}
            surviving = [item for item in peers if item['route'] not in excluded_here] if author is not None else []
            return chosen, not qualifies or not qualifies(chosen[0]), independent, group, _any_copy, basis, surviving
    return [], False, False, None, None, None, []


def _any_copy(item):
    return True  # Membership in a named fallback group, not a quality claim.


def _strict_below(candidates, pool, author, mark):
    """Strict review with no pick at level: the best non-author route at any level, other labs first. Returns the
    `_choose` answer, so the caller returns it as is."""
    gone = {entry['route'] for entry in pool['excluded'][mark:]}
    ordered = review.strict_order([item for item in routing.strongest(candidates) if item['route'] not in gone],
                                  pool['labs'], author.lab)
    chosen = _confirm(ordered, pool, 3)
    independent = _is_independent(chosen, pool, author)
    basis = _review_basis(chosen, pool, author, independent, [], [], None, strict=True)
    return chosen, True, independent, None, None, basis, []


def _choose(candidates, level, anchor, pool, reviewing, author, strict_lab=False):
    strict = strict_lab and reviewing is not None
    if strict:
        candidates = [item for item in candidates if not _is_author(item, pool, author)]  # the author never competes
    ordered = routing.order(candidates, level, anchor) if anchor is not None else []
    below = False
    if not ordered and candidates:
        ordered, below = routing.strongest(candidates), True
    qualifies = None if below else lambda item: item['score'] >= routing.bars(anchor)[level - 1] - routing.TOLERANCE
    independent, chosen, group = False, [], None  # `group`: the balanced decision group a usage read may serve
    mark = len(pool['excluded'])
    peers, qualified_other, other = [], [], []
    if reviewing is not None and not below:
        qualifying = [item for item in ordered if qualifies(item)]
        peers = [item for item in qualifying if not _is_author(item, pool, author)]
        if author is not None and author.lab is not None \
                and any(pool['labs'].get(item['route']) not in (None, author.lab) for item in peers):
            qualified_other, other = review.split(peers, pool['labs'], author.lab, _peer_prices(peers, pool),
                                                  band=math.inf if strict else usage_balance.BAND)
        if other:
            chosen = _settle(other, pool, qualifies)
            independent = _is_independent(chosen, pool, author)
            if chosen:
                group = other
        if pool.get('included') and not independent:
            return _named_fallback(qualifying, candidates, pool, qualifies, author=author, peers=peers,
                                   qualified_other=qualified_other, other=other, mark=mark, strict=strict)
        if not chosen:
            excluded_step6 = {entry['route'] for entry in pool['excluded'][mark:]}
            peers_left = [item for item in peers if item['route'] not in excluded_step6]
            if peers_left:
                chosen = _settle(peers_left, pool, qualifies)
                independent = _is_independent(chosen, pool, author)
                if chosen:
                    group = peers_left
        if not chosen and strict:
            return _strict_below(candidates, pool, author, mark)
        if not chosen:
            excluded_here = {entry['route'] for entry in pool['excluded'][mark:]}
            chosen = _confirm([item for item in qualifying if item['route'] not in excluded_here], pool, 3, qualifies)
            independent = _is_independent(chosen, pool, author)
    elif pool.get('included') and below:
        return _named_fallback(ordered, candidates, pool, qualifies, author=author, mark=mark, strict=strict)
    elif reviewing is not None:
        if strict:
            return _strict_below(candidates, pool, author, mark)
        chosen = _confirm(ordered, pool, 3, qualifies)
        independent = _is_independent(chosen, pool, author)
    else:
        chosen, group = _settle(ordered, pool, qualifies), ordered
    if qualifies and not any(qualifies(item) for item in chosen):
        chosen = []
    if pool.get('included'):
        if not chosen and candidates:
            return _named_fallback([], candidates, pool, qualifies, author=author, mark=mark, strict=strict)
        below = bool(chosen) and not qualifies(chosen[0])
    if reviewing is None:
        return chosen, below, False, group, qualifies, None, []
    excluded_here = {entry['route'] for entry in pool['excluded'][mark:]}
    surviving = [item for item in peers if item['route'] not in excluded_here]
    basis = _review_basis(chosen, pool, author, independent, qualified_other, other, qualifies, strict=strict)
    return chosen, below, independent, group, qualifies, basis, surviving


def _reconsider(pool, wanted, held, *, needs_more, cancelled):
    eligible = routing_observations.reconsider_quota(pool['source'], wanted, held, lambda: _clock(pool),
                                                      needs_more=needs_more, cancelled=cancelled,
                                                      excluded=pool['excluded'])
    if eligible:
        fresh = pool['rechecked'] = {item['route'] for item in eligible}
        pool['excluded'][:] = [entry for entry in pool['excluded'] if entry['route'] not in fresh]
        pool.update(kept=pool['kept'] + len(eligible), reason=None, now=_clock(pool))
    return eligible


def _public(item):
    """A pick as the caller sees it."""
    hidden = ('_quota_evidence', 'key') + antigravity.PRIVATE  # `key` only lets ranking pair copies of one model
    return {key: value for key, value in item.items() if key not in hidden}


def _select(request, level, constraints, *, state_dir, source, fetch, now, unmatched, seen, cancelled, rules=None,
            strict_lab=False):
    pool = _candidates(request['models'], level, constraints, request['task'].get('context_tokens', 0),
                       state_dir=state_dir, source=source, fetch=fetch, fixed=now, task=request['task'], seen=seen,
                       work_kind=request['work_kind'], rules=rules)
    if pool['allkeys'] is not None:
        unmatched = _unmatched(pool['routed'], pool['allkeys'], constraints.get('excluded_models', []), rules)
    details = _reported(unmatched)
    details.update(pool.get('details', {}))
    held = pool.get('held', [])
    if pool['reason'] and not held:
        details.update(routing_observations.cooldown_details(pool['source'], Path(state_dir), pool['now'],
                                                             pool['excluded'], []))
        details.update(routing_observations.quota_retry_details(pool['source'], pool['routed'], pool['now'],
                                                                pool['excluded']))
        return result('no_selection', pool['reason'], level=level, excluded=pool['excluded'], **details)
    anchor = scores.anchor(pool['cache'])
    size = routing.size_group(request['task'])
    area = request.get('area')
    rated = partial(feedback.for_area, _store(state_dir), None if area is None else _store(state_dir, area), area)
    kind, reviewing = request['work_kind'], request.get('reviewing')
    strict = strict_lab and reviewing is not None
    author = review_author(reviewing, request['models'], state_dir=state_dir, rules=rules) \
        if reviewing is not None else None
    lab = author.lab if author is not None else None
    candidates = [_adjusted(pool, rated, item, kind, size, anchor) for item in pool['candidates']]
    chosen, below, independent, group, qualifies, basis, peers = _choose(
        candidates, level, anchor, pool, reviewing, author, strict_lab=strict_lab)
    if held and (not chosen or below or reviewing is not None and not independent):
        withheld = [_adjusted(pool, rated, item, kind, size, anchor) for item in held]
        floor = routing.bars(anchor)[level - 1] - routing.TOLERANCE if anchor is not None else math.inf
        clearing = [item for item in (routing.order(withheld, level, anchor) if anchor is not None else [])
                    if item['score'] >= floor]
        preferred, non_author = set(), []
        if reviewing is not None:
            non_author = [item for item in clearing if not _is_author(item, pool, author)]
            peer_prices = _peer_prices(peers, pool) if peers else {}
            preferred = review.held_preferred(non_author, pool['labs'], lab, peer_prices,
                                              band=math.inf if strict else usage_balance.BAND)
        if chosen and not below:
            clearing = [item for item in clearing if item['route'] in preferred]
        elif not chosen and not clearing:
            clearing = routing.strongest(withheld)
        elif reviewing is not None and clearing:
            clearing = ([item for item in clearing if item['route'] in preferred]
                        + [item for item in non_author if item['route'] not in preferred]
                        + [item for item in clearing if _is_author(item, pool, author)])
        if strict:
            clearing = [item for item in clearing if not _is_author(item, pool, author)]
        if clearing:
            viable = {item['route'] for item in clearing}

            def needs_more(reopened):
                names = {item['route'] for item in reopened}
                if preferred:
                    return 0 if names & preferred else 1 if names & viable else 2
                return int(not names & viable)

            additions = _reconsider(pool, clearing, withheld, needs_more=needs_more, cancelled=cancelled)
            if additions:
                drifted = {entry['route'] for entry in pool['excluded'] if entry['reason'] == 'account_changed'}
                candidates = [item for item in candidates if item['route'] not in drifted] + additions
                pool['candidates'] = candidates
                chosen, below, independent, group, qualifies, basis, peers = _choose(
                    candidates, level, anchor, pool, reviewing, author, strict_lab=strict_lab)
    left = [item for item in candidates if item['route'] not in {entry['route'] for entry in pool['excluded']}]
    only_author = strict and not chosen and bool(left) and all(_is_author(item, pool, author) for item in left)
    reason = None if chosen else 'only_author' if only_author else pool['reason'] or _empty_reason(pool)
    details.update(routing_observations.cooldown_details(pool['source'], Path(state_dir), _clock(pool),
                                                         pool['excluded'], chosen))
    details.update(routing_observations.quota_retry_details(pool['source'], pool['routed'], _clock(pool),
                                                            pool['excluded']))
    public = [_public(item) for item in chosen]
    answer = result('selected' if chosen else 'no_selection', reason, level=level, excluded=pool['excluded'],
                     route=public[0] if public else None, alternatives=public[1:], below_level=below and bool(chosen),
                    **details)
    if chosen:
        answer['size_group'] = size
    if reviewing is not None:
        answer['reviewer_independent'] = independent and bool(chosen)
        if chosen and not independent and basis is not None:
            answer['reviewer_basis'] = basis
    if reviewing is not None:
        plans = _usage_refresh(peers, pool, qualifies, band=False) if chosen else []
    else:
        plans = _usage_refresh(group, pool, qualifies) if chosen and group is not None else []
    if 'chatgpt' not in plans and _paused_usage_refresh(held, pool):
        plans = sorted(plans + ['chatgpt'])
    if plans:
        answer['usage_refresh'] = plans  # internal: the plugin strips it and schedules one bounded background read
    return _refresh_flag(answer, pool)


def _entry_identity(entry, state_dir, rules=None):
    """(creator, key) of a routable model entry, or None. Given rules come first, so the default rules keep a provider
    both sets name (a subscription's own model keeps its fixed lab)."""
    found = routing_paths.routes([entry], list(rules or []) + routing_paths.load_rules()['paths'])
    if len(found) != 1:
        return None
    return _identify(found[0]['path'], found[0]['model'], found[0]['model_id'], state_dir)


def _model_identity(model, state_dir):
    """(creator or None, key) of a raw session model, whatever its provider: the same rule a routed entry gets.
    Off-plan models only name a rater; they never become eligible for selection."""
    try:
        found = routing_paths.routes([dict(provider=model['provider'], id=model['id'], model=None, family=None,
                                           variants=[], context=None, released=0)])
    except Exception:
        found = []
    path = found[0]['path'] if found else None
    return _identify(path, model['id'], model['id'], state_dir)


def _identity(entry, model, state_dir, rules=None):
    """The rater's one identity: the routed entry's when it routes, else the one derived from the session model."""
    try:
        named = _entry_identity(entry, state_dir, rules) if entry is not None else None
    except Exception:
        named = None
    if named is None and model is not None:
        try:
            named = _model_identity(model, state_dir)
        except Exception:
            named = None
    return named


def rater_id(entry, *, state_dir, model=None):
    """The creator and key of the model that rates, or None when it cannot be named. Never raises."""
    creator, key = _identity(entry, model, state_dir) or (None, None)
    if not (feedback._text(feedback.LAB, creator) and feedback._text(feedback.MODEL, key)):
        return None
    return dict(creator=creator, key=key)


def _claude_known(model_id, key, state_dir):
    """True when the native catalog resolves this Claude alias or the score cache holds the key. A bare alias that
    neither knows is no version: its author is its own route ref alone."""
    try:
        catalog = native_catalog.stored(Path(state_dir) / 'router.json', 'claude-code')
        if any(item['alias'] == model_id and item['resolved'] for item in (catalog or {}).get('models', [])):
            return True
        return _creator(scores.load(Path(state_dir)), key) is not None
    except Exception:
        return False


def review_author(reviewing, models, *, state_dir, rules=None):
    """The author of the work a review names: its canonical lab (leading ~ dropped), version key and route ref.
    provider/creator/model names its creator and key; provider/model resolves through the one identity rule.
    Never raises."""
    ref = review.ref_of(reviewing)
    try:
        parts = reviewing.split('#', 1)[0].split('/')
        if len(parts) == 3:
            return review.Author(_known_lab(parts[1]), scores.version_key(scores.normalize(parts[2])), ref)
        provider, model_id = parts
        entry = next((item for item in models if type(item) is dict and item.get('provider') == provider
                      and item.get('id') == model_id), None)
        creator, key = _identity(entry, dict(provider=provider, id=model_id), state_dir, rules) or (None, None)
        if provider == 'claude-agent' and not _claude_known(model_id, key, state_dir):
            key = None
        return review.Author(_known_lab(creator), scores.version_key(key) if key else None, ref)
    except Exception:
        return review.Author(None, None, ref)


def _is_self(identity, rated):
    """True when the rater's identity is the rated model: same key, and same lab when both are known."""
    creator, key = identity
    return key == rated.get('key') and (creator is None or feedback._lab(creator) == feedback._lab(rated.get('creator')))


FEEDBACK_REQUIRED = {'v', 'rated', 'work_kind', 'size_group', 'rating', 'session'}
FEEDBACK_OPTIONAL = {'rater_entry', 'rater_model', 'comment', 'area'}


def _model_ok(model):
    return type(model) is dict and set(model) == {'provider', 'id'} \
        and all(type(value) is str and 0 < len(value) <= 256 for value in model.values())


def feedback_submit(request, *, state_dir, now=None):
    """Store one feedback card from a request; refused/invalid when its shape is wrong. Never raises."""
    if type(request) is not dict or type(request.get('v')) is not int or request['v'] != 1 \
            or not FEEDBACK_REQUIRED <= set(request) <= FEEDBACK_REQUIRED | FEEDBACK_OPTIONAL \
            or type(request.get('rated')) is not dict \
            or request.get('rater_entry') is not None and type(request.get('rater_entry')) is not dict \
            or request.get('rater_model') is not None and not _model_ok(request.get('rater_model')):
        return dict(state='refused', reason='invalid')
    entry, model = request.get('rater_entry'), request.get('rater_model')
    named = _identity(entry, model, state_dir)
    if named is not None and _is_self(named, request['rated']):
        return dict(state='refused', reason='self_rating')
    rater = None if named is None else rater_id(entry, state_dir=state_dir, model=model)
    card = dict(rated=request['rated'], rater=rater, work_kind=request['work_kind'],
                size_group=request['size_group'], rating=request['rating'], session=request['session'],
                comment=request.get('comment'), area=request.get('area'))
    return feedback.record(card, state_dir=Path(state_dir), now=int(time.time()) if now is None else now)
