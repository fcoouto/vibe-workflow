"""Reviewer independence as pure helpers: who the author is, whether a candidate is that author, and which peers
clear the price band. The selector supplies candidates, labs, prices and multipliers; nothing here reads or calls."""
from collections import namedtuple
from fractions import Fraction

from runtime.selection import scores, usage_balance

Author = namedtuple('Author', 'lab key ref')  # any field may be None


def ref_of(reviewing):
    """provider/model of a reviewing value: its first and last segments, #effort dropped. None when malformed."""
    if type(reviewing) is not str:
        return None
    parts = reviewing.split('#', 1)[0].split('/')
    if len(parts) < 2 or not all(parts):
        return None
    return f'{parts[0]}/{parts[-1]}'


def is_author(item, key, lab, author):
    """True when a candidate is the author: same version key with a matching or unknown lab, or the same route ref."""
    if key and author.key and scores.version_key(key) == author.key \
            and (lab is None or author.lab is None or lab == author.lab):
        return True
    return author.ref is not None and f"{item['provider']}/{item['model']}" == author.ref


def effective(price, multiplier):
    """A route's price on the catalog grid, divided by its usage multiplier: the cost the balance compares."""
    return Fraction(usage_balance._price_units(price)) / multiplier


def split(peers, labs, author_lab, prices):
    """(qualified_other, other): peers from a lab other than the author's, and those of them priced within BAND of the
    cheapest peer. Unknown author lab means no independence to prove: both empty."""
    if author_lab is None or not peers:
        return [], []
    qualified_other = [item for item in peers if labs.get(item['route']) not in (None, author_lab)]
    bound = usage_balance.BAND * min(prices[item['route']] for item in peers)
    other = [item for item in qualified_other if prices[item['route']] <= bound]
    return qualified_other, other


def paused_price(item):
    """Effective price of a paused route: list price divided by 1 times subagent-only preference, never its meter."""
    return effective(item['price'], usage_balance.with_preference(Fraction(1), item.get('subagent_only')))


def held_preferred(non_author, labs, author_lab, peer_prices):
    """Route ids of clearing paused non-author routes preferred for reopening under the review rule."""
    prices = {item['route']: paused_price(item) for item in non_author}
    cheap = min(peer_prices.values()) if peer_prices else min(prices.values(), default=None)
    preferred = set()
    if cheap is not None and author_lab is not None:
        bound = usage_balance.BAND * cheap
        preferred = {item['route'] for item in non_author
                     if labs.get(item['route']) not in (None, author_lab) and prices[item['route']] <= bound}
    if not peer_prices and not preferred:
        return set(prices)
    return preferred
