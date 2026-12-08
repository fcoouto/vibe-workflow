"""The ChatGPT limit mark: OpenCode reported a usage limit, so ChatGPT routes pause until the Codex reset (read
once from the Codex login, assumed to be the same ChatGPT account) or, without it, one hour. A new mark never
shortens a still-valid pause."""
from runtime import codex_reset, storage, usage_balance

FILE = 'chatgpt-limit.json'
FALLBACK = 3600
MAX_PAUSE = 8 * 86400  # the longest Codex window plus a margin; a longer reset is a corrupt answer


def mark(state_dir, now, *, reader=codex_reset.read_reset):
    reset = reader(now=now)
    found = type(reset) is int and now < reset <= now + MAX_PAUSE
    record = dict(version=1, marked_at=now, until=reset if found else now + FALLBACK,
                  source='codex' if found else 'fallback')
    with storage._locked(state_dir / FILE, lock='.chatgpt-limit.lock') as path:
        old = _valid(state_dir, now)
        if old is not None and old['until'] > record['until']:
            return old  # never shorten a still-valid pause
        storage._write(path, record)
    return record


def _valid(state_dir, now):
    """The stored record while `marked_at <= now < until` and its span is within MAX_PAUSE, else None (a missing,
    unsafe or malformed file included)."""
    try:
        value = storage._read(state_dir / FILE)
    except (OSError, ValueError):
        return None
    start, end = value.get('marked_at'), value.get('until')
    return value if type(start) is int and type(end) is int and start <= now < end and end - start <= MAX_PAUSE \
        else None


def limited(state_dir, now):
    return _valid(state_dir, now) is not None


def remaining(state_dir, now):
    """Seconds the mark still lasts, or None."""
    value = _valid(state_dir, now)
    return value['until'] - now if value else None


def revised_end(mark, reference, meters, *, now):
    """An earlier estimate justified by one strictly newer Codex batch, or None."""
    if not meters or mark['source'] != 'codex':
        return None
    first = next(iter(meters.values()))
    if not usage_balance.fresh_meter(first, now=now):
        return None
    started, received = first['earliest'], first['latest']
    observed = mark.get('observed_at_ms', mark['marked_at'] * 1000)
    if started * 1000 <= observed or any(
            not usage_balance.fresh_meter(meter, now=now) or (meter['earliest'], meter['latest']) != (started, received)
            for meter in meters.values()):
        return None
    until = mark['until']
    if reference is None:
        span = until - mark['marked_at']
        if not (18_000 + storage.CLOCK_MARGIN < span <= 604_800 + storage.CLOCK_MARGIN):
            return None
        window, prior = '7d', None
    else:
        window, prior = reference['window'], reference['meter']
        if not usage_balance.fresh_meter(prior, now=prior['latest']) or prior['latest'] >= started \
                or not all(key in meters for key in reference['siblings']):
            return None
    current = meters.get(window)
    if current is None or current['discrete'] is not True or current['duration'] != usage_balance.LENGTHS.get(window):
        return None
    reset = current['reset_at']
    new_start = reset - current['duration']
    new_window = new_start * 1000 > observed and new_start <= received and new_start < until
    recovered = current['used_percent'] < 100 and (new_window or prior is not None and prior['used_percent'] == 100)
    if not recovered and (prior is None or reset >= until):
        return None
    end = max(now if recovered else reset,
              max((meter['reset_at'] for meter in meters.values() if meter['used_percent'] == 100), default=now))
    return end if end < until else None
