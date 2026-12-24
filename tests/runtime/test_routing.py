from fractions import Fraction
import unittest

from runtime.selection import routing

FACTS = dict(files='1-2', spec='exact', risk='reversible')

# name: (score, input per million, output per million)
PLANS = {
    'fable-5.2': (64.6, 8, 40), 'astra': (62.1, 8, 40), 'opus': (59.1, 4, 20),
    'sol': (57.3, 2, 10), 'sonnet': (54.5, 2, 10), 'terra': (51.3, 1, 5),
    'fable-5.1': (50.0, 10, 50), 'haiku': (36.5, 0.10, 0.50), 'luna': (27.9, 0.10, 0.50),
}
CLAUDE = ('fable-5.2', 'opus', 'sonnet', 'fable-5.1', 'haiku')
ANCHOR = 61.4


def candidates(names):
    return [dict(route=name, score=PLANS[name][0], price=routing.price(*PLANS[name][1:]), released=0)
            for name in names]


def pick(names, level):
    return routing.order(candidates(names), level, ANCHOR)[0]['route']


class RoutingTest(unittest.TestCase):
    def test_level_is_max_of_base_and_facts(self):
        self.assertEqual(routing.task_level('implementation', FACTS), 1)
        self.assertEqual(routing.task_level('review', FACTS), 2)
        self.assertEqual(routing.task_level('planning', FACTS), 3)
        self.assertEqual(routing.task_level('implementation', dict(FACTS, files='3+')), 1)
        self.assertEqual(routing.task_level('implementation', dict(FACTS, risk='critical')), 1)

    def test_exact_spec_exceptions(self):
        level = routing.task_level
        self.assertEqual(level('implementation', dict(FACTS, files='3+')), 1)
        self.assertEqual(level('implementation', dict(FACTS, risk='critical')), 1)
        self.assertEqual(level('implementation', dict(FACTS, risk='shared', files='3+')), 1)
        self.assertEqual(level('testing', dict(FACTS, risk='critical')), 1)
        self.assertEqual(level('implementation', dict(FACTS, files='cross-system')), 3)
        self.assertEqual(level('implementation', dict(FACTS, spec='prose', risk='critical')), 3)
        self.assertEqual(level('implementation', dict(FACTS, spec='prose', files='3+')), 2)
        self.assertEqual(level('review', dict(FACTS, risk='critical')), 3)
        self.assertEqual(level('review', dict(FACTS, files='3+')), 2)
        self.assertEqual(level('writing', dict(FACTS, risk='critical')), 3)

    def test_missing_or_unknown_facts_are_rejected(self):
        bad = [{k: v for k, v in FACTS.items() if k != 'risk'}, dict(FACTS, files='many'),
               dict(FACTS, extra=1), dict(FACTS, context_tokens=True), dict(FACTS, context_tokens=-1)]
        for task in bad:
            with self.assertRaises(ValueError):
                routing.task_level('implementation', task)
        with self.assertRaises(ValueError):
            routing.task_level('cooking', FACTS)
        self.assertEqual(routing.task_level('implementation', dict(FACTS, context_tokens=5)), 1)

    def test_golden_two_plans(self):
        names = list(PLANS)
        self.assertEqual([pick(names, level) for level in (1, 2, 3)], ['haiku', 'terra', 'fable-5.2'])

    def test_golden_claude_only(self):
        self.assertEqual([pick(CLAUDE, level) for level in (1, 2, 3)], ['haiku', 'sonnet', 'fable-5.2'])

    def test_bars_follow_the_anchor(self):
        self.assertEqual(routing.bars(61.4), (61.4 * 0.55, 61.4 * 0.80, 61.4))

    def test_exact_cutoff_qualifies(self):
        item = dict(route='r', score=50.4, price=1, released=1, creator='a', key='k')
        self.assertEqual([c['route'] for c in routing.order([item], 2, 63)], ['r'])

    def test_nothing_clears_returns_empty_and_strongest_orders_by_score(self):
        low = candidates(['luna', 'haiku'])
        self.assertEqual(routing.order(low, 2, ANCHOR), [])
        self.assertEqual([c['route'] for c in routing.strongest(low)], ['haiku', 'luna'])

    def test_near_clause_never_stands_alone(self):
        free = dict(route='free', score=0.98 * routing.bars(100)[0], price=0, released=0)
        self.assertEqual(routing.order([free], 1, 100), [])

    def test_near_clause_needs_both_conditions(self):
        floor = routing.bars(100)[0]
        base = dict(route='a', score=100, price=10, released=0)
        cheap_low = dict(route='b', score=0.96 * floor, price=2.5, released=0)
        near_dear = dict(route='c', score=0.98 * floor, price=6, released=0)
        routes = [c['route'] for c in routing.order([base, cheap_low, near_dear], 1, 100)]
        self.assertEqual(routes, ['a'])
        near_cheap = dict(route='d', score=0.98 * floor, price=4, released=0)
        routes = [c['route'] for c in routing.order([base, near_cheap], 1, 100)]
        self.assertEqual(routes, ['d', 'a'])

    def test_ties_break_by_score_then_release_then_route(self):
        a = dict(route='a', score=50, price=1, released=1)
        b = dict(route='b', score=60, price=1, released=0)
        self.assertEqual([c['route'] for c in routing.order([a, b], 1, 60)], ['b', 'a'])
        c = dict(route='c', score=60, price=1, released=5)
        self.assertEqual(routing.order([b, c], 1, 60)[0]['route'], 'c')

    def test_own_score_beats_a_borrowed_one_at_equal_price_and_score(self):
        borrowed = dict(route='a', score=60, price=1, released=9, score_source='family')
        own = dict(route='b', score=60, price=1, released=0, score_source='openrouter')
        self.assertEqual([c['route'] for c in routing.order([borrowed, own], 1, 60)], ['b', 'a'])

    def test_effort_clamps_to_variants(self):
        self.assertEqual(routing.effort_for(2, ['low', 'medium', 'high']), 'medium')
        self.assertEqual(routing.effort_for(3, ['low', 'medium']), 'medium')
        self.assertEqual(routing.effort_for(1, ['high', 'max']), 'high')
        self.assertIsNone(routing.effort_for(2, []))

    def test_effort_is_never_below_medium_when_the_model_offers_more(self):
        v = ['low', 'medium', 'high', 'xhigh', 'max']
        self.assertEqual([routing.effort_for(l, v) for l in (1, 2, 3)], ['medium', 'medium', 'high'])
        self.assertEqual(routing.effort_for(1, ['low', 'high']), 'high')
        self.assertEqual(routing.effort_for(1, ['low']), 'low')

    def test_effort_is_high_for_every_kind_but_writing(self):
        v = ['low', 'medium', 'high', 'xhigh', 'max']
        for kind in ('implementation', 'testing', 'review', 'planning', 'investigation'):
            self.assertEqual([routing.effort_for(l, v, work_kind=kind) for l in (1, 2, 3)], ['high'] * 3, kind)
            self.assertEqual([routing.effort_for(l, v, long=True, work_kind=kind) for l in (1, 2, 3)], ['xhigh'] * 3, kind)
        self.assertEqual([routing.effort_for(l, v, work_kind='writing') for l in (1, 2, 3)], ['medium', 'medium', 'high'])
        self.assertEqual([routing.effort_for(l, v, long=True, work_kind='writing') for l in (1, 2, 3)], ['high', 'high', 'xhigh'])
        self.assertEqual(routing.effort_for(1, ['low', 'medium'], work_kind='implementation'), 'medium')

    def test_estimated_hours_is_validated_and_does_not_change_the_level(self):
        for hours in (0, 4.0, 100):
            self.assertEqual(routing.task_level('implementation', dict(FACTS, estimate_agentic_effort_hours=hours)), 1)
        for bad in (-1, 100.5, '4', True, float('nan'), 10**400):
            with self.assertRaises(ValueError):
                routing.task_level('implementation', dict(FACTS, estimate_agentic_effort_hours=bad))

    def test_size_group_and_long_effort(self):
        self.assertEqual(routing.size_group(FACTS), 'short')
        self.assertEqual(routing.size_group(dict(FACTS, estimate_agentic_effort_hours=3.9)), 'short')
        self.assertEqual(routing.size_group(dict(FACTS, estimate_agentic_effort_hours=4)), 'long')
        v = ['low', 'medium', 'high', 'xhigh', 'max']
        self.assertEqual([routing.effort_for(l, v, long=True) for l in (1, 2, 3)], ['high', 'high', 'xhigh'])
        self.assertEqual(routing.effort_for(3, ['low', 'high'], long=True), 'high')

    def test_constraints_are_bounded_lists(self):
        good = dict(included_models=['plan/org/model#high', 'Display Name'], excluded_models=[])
        self.assertEqual(routing.check_constraints(good), good)
        for entries in ([], ['m'] * 257, [' '], ['a' * 257], ['a#'], ['/x'], ['x/'], ['a##x'], ['#high'],
                        ['a//b'], ['m\n'], [None], 'm'):
            with self.subTest(entries=entries), self.assertRaises(ValueError):
                routing.check_constraints(dict(included_models=entries))
        self.assertEqual(routing.check_constraints(dict(excluded_models=['m'])), dict(excluded_models=['m']))
        for bad in (dict(other=['x']), dict(allowed_strategy_ids=['x']), dict(excluded_models='m'),
                    dict(excluded_models=['m'] * 257), 'x'):
            with self.assertRaises(ValueError):
                routing.check_constraints(bad)

    def test_allowed_fields_are_gone(self):
        self.assertEqual(routing.CONSTRAINT_FIELDS, ('excluded_models', 'included_models'))
        for bad in (dict(allowed_models=['m']), dict(allowed_efforts=['low']), dict(allowed_harnesses=['x'])):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                routing.check_constraints(bad)



