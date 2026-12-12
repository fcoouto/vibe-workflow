"""The opencode-antigravity-auth plugin's models: effort lives in the model id, so the ids of one backend model fold
into one route whose variants are the efforts on offer. Pure naming; no account, quota or network access."""
from runtime import routing

PATH = 'opencode-antigravity-subscription'
PREFIX = 'antigravity-'
TIERED = 'tiered'
# Fields that never leave a selector or council answer.
PRIVATE = ('targets', 'members', 'home')
# The pool carries several labs, so the creator comes from the backend id's leading token.
CREATORS = (('claude-', 'anthropic'), ('gemini-', 'google'), ('gemma-', 'google'), ('gpt-oss-', 'openai'))


def split(model_id):
    """`(backend base, effort or None, tiered)` of a plugin model id; None for any other id. The effort is the last
    hyphen segment when it is a known effort. A `tiered` segment just before it belongs to neither. An id that ends
    in a bare `-tiered` is a tier router, which the plugin drops, so it names no model."""
    if type(model_id) is not str or not model_id.startswith(PREFIX):
        return None
    parts = model_id[len(PREFIX):].split('-')
    effort = parts.pop() if len(parts) > 1 and parts[-1] in routing.EFFORTS else None
    tiered = parts[-1] == TIERED
    if tiered:
        if effort is None:
            return None
        parts.pop()
    base = '-'.join(parts)
    return (base, effort, tiered) if base else None


def base_of(model_id):
    """The backend base of any concrete id, or None when it is not one."""
    found = split(model_id)
    return None if found is None else found[0]


def creator_of(base):
    """The lab that made a backend model, or None when its leading token names none."""
    return next((creator for lead, creator in CREATORS if type(base) is str and base.startswith(lead)), None)


def fold(items):
    """One route per backend base, in the order each base first appears. Each keeps `targets` (effort, or '' for
    none, to the concrete id to run) and `members` (every concrete id folded in). A plain id is the target of its
    effort; a tiered id only for an effort the base offers nowhere else."""
    groups = {}
    for item in items:
        found = split(item['model'])
        if found is not None:
            groups.setdefault(found[0], []).append((found[2], found[1] or '', item))
    routes = []
    for base, group in groups.items():
        targets = {}
        for _, effort, item in sorted(group, key=lambda member: member[0]):
            targets.setdefault(effort, item['model'])
        limits = [item['context_limit'] for _, _, item in group]
        model = PREFIX + base
        routes.append(dict(group[0][2], route=f'{PATH}:{model}', model=model, model_id=base, family=None,
                           variants=[effort for effort in routing.EFFORTS if effort in targets],
                           context_limit=None if None in limits else min(limits), released=0, demand=None,
                           targets=targets, members=list(dict.fromkeys(item['model'] for _, _, item in group))))
    return routes


def target(route, effort):
    """The concrete id that runs `route` at `effort`; None names the id without one."""
    return route['targets'][effort or '']


def concrete(route):
    """Every concrete id folded into `route`; none for a route of another path."""
    return list(route.get('members', ()))
