"""Council roster check and seat pick; never dispatch, admit, reserve or retry."""
from pathlib import Path
import time

from runtime.plans.antigravity import route as antigravity
from runtime.selection import routing, routing_paths, scores, selector
from runtime.accounts import routing_observations

MAX_SEATS = 5


def roster(request, *, state_dir, source=None, now=None, cancelled=None):
    if type(request) is not dict or set(request) != {'v', 'models'} or type(request['v']) is not int \
            or request['v'] != 1 or type(request['models']) is not list \
            or not 1 <= len(request['models']) <= MAX_SEATS:
        raise ValueError('invalid_request')
    models = request['models']
    # Each seat keeps the route of its own model: several named models can fold into one route.
    found = [routing_paths.routes([model]) for model in models]
    if any(len(own) != 1 for own in found):
        raise ValueError('invalid_request')  # A model that is not on a plan has no seat.
    found = [own[0] for own in found]
    state_dir, fixed = Path(state_dir), now
    if not state_dir.is_absolute() or state_dir.is_symlink():
        raise ValueError('invalid_request')
    unique = {}
    for item in found:
        unique.setdefault(item['route'], item)
    routes = list(unique.values())
    source = source if source is not None else routing_observations.LocalSource(state_dir / 'router.json')
    source.acquire_billing(routes, int(time.time()) if fixed is None else fixed)
    # Readers stamp the facts they just acquired, so an earlier clock would see them as future.
    def clock():
        return int(time.time()) if fixed is None else fixed

    paused = []
    kept, excluded = routing_observations.eligible(routes, source, clock(), paused=paused)
    reopened = set()
    if paused:
        added = routing_observations.reconsider_quota(source, paused, paused, clock,
                                                       needs_more=lambda items: len(paused) - len(items),
                                                       cancelled=cancelled, excluded=excluded)
        kept.extend(added)
        reopened = {item['route'] for item in added}
        excluded = [entry for entry in excluded if entry['route'] not in reopened]
    if kept:
        pool = dict(source=source, fixed=fixed, excluded=excluded, rechecked=reopened)
        kept = selector._confirm(kept, pool, len(kept))
    status = {item['route']: ('ok', item['paid_overflow']) for item in kept}
    status.update({item['route']: ('billing_unverified' if item['reason'] == 'account_changed' else item['reason'], None)
                   for item in excluded})
    seats = [dict(provider=model['provider'], id=model['id'], status=status[item['route']][0],
                  paid_overflow=status[item['route']][1]) for model, item in zip(models, found)]
    details = routing_observations.cooldown_details(source, state_dir, clock(), excluded, kept)
    details.update(routing_observations.quota_retry_details(source, routes, clock(), excluded))
    return dict(state='checked', seats=seats, admission=False, reservation=False, spend_permit=False, **details)


def pick(request, *, state_dir, source=None, fetch=None, now=None, cancelled=None):
    """Seats by the council rule, on Smart Router's shared selection core at level 3."""
    if type(request) is not dict or set(request) != {'v', 'count', 'models'} or type(request['v']) is not int \
            or request['v'] != 1 or type(request['count']) is not int or not 1 <= request['count'] <= MAX_SEATS:
        raise ValueError('invalid_request')
    count = request['count']
    pool = selector._candidates(request['models'], 3, {}, 0, state_dir=state_dir, source=source, fetch=fetch,
                                fixed=now)
    def seat_candidate(item):
        return dict(item, key=pool['keys'][item['route']], creator=pool['creators'][item['route']])

    found = [seat_candidate(item) for item in pool['candidates']]
    chosen = selector._confirm(routing.seats(found), pool, count)
    if len(chosen) < count and pool.get('held'):
        withheld = [seat_candidate(item) for item in pool['held']]
        def needs_more(items):
            return max(0, count - len(routing.seats(chosen + items)))

        added = selector._reconsider(pool, withheld, withheld, needs_more=needs_more, cancelled=cancelled)
        if added:
            pool['candidates'].extend(added)
            chosen = selector._confirm(routing.seats(chosen + added), pool, count)
    reason = pool['reason'] or (None if len(chosen) == count else 'fewer_seats' if chosen
                                else selector._empty_reason(pool))
    def seat(item):
        # An Antigravity seat names the concrete id that already carries its effort, so it has no variant.
        name, variant = item['model'], item['effort']
        if item['path'] == antigravity.PATH:
            name, variant = antigravity.target(item, variant), None
        return dict(provider=item['provider'], id=name, variant=variant, score=item['score'],
                    score_source=item['score_source'], creator=item['creator'], paid_overflow=item['paid_overflow'])

    seats = [seat(item) for item in chosen]
    answer = dict(state='picked', reason=reason, seats=seats, excluded=pool['excluded'],
                   attribution=scores.ATTRIBUTION, admission=False, reservation=False, spend_permit=False)
    answer.update(routing_observations.cooldown_details(pool['source'], Path(state_dir), selector._clock(pool),
                                                        pool['excluded'], chosen))
    answer.update(routing_observations.quota_retry_details(pool['source'], pool['routed'], selector._clock(pool),
                                                           pool['excluded']))
    return selector._refresh_flag(answer, pool)
