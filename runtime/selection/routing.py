"""Pure classification and strategy ranking; no task roster or execution authority."""
import math
import re

WORK_KINDS = ('implementation', 'review', 'investigation', 'planning', 'testing', 'writing')
# Areas a coding agent may name. A program may name one of its own; ratings then stay in that area alone.
CODING_AREAS = ('frontend', 'backend', 'data', 'infra')
AREA = re.compile(r'[a-z][a-z0-9-]{0,31}')
MAX_INTEGER = 2**53 - 1
MAX_ID = 256
MAX_CLOCK_DRIFT = 60
CONSTRAINT_FIELDS = ('excluded_models', 'included_models')
FACTS = {'files': ('1-2', '3+', 'cross-system'), 'spec': ('exact', 'prose', 'open'),
         'risk': ('reversible', 'shared', 'critical')}
BASE = dict(planning=3, review=2, investigation=2, implementation=1, testing=1, writing=1)
BAR = (0.55, 0.80, 1.0)
ANCHOR_RANK = 5
LONG_HOURS = 4
FRONTIER = 0.90
NEAR_SCORE = 0.97
NEAR_PRICE = 0.5
TOLERANCE = 1e-9
EFFORTS = ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')
# Each lab's own plan: the copy of a model there wins an exact tie with its copies on other plans.
HOME = {'anthropic': 'opencode-claude-subscription', 'openai': 'opencode-chatgpt-subscription',
        'google': 'agy-acp-subscription'}


def _text(value):
    return type(value) is str and 0 < len(value) <= MAX_ID and value.isprintable()


def _part(value):
    return _text(value) and '/' not in value


def area_ok(value):
    """Whether `value` can name an area; it becomes part of a file name."""
    return type(value) is str and AREA.fullmatch(value) is not None


def _amount(value):
    return type(value) is int and 0 <= value <= MAX_INTEGER


def _finite(value):
    return type(value) in (int, float) and math.isfinite(value) and abs(value) <= MAX_INTEGER


def _optional(value, check):
    return value is None or check(value)


def _hours(value):
    # Range first: math.isfinite raises OverflowError on huge ints, and a value in 0..100 is always finite.
    return type(value) in (int, float) and 0 <= value <= 100 and math.isfinite(value)


def task_level(work_kind, task):
    if work_kind not in BASE or type(task) is not dict \
            or set(task) - {*FACTS, 'context_tokens', 'estimate_agentic_effort_hours'}:
        raise ValueError('invalid_request')
    tokens = task.get('context_tokens', 0)
    if type(tokens) is not int or not 0 <= tokens <= 10**9:
        raise ValueError('invalid_request')
    if 'estimate_agentic_effort_hours' in task and not _hours(task['estimate_agentic_effort_hours']):
        raise ValueError('invalid_request')
    levels = [BASE[work_kind]]
    exact = task.get('spec') == 'exact'
    for fact, values in FACTS.items():
        if task.get(fact) not in values:
            raise ValueError('invalid_request')
        level = values.index(task[fact]) + 1
        if exact and fact == 'files' and task[fact] == '3+':
            level = 1
        if exact and fact == 'risk' and work_kind in ('implementation', 'testing'):
            level = 1
        levels.append(level)
    return max(levels)


def check_constraints(constraints):
    if type(constraints) is not dict or set(constraints) - set(CONSTRAINT_FIELDS):
        raise ValueError('invalid_request')
    for value in constraints.values():
        if type(value) is not list or len(value) > 256 or not all(_text(item) for item in value):
            raise ValueError('invalid_request')
    if 'included_models' in constraints:
        entries = constraints['included_models']
        if not entries:
            raise ValueError('invalid_request')
        for entry in entries:
            model, sep, effort = entry.partition('#')
            if not all(part.strip() for part in model.split('/')) or sep and (
                    not effort.strip() or '#' in effort or '/' in effort):
                raise ValueError('invalid_request')
    return {key: list(value) for key, value in constraints.items()}


def price(input_per_m, output_per_m):
    return (3 * input_per_m + output_per_m) / 4


def size_group(task):
    return 'long' if task.get('estimate_agentic_effort_hours', 0) >= LONG_HOURS else 'short'