def c(route, key, creator, score, price=1, source='openrouter', released=0):
    return dict(route=route, key=key, creator=creator, score=score, price=price, score_source=source,
                released=released)


def routes(items):
    return [item['route'] for item in items]


class HomeTest(unittest.TestCase):
    def test_cheapest_first_home_key(self):
        def first(*items):
            return routes(routing.strongest(list(items)))[0]
        a, b = c('a', 'k', 'anthropic', 60), dict(c('b', 'k', 'anthropic', 60), home=True)
        self.assertEqual(first(a, b), 'b')
        self.assertEqual(first(dict(a, home=False), b), 'b')
        self.assertEqual(first(dict(a, home=False), dict(b, home=False)), 'a')
        self.assertEqual(first(a, dict(b, home=True, released=-1)), 'a')  # released decides before home
        self.assertEqual(first(dict(a, score_source='family'), b), 'b')
        self.assertEqual(first(a, dict(b, score_source='family', home=True)), 'a')  # an own score decides first
        self.assertEqual(routes(routing.order([a, b], 1, 60)), ['b', 'a'])  # a missing `home` counts as false

    def test_home_only_orders_copies_of_one_model(self):
        copy_home = dict(c('z-claude', 'opus', 'anthropic', 60), home=True)
        copy_away = c('a-other', 'opus', 'anthropic', 60)
        unlike = c('m-sonnet', 'sonnet', 'anthropic', 60)
        # An unlike model at an exact tie keeps route-name order against a home copy.
        self.assertEqual(routes(routing.order([copy_home, unlike], 1, 60)), ['m-sonnet', 'z-claude'])
        self.assertEqual(routes(routing.strongest([copy_home, unlike])), ['m-sonnet', 'z-claude'])
        # With both copies present the home copy takes the slot of the sibling it beats; nothing else moves.
        self.assertEqual(routes(routing.order([copy_home, copy_away, unlike], 1, 60)),
                         ['z-claude', 'm-sonnet', 'a-other'])
        self.assertEqual(routes(routing.strongest([unlike, copy_away, copy_home])),
                         ['z-claude', 'm-sonnet', 'a-other'])
        # A better tier is never overtaken by a home copy.
        cheaper = c('b-cheap', 'opus', 'anthropic', 60, price=0.5)
        self.assertEqual(routes(routing.order([copy_home, cheaper], 1, 60)), ['b-cheap', 'z-claude'])
        # Council seats prefer the home copy of one model.
        self.assertEqual(routes(routing.seats([copy_away, copy_home])), ['z-claude'])
        self.assertEqual(routes(routing.seats([copy_home, unlike, copy_away])), ['m-sonnet', 'z-claude'])

    def test_by_effective_price_keeps_tier_and_home_order(self):
        a = dict(route='a-copy', key='k', price=8.0, score=60, released=0)
        b = dict(route='z-home', key='k', price=8.0, score=60, released=0, home=True)
        c = dict(route='m-other', key='o', price=4.0, score=60, released=0)
        effective = {'a-copy': Fraction(5), 'z-home': Fraction(5), 'm-other': Fraction(6)}
        result = routing.by_effective_price([c, a, b], effective)
        self.assertEqual([item['route'] for item in result], ['z-home', 'a-copy', 'm-other'])  # home beats name
        effective['a-copy'] = Fraction(4)  # strictly cheaper effective price beats home
        self.assertEqual(routing.by_effective_price([c, a, b], effective)[0]['route'], 'a-copy')

    def test_home_plans(self):
        self.assertEqual(routing.HOME, {'anthropic': 'opencode-claude-subscription',
                                        'openai': 'opencode-chatgpt-subscription',
                                        'google': 'agy-acp-subscription'})


