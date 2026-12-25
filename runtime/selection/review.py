"""Reviewer independence as pure helpers: who the author is, whether a candidate is that author, and which peers
clear the price band. The selector supplies candidates, labs, prices and multipliers; nothing here reads or calls."""
from collections import namedtuple
from fractions import Fraction
import math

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


def _in_band(price, cheapest, band):
    """True when `price` is within `band` times `cheapest`; `math.inf` admits every price, free ones included."""
    return band == math.inf or price <= band * cheapest


def split(peers, labs, author_lab, prices, *, band=usage_balance.BAND):
    """(qualified_other, other): peers from a lab other than the author's, and those of them priced within `band` of the
    cheapest peer (`math.inf` keeps them all). Unknown author lab means no independence to prove: both empty."""
    if author_lab is None or not peers:
        return [], []
    qualified_other = [item for item in peers if labs.get(item['route']) not in (None, author_lab)]
    cheapest = min(prices[item['route']] for item in peers)
    other = [item for item in qualified_other if _in_band(prices[item['route']], cheapest, band)]
    return qualified_other, other


def strict_order(items, labs, author_lab):
    """Items of a known lab other than the author's first, then the rest; each group keeps its order. Without an author
    lab nothing is known to differ, so the order is kept."""
    if author_lab is None:
        return list(items)
    other = [item for item in items if labs.get(item['route']) not in (None, author_lab)]
    return other + [item for item in items if labs.get(item['route']) in (None, author_lab)]


def paused_price(item):
    """Effective price of a paused route: list price divided by 1, never its meter."""
    return effective(item['price'], Fraction(1))


def held_preferred(non_author, labs, author_lab, peer_prices, *, band=usage_balance.BAND):
    """Route ids of clearing paused non-author routes preferred for reopening under the review rule."""
    prices = {item['route']: paused_price(item) for item in non_author}
    cheap = min(peer_prices.values()) if peer_prices else min(prices.values(), default=None)
    preferred = set()
    if cheap is not None and author_lab is not None:
        preferred = {item['route'] for item in non_author
                     if labs.get(item['route']) not in (None, author_lab)
                     and _in_band(prices[item['route']], cheap, band)}
    if not peer_prices and not preferred:
        return set(prices)
    return preferred
