"""Feedback cards between models: one bounded private store and the capped adjustment it feeds.

Never raises: a damaged store reads as empty, an unsafe one refuses writes.
"""
from pathlib import Path
import math
import re

from runtime.selection import routing
from runtime.selection import scores
from runtime import storage

FILE = 'router-feedback.json'
LOCK = '.feedback.lock'
HALF_LIFE = 30 * 86400
MIN_SESSIONS = 3
MAX_KEYS = 400
MAX_AREAS = 32  # areas named by programs; a name per job would add files for ever and never reach 3 sessions
MAX_VOTES = 5000
MAX_SESSIONS = 10
MAX_COMMENTS = 3
COMMENT_MAX = 280
SIZE_GROUPS = ('short', 'long')
SAME_LAB_WEIGHT = 0.5
FAMILY_WEIGHT = 0.5
MIN_WEIGHT = 1.5  # votes left after fading, below which old ratings say nothing
CAP = 0.10  # of the anchor score, either way
MIN_PEER_WEIGHT = 0.5
MEASURED_CAP = 0.60  # a cheap model that keeps failing a program's jobs has to lose the pick, and price comes first
WEIGHT_MAX = 10 ** 6  # a sanity bound on stored totals, far above any real count
AT_MAX = 10 ** 15  # a sanity bound on stored times (seconds)
LAB = re.compile(r'~?[a-z0-9][a-z0-9-]{0,63}')
MODEL = re.compile(r'[a-z0-9][a-z0-9-]{0,127}')
FAMILY = re.compile(r'[a-z0-9-]{0,128}')
SESSION = re.compile(r'[0-9a-fA-F]{16,64}')


def _lab(value):
    """A lab for comparison: scores treats `lab` and `~lab` as the same lab."""
    return value[1:] if type(value) is str and value.startswith('~') else value


def _text(pattern, value):
    return type(value) is str and pattern.fullmatch(value) is not None


def _bounded(value, limit):
    """A finite number in [0, limit]. Range-checked first, so huge ints never reach float conversion."""
    return type(value) in (int, float) and 0 <= value <= limit


def _at(value):
    return type(value) is int and 0 <= value <= AT_MAX


def _names(area):
    """The file and lock of one store. An area has files of its own, in the same format: a version that knows no
    areas would take an unknown entry in the general store for damage and replace that store."""
    return (FILE, LOCK) if area is None else (f'router-feedback.{area}.json', f'.feedback.{area}.lock')


def _factor(at, now):
    return 0.5 ** (max(0, now - at) / HALF_LIFE)


def _store_key(creator, key, work_kind, size_group):
    return f'{_lab(creator)}/{key}|{work_kind}|{size_group}'


def _pair_ok(text):
    """A `creator/key` string with valid parts."""
    lab, slash, model = text.partition('/') if type(text) is str else ('', '', '')
    return bool(slash and LAB.fullmatch(lab) and MODEL.fullmatch(model))


def _parse_key(name):
    """(lab, model key, work kind, size group) of a stored key, or None when malformed."""
    parts = name.split('|') if type(name) is str else []
    if len(parts) != 3 or not _pair_ok(parts[0]) or parts[1] not in routing.WORK_KINDS \
            or parts[2] not in SIZE_GROUPS:
        return None
    lab, _, model = parts[0].partition('/')
    return _lab(lab), model, parts[1], parts[2]


def _clamp(entry):
    """Keep the rating total in its exact range, 0 <= wr <= 5 * w, after every write-side change."""
    entry['wr'] = min(max(entry['wr'], 0.0), 5 * entry['w'])


def _entry_ok(name, entry):
    parsed = _parse_key(name)
    if parsed is None or type(entry) is not dict:
        return False
    w, wr, sessions, comments = entry.get('w'), entry.get('wr'), entry.get('sessions'), entry.get('comments')
    return _bounded(w, WEIGHT_MAX) and _bounded(wr, 5 * WEIGHT_MAX) and wr <= 5 * w \
        and _at(entry.get('at')) \
        and _text(FAMILY, entry.get('family')) and entry['family'] == scores.family_key(parsed[1]) \
        and type(sessions) is list and len(sessions) <= MAX_SESSIONS \
        and all(_text(SESSION, item) for item in sessions) \
        and type(comments) is list and len(comments) <= MAX_COMMENTS \
        and all(type(item) is str and len(item) <= COMMENT_MAX for item in comments) \
        and (entry.get('last_rater') is None or _pair_ok(entry['last_rater']))


def _vote_ok(name, at):
    parts = name.split('|') if type(name) is str else []
    return len(parts) == 3 and _text(SESSION, parts[0]) and _pair_ok(parts[1]) \
        and parts[2] in routing.WORK_KINDS and _at(at)