class SeatsTest(unittest.TestCase):
    def test_one_per_lab_then_more_frontier(self):
        found = routing.seats([c('fable', 'claude-fable-5-2', 'anthropic', 64.6), c('opus', 'claude-opus-5-5', 'anthropic', 59.1),
                               c('astra', 'gpt-6-astra', 'openai', 62.1), c('sol', 'gpt-6-2-sol', 'openai', 57.3),
                               c('sonnet', 'claude-sonnet-5-5', 'anthropic', 54.5)])
        self.assertEqual(routes(found), ['fable', 'astra', 'opus', 'sol', 'sonnet'])

    def test_below_frontier_only_after_frontier(self):
        found = routing.seats([c('a1', 'a-1', 'anthropic', 90), c('a2', 'a-2', 'anthropic', 85),
                               c('o1', 'o-1', 'openai', 70)])
        self.assertEqual(routes(found), ['a1', 'a2', 'o1'])

    def test_unknown_creator_is_not_a_new_lab(self):
        found = routing.seats([c('a1', 'a-1', 'anthropic', 90), c('a2', 'a-2', 'anthropic', 89),
                               c('x', 'x-1', None, 89.5)])
        self.assertEqual(routes(found), ['a1', 'x', 'a2'])
        found = routing.seats([c('x', 'x-1', None, 95), c('a1', 'a-1', 'anthropic', 90),
                               c('o1', 'o-1', 'openai', 89)])
        self.assertEqual(routes(found), ['a1', 'o1', 'x'])

    def test_one_model_one_seat(self):
        cases = [
            ([c('claude', 'claude-haiku-5-5', 'anthropic', 50, price=2), c('go', 'claude-haiku-5-5', 'anthropic', 50)],
             ['go']),
            ([c('dated', 'claude-haiku-5-5-20261001', 'anthropic', 50), c('base', 'claude-haiku-5-5', 'anthropic', 50)],
             ['base']),
            ([c('fast', 'gpt-6-astra-fast', 'openai', 62, price=4), c('astra', 'gpt-6-astra', 'openai', 62)],
             ['astra']),
            ([c('six', 'gpt-6', 'openai', 60), c('six-two', 'gpt-6-2', 'openai', 61)], ['six-two', 'six']),
            ([c('s3', 'gpt-6-3-sol', 'openai', 57, source='family'), c('s2', 'gpt-6-2-sol', 'openai', 57)],
             ['s2', 's3']),
            ([c('ours', 'gpt-6-astra-fast', 'openai', 62), c('theirs', 'gpt-6-astra', 'someone', 62, price=2)],
             ['ours', 'theirs']),
        ]
        for given, expected in cases:
            with self.subTest(expected=expected):
                self.assertEqual(routes(routing.seats(given)), expected)

    def test_a_sibling_with_its_own_score_keeps_its_own_seat(self):
        cases = [
            ([c('base', 'gpt-6', 'openai', 70, price=4), c('mini', 'gpt-6-mini', 'openai', 45),
              c('opus', 'claude-opus-5-5', 'anthropic', 68)], ['base', 'opus', 'mini']),
            ([c('six', 'gpt-6', 'openai', 60), c('pro', 'gpt-6-pro', 'openai', 72)], ['pro', 'six']),
            ([c('flash', 'gemini-3-flash', 'google', 50), c('lite', 'gemini-3-flash-lite', 'google', 35)],
             ['flash', 'lite']),
            ([c('free', 'gpt-6-astra-free', 'openai', 62, price=0), c('astra', 'gpt-6-astra', 'openai', 62)],
             ['free']),
        ]
        for given, expected in cases:
            with self.subTest(expected=expected):
                self.assertEqual(routes(routing.seats(given)), expected)

    def test_one_identity_keeps_its_strongest_copy(self):
        found = routing.seats([c('cheap', 'claude-haiku-5-5', 'anthropic', 40, price=1),
                               c('strong', 'claude-haiku-5-5', 'anthropic', 50, price=2)])
        self.assertEqual(routes(found), ['strong'])

    def test_ties_use_the_shared_order_key(self):
        found = routing.seats([c('d', 'm-d', 'anthropic', 70, released=1), c('c', 'm-c', 'anthropic', 70, released=2),
                               c('b', 'm-b', 'anthropic', 70, source='family'), c('a', 'm-a', 'anthropic', 70, price=0.5),
                               c('e', 'm-e', 'anthropic', 70, released=1)])
        self.assertEqual(routes(found), ['a', 'c', 'd', 'e', 'b'])

    def test_empty(self):
        self.assertEqual(routing.seats([]), [])