def effort_for(level, variants, long=False, work_kind=None):
    # Writing (and a caller with no work kind, such as council seats) follows the level; every other kind starts at high.
    base = ('medium', 'medium', 'high')[level - 1] if work_kind in (None, 'writing') else 'high'
    target = EFFORTS.index(base) + (1 if long else 0)
    known = sorted(EFFORTS.index(v) for v in variants if v in EFFORTS)
    if not known:
        return None
    above = [i for i in known if i >= target]
    return EFFORTS[above[0] if above else known[-1]]


def bars(anchor):
    return tuple(anchor * bar for bar in BAR)


def order(candidates, level, anchor):
    floor = bars(anchor)[level - 1] - TOLERANCE
    ok = [item for item in candidates if item['score'] >= floor]
    if not ok:
        return []
    cheapest = min(item['price'] for item in ok)
    near = [item for item in candidates if item['score'] >= NEAR_SCORE * floor
            and item['price'] <= NEAR_PRICE * cheapest]
    picked = {item['route']: item for item in ok + near}.values()
    return _home_first(sorted(picked, key=_cheapest_first), _tier)


def by_effective_price(ordered, effective):
    """`ordered` sorted by `effective[route]`, then the `_tier` tie-breaks; home copies lead within each run of equal
    effective price and tie-breaks. The effective price replaces the raw price, so home first applies only to ties."""
    def tier(item):
        return (effective[item['route']], *_tier(item)[1:])
    return _home_first(sorted(ordered, key=lambda item: (*tier(item), item['route'])), tier)


def strongest(candidates):
    return _home_first(sorted(candidates, key=_strongest_first), lambda item: (-item['score'], *_tier(item)))


def _cheapest_first(item):
    return *_tier(item), item['route']


def _tier(item):
    # At equal price and score, an own score ranks before a family-borrowed one.
    return item['price'], -item['score'], item.get('score_source') == 'family', -item['released']


def _home_first(ordered, tier):
    """`ordered` with each model's home copy moved ahead of its same-key copies within a run of equal `tier`. Copies
    only trade their own slots, so every other position (unlike models tie by route name) stays where it was."""
    result, start = list(ordered), 0
    while start < len(result):
        end = start + 1
        while end < len(result) and tier(result[end]) == tier(result[start]):
            end += 1
        slots = {}
        for index in range(start, end):
            if result[index].get('key') is not None:
                slots.setdefault(result[index]['key'], []).append(index)
        for indexes in slots.values():
            copies = sorted((result[index] for index in indexes), key=lambda item: not item.get('home', False))
            for index, item in zip(indexes, copies):
                result[index] = item
        start = end
    return result


def _identity(item, bases):
    creator = item['creator']
    key = '-'.join(part for part in item['key'].split('-') if not (part.isdigit() and len(part) >= 8))
    # A tier of a model (`-fast`, `-free`) is that model: same lab, a suffix without digits and the same score.
    # A sibling with its own score (`-mini`, `-pro`) or a step in digits is a different model.
    tiers = [base for (owner, base), scores in bases.items() if owner == creator and key.startswith(base + '-')
             and not any(ch.isdigit() for ch in key[len(base) + 1:]) and item['score'] in scores]
    return creator, min(tiers, key=len) if tiers else key


def _strongest_first(item):
    return -item['score'], *_cheapest_first(item)


def seats(candidates):
    """Council seat order: frontier models one per lab, then the rest of the frontier, then the strongest below."""
    bases = {}
    for item in candidates:
        bases.setdefault(_identity(item, {}), set()).add(item['score'])
    kept = {}
    for item in strongest(candidates):
        kept.setdefault(_identity(item, bases), item)
    ranked = sorted(kept.values(), key=_strongest_first)
    floor = FRONTIER * max((item['score'] for item in ranked), default=0)
    first, labs = [], set()
    for item in ranked:
        if item['score'] >= floor and item['creator'] is not None and item['creator'] not in labs:
            first.append(item)
            labs.add(item['creator'])
    return first + [item for item in ranked if all(item is not seated for seated in first)]