def _valid(value):
    """The store when every field has its specified shape and bound, else None (the caller treats it as damaged)."""
    if type(value) is not dict or type(value.get('version')) is not int or value['version'] != 1 \
            or type(value.get('keys')) is not dict or type(value.get('votes')) is not dict:
        return None
    keys, votes = value['keys'], value['votes']
    if len(keys) > MAX_KEYS or len(votes) > MAX_VOTES:
        return None
    if not all(_entry_ok(name, entry) for name, entry in keys.items()):
        return None
    if not all(_vote_ok(name, at) for name, at in votes.items()):
        return None
    return value


def _read(path):
    """The store, or None when missing or damaged. Raises StorageError when the file is unsafe."""
    try:
        info = storage.private(path)
    except FileNotFoundError:
        return None
    if info.st_size > storage.MAX_FILE:
        return None
    try:
        value = storage.read_json(path)
    except storage.StorageError:
        raise
    except (ValueError, RecursionError):
        return None
    return _valid(value)


def load(state_dir, area=None):
    """The general store or an area's, or None when missing, damaged, unsafe or unreadable. Never raises."""
    try:
        return _read(Path(state_dir) / _names(area)[0])
    except Exception:  # any read problem means no adjustment, never an error in a pick
        return None


def _card(card):
    """The card's fields as a dict, or None when any field is missing or out of range."""
    if type(card) is not dict or type(card.get('rated')) is not dict:
        return None
    rated, rater = card['rated'], card.get('rater')
    session, comment, area = card.get('session'), card.get('comment'), card.get('area')
    if not (_text(LAB, rated.get('creator')) and _text(MODEL, rated.get('key'))
            and _text(FAMILY, rated.get('family')) and rated['family'] == scores.family_key(rated['key'])
            and card.get('work_kind') in routing.WORK_KINDS
            and card.get('size_group') in SIZE_GROUPS and type(card.get('rating')) is int
            and 0 <= card['rating'] <= 5 and _text(SESSION, session)
            and (comment is None or type(comment) is str and len(comment) <= COMMENT_MAX)
            and (area is None or routing.area_ok(area))):
        return None
    if rater is not None and not (type(rater) is dict and _text(LAB, rater.get('creator'))
                                  and _text(MODEL, rater.get('key'))):
        return None
    return dict(
        creator=_lab(rated['creator']), key=rated['key'], family=rated['family'],
        rater=None if rater is None else (_lab(rater['creator']), rater['key']),
        work_kind=card['work_kind'], size_group=card['size_group'], rating=card['rating'],
        session=session.lower(), comment=comment or None, area=area,
    )


def _refused(reason):
    return dict(state='refused', reason=reason)


def _trim(mapping, keep, rank):
    """Drop the oldest entries, by rank, until at most `keep` remain."""
    for name in sorted(mapping, key=rank)[:max(0, len(mapping) - keep)]:
        del mapping[name]


def _record(card, state_dir, now):
    clean = _card(card)
    if clean is None:
        return _refused('invalid')
    if clean['rater'] == (clean['creator'], clean['key']):
        return _refused('self_rating')
    area = clean['area']
    # Coding in an area is still coding, so it counts in general too. Work a program names itself is not.
    stores = [area] if area is None or area not in routing.CODING_AREAS else [None, area]
    if area is not None and area not in routing.CODING_AREAS and not (state_dir / _names(area)[0]).exists() \
            and len({path.name for path in state_dir.glob('router-feedback.*.json')}
                    - {_names(name)[0] for name in routing.CODING_AREAS}) >= MAX_AREAS:
        return _refused('too_many_areas')
    answers = [_kept(clean, state_dir, int(now), store) for store in stores]
    return next((answer for answer in answers if answer['state'] == 'recorded'), answers[0])


def _kept(clean, state_dir, now, area):
    """The answer of one store. A store that cannot be written never hides what the other one kept."""
    try:
        return _record_in(clean, state_dir, now, area)
    except storage.StorageError as error:
        return _refused('store_full' if str(error) == 'observation_store_full' else 'store_unsafe')
    except Exception:  # the reason names the failure class without hiding it as "unsafe"
        return _refused('store_error')