class AgyClientRouteTest(unittest.TestCase):
    """Host models on the `agy-client` provider route one by one: no folding, and the orchestrator never routes."""

    def host(self, **extra):
        return dict(dict(provider='agy-client', id='gemini-4-neon', model=None, family=None, variants=[],
                         context=None, released=0), **extra)

    def test_agy_client_models_route_without_folding(self):
        from runtime.selection import routing_paths
        found = routing_paths.routes([
            self.host(id='gemini-4-hydrogen', variants=['low', 'medium', 'high', 'xhigh']),
            self.host(id='gemini-4-neon-high', variants=[]),
            self.host(id='gemini-4-neon-low', variants=[], context=900),
        ])
        self.assertEqual([(item['route'], item['model'], item['variants'], item['context_limit'])
                          for item in found],
                         [('agy-acp-subscription:gemini-4-hydrogen', 'gemini-4-hydrogen',
                           ['low', 'medium', 'high', 'xhigh'], None),
                          ('agy-acp-subscription:gemini-4-neon-high', 'gemini-4-neon-high', [], None),
                          ('agy-acp-subscription:gemini-4-neon-low', 'gemini-4-neon-low', [], 900)])
        self.assertTrue(all(item['path'] == 'agy-acp-subscription' and item['provider'] == 'agy-client'
                            for item in found))
        self.assertFalse(any('targets' in item or 'members' in item for item in found))

    def test_agy_model_id_falls_back_to_id(self):
        from runtime.selection import routing_paths
        found = routing_paths.routes([self.host(id='gemini-4-neon', model=None),
                                      self.host(id='gemini-pro-x', model='gemini-pro-x-high')])
        self.assertEqual([item['model_id'] for item in found], ['gemini-4-neon', 'gemini-pro-x-high'])
        from runtime.plans.antigravity import route as antigravity
        self.assertEqual((antigravity.group_of(found[0]['model_id']), antigravity.creator_of(found[0]['model_id'])),
                         ('gemini-pro', 'google'))

    def test_agy_orchestrator_never_routed(self):
        from runtime.selection import routing_paths
        found = routing_paths.routes([self.host(id='gemini-pro-orchestrator-neon'), self.host(id='gemini-4-neon')])
        self.assertEqual([item['model'] for item in found], ['gemini-4-neon'])


