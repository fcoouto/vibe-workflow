"""The local `agy acp` models: effort-suffixed ids from `agy models` fold into one route per backend model,
exposing its available thinking levels as variants. Pure mapping with no network or file I/O."""
from runtime.selection import routing

PATH = 'agy-acp-subscription'
PROVIDER = 'agy-acp'
# Fields that never leave a selector or council answer.
PRIVATE = ('targets', 'members', 'home')
# The pool carries several labs, so the creator comes from the backend id's leading token.
CREATORS = (('claude-', 'anthropic'), ('gemini-', 'google'), ('gemma-', 'google'), ('gpt-oss-', 'openai'))
GROUPS = (('claude', 'claude'), ('gpt', 'claude'), ('gemini', 'gemini-pro'))


def split(model_id):
    """`(backend base, effort or None)` of an `agy` model id; None for non-strings or empty text.
    The effort is the last hyphen segment when it is a known effort and at least one segment precedes it."""
    if type(model_id) is not str or not model_id:
        return None
    parts = model_id.split('-')
    effort = parts.pop() if len(parts) > 1 and parts[-1] in routing.EFFORTS else None
    base = '-'.join(parts)
    return (base, effort) if base else None


def base_of(model_id):
    """The backend base of an `agy` model id, or None when it is not one."""
    found = split(model_id)
    return None if found is None else found[0]


def creator_of(base):
    """The lab that made a backend model, or None when its leading token names none."""
    return next((creator for lead, creator in CREATORS if type(base) is str and base.startswith(lead)), None)


def group_of(base):
    """The `agy usage` quota group of a backend model: `claude`, `gemini-pro`, or None."""
    if type(base) is not str:
        return None
    for token, group in GROUPS:
        if token in base:
            return group
    return None


def fold(items):
    """One route per backend base, in the order each base first appears. Accepts either concrete effort-suffixed
    entries from `agy models` or pre-folded base entries carrying `variants`. Variant list follows `routing.EFFORTS`."""
    groups = {}
    for item in items:
        found = split(item['model'])
        if found is not None:
            groups.setdefault(found[0], []).append((found[1] or '', item))
    routes = []
    for base, group in groups.items():
        targets, variants = {}, set()
        for effort, item in group:
            if effort:
                targets.setdefault(effort, item['model'])
                variants.add(effort)
            else:
                targets.setdefault('', item['model'])
                for variant in item.get('variants') or ():
                    if variant in routing.EFFORTS:
                        variants.add(variant)
                        targets.setdefault(variant, f'{base}-{variant}')
        limits = [item['context_limit'] for _, item in group]
        routes.append(dict(group[0][1], route=f'{PATH}:{base}', model=base, model_id=base, family=None,
                           variants=[effort for effort in routing.EFFORTS if effort in variants],
                           context_limit=None if None in limits else min(limits), released=0, demand=None,
                           targets=targets, members=list(dict.fromkeys(item['model'] for _, item in group))))
    return routes


def target(route, effort):
    """The concrete id that runs `route` at `effort`; falls back to the base model when not mapped."""
    targets = route.get('targets') or {}
    return targets.get(effort or '', route.get('model'))


def concrete(route):
    """Every concrete id folded into `route`; none for a route of another path."""
    return list(route.get('members', ()))