def _record_in(clean, state_dir, now, area):
    creator, key = clean['creator'], clean['key']
    file, lock = _names(area)
    with storage._locked(Path(state_dir) / file, lock=lock) as path:
        store = _read(path) or dict(version=1, keys={}, votes={})
        vote = f"{clean['session']}|{creator}/{key}|{clean['work_kind']}"
        if vote in store['votes']:
            return _refused('already_rated')
        skey = _store_key(creator, key, clean['work_kind'], clean['size_group'])
        entry = store['keys'].get(skey)
        if entry is None:
            _trim(store['keys'], MAX_KEYS - 1, lambda name: store['keys'][name]['at'])
            entry = store['keys'][skey] = dict(w=0.0, wr=0.0, at=now, family=clean['family'],
                                               sessions=[], comments=[], last_rater=None)
        factor = _factor(entry['at'], now)
        entry['w'] = entry['w'] * factor
        entry['wr'] = entry['wr'] * factor
        entry['at'] = now
        rater = clean['rater']
        by_program = area is not None and area not in routing.CODING_AREAS
        weight = 1.0 if by_program or rater is not None and rater[0] != creator else SAME_LAB_WEIGHT
        entry['w'] += weight
        entry['wr'] += weight * clean['rating']
        if entry['w'] > WEIGHT_MAX:  # scale both totals together: the mean stays
            scale = WEIGHT_MAX / entry['w']
            entry['w'] = float(WEIGHT_MAX)
            entry['wr'] *= scale
        _clamp(entry)
        entry['family'] = clean['family']
        if clean['session'] not in entry['sessions']:
            entry['sessions'] = (entry['sessions'] + [clean['session']])[-MAX_SESSIONS:]
        if clean['comment']:
            entry['comments'] = (entry['comments'] + [clean['comment']])[-MAX_COMMENTS:]
        entry['last_rater'] = None if rater is None else f'{rater[0]}/{rater[1]}'
        _trim(store['votes'], MAX_VOTES - 1, store['votes'].get)
        store['votes'][vote] = now
        if _valid(store) is None:  # never write a store the loader would reject
            return _refused('store_error')
        storage._write(path, store)
    return dict(state='recorded')


def record(card, *, state_dir, now):
    """Store one card: dict(state='recorded') or dict(state='refused', reason=...). Never raises."""
    try:
        return _record(card, Path(state_dir), now)
    except Exception:
        return _refused('store_error')


def adjustment(store, *, key, creator, family, work_kind, size_group, anchor, now, measured=False):
    """Decayed card record for one model, kind and size: dict(sessions=int, adjustment=float).

    An opinion is compared with what the other models get for the same work, because models rate each other kindly: 4.2
    is a bad mark where the rest gets 4.8. A `measured` rating is the result of a program's job and stands on its own:
    without the other models, and without the older versions, whose failures say nothing about a fixed one."""
    creator = _lab(creator)
    sessions, peers, peer_sessions = set(), {}, set()
    own_w = own_wr = family_w = family_wr = 0.0
    for name, entry in (store or {}).get('keys', {}).items():
        parsed = _parse_key(name)
        if parsed is None or parsed[2:] != (work_kind, size_group):
            continue
        lab, model = parsed[:2]
        factor = _factor(entry['at'], now)
        w, wr = entry['w'] * factor, entry['wr'] * factor
        if (lab, model) == (creator, key):
            own_w, own_wr = w, wr
        elif measured:
            continue
        elif lab == creator and entry['family'] == family and scores.version(model) < scores.version(key):
            family_w += w
            family_wr += wr
        else:
            if w >= MIN_PEER_WEIGHT:  # one long forgotten is no measure of today's marks
                peers[(lab, model)] = (w, wr)
                peer_sessions.update(entry['sessions'])
            continue
        sessions.update(entry['sessions'])
    counted = len(sessions)
    n = own_w + FAMILY_WEIGHT * family_w
    if type(anchor) not in (int, float) or not math.isfinite(anchor) or anchor < 0 \
            or n <= 0 or counted < MIN_SESSIONS:
        return dict(sessions=counted, adjustment=0.0)
    mean = (own_wr + FAMILY_WEIGHT * family_wr) / n
    if measured:
        if n < MIN_WEIGHT:
            return dict(sessions=counted, adjustment=0.0)
        share = MEASURED_CAP * max(-1.0, (mean - 3) / 2) * n / (n + 2) if mean < 3 else CAP * (mean - 3) / 2 * n / (n + 5)
        return dict(sessions=counted, adjustment=anchor * share)
    d = (mean - 3) / 3 if mean < 3 else (mean - 3) / 2
    if len(peers) >= 2 and len(peer_sessions) >= MIN_SESSIONS and sum(w for w, _ in peers.values()) >= MIN_WEIGHT:
        # One mean per model, so that the most used one does not set the measure alone.
        others = sum(wr / w for w, wr in peers.values()) / len(peers)
        against = max(-1.0, min(1.0, mean - others))
        d = min(d, against) if mean < 3 else against  # a bad mark stays bad among worse ones
    cap = CAP * anchor
    return dict(sessions=counted, adjustment=max(-cap, min(cap, cap * d * n / (n + 5))))


def for_area(store, area_store, area, **model):
    """`adjustment` from the area's ratings. A coding area with too few of them uses the general ones."""
    if area is None:
        return adjustment(store, **model)
    if area not in routing.CODING_AREAS:
        return adjustment(area_store, measured=True, **model)
    facts = adjustment(area_store, **model)
    return facts if facts['sessions'] >= MIN_SESSIONS else adjustment(store, **model)