class MeteredRulesTest(unittest.TestCase):
    """Given rules route only what they name; without them the shipped subscription rules route as before."""

    def host(self, **extra):
        return dict(dict(provider='openrouter', id='openai/gpt-6-2-sol', model=None, family=None, variants=[],
                         context=None, released=0), **extra)

    def test_routes_uses_given_rules(self):
        from runtime.selection import routing_paths
        rule = next(item for item in routing_paths.load_rules(routing_paths.METERED)['paths']
                    if item['provider'] == 'openrouter')
        models = [self.host(), self.host(provider='claude-agent', id='claude-opus-5-5')]
        found = routing_paths.routes(models, rules=[rule])
        self.assertEqual([item['route'] for item in found], ['metered-openrouter:openai/gpt-6-2-sol'])
        self.assertEqual(found[0]['billing_class'], 'metered')
        self.assertEqual(found[0]['paid_tier'], 'aggregator')

    def test_routes_default_rules_unchanged(self):
        from runtime.selection import routing_paths
        models = [self.host(provider='claude-agent', id='claude-opus-5-5'), self.host()]
        found = routing_paths.routes(models)
        self.assertEqual(found, routing_paths.routes(models, rules=None))
        self.assertEqual([item['route'] for item in found], ['opencode-claude-subscription:claude-opus-5-5'])
        self.assertEqual(found[0]['billing_class'], 'included_subscription')


if __name__ == '__main__':
    unittest.main()
