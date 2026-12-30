"""Metered routes: the shipped rules, their pay-per-use billing fact, and the settled refusal of a subscription."""
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from runtime.accounts import metered_source, opencode_account, routing_observations, subscription_billing
from runtime.selection import routing_paths, scores, selector
from tests.runtime.test_selector import BODY, Fetch, model

NOW = 2_000_000
HOST = dict(provider='openrouter', id='openai/gpt-6-2-sol', model=None, family=None, variants=[], context=None,
            released=0)
TASK = dict(files='1-2', spec='exact', risk='reversible')


class MeteredSourceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.settings = Path(self.tmp.name).resolve() / 'opencode-account.json'
        self.rules = routing_paths.load_rules(routing_paths.METERED)['paths']

    def test_shipped_rules_are_metered_api_and_aggregator_only(self):
        self.assertEqual({rule['provider']: rule['paid_tier'] for rule in self.rules},
                         {'anthropic': 'api', 'openai': 'api', 'google': 'api', 'openrouter': 'aggregator'})
        for rule in self.rules:
            self.assertEqual(rule['billing_class'], 'metered')
            self.assertEqual(rule['windows'], [])
            self.assertEqual(rule['window_unit'], 'utilization_thousandths')
        openai = next(rule for rule in self.rules if rule['provider'] == 'openai')
        self.assertEqual(openai['subscription_family'], 'chatgpt')

    def test_metered_source_billing_is_valid(self):
        route = routing_paths.routes([dict(HOST)], rules=self.rules)[0]
        source = metered_source.MeteredSource(self.settings)
        fact = subscription_billing.fact(source, route, NOW)
        self.assertIsNotNone(fact)
        self.assertEqual(set(fact), subscription_billing.FIELDS)
        self.assertEqual(fact['paid_crossover'], 'provider_managed')
        kept, excluded = routing_observations.eligible([route], source, NOW)
        self.assertEqual(excluded, [])
        self.assertEqual([item['route'] for item in kept], [route['route']])


class RefusedTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.settings = Path(self.tmp.name).resolve() / 'opencode-account.json'

    def fail(self, reason):
        opencode_account._transition(self.settings, 'chatgpt',
                                     lambda part: dict(part, failure=None if reason is None else dict(at=NOW, reason=reason)))

    def test_refused_family(self):
        for reason, expected in (('opencode_chatgpt_unsupported', True), ('opencode_timeout', False), (None, False)):
            with self.subTest(reason=reason):
                self.fail(reason)
                self.assertIs(opencode_account.refused(self.settings, 'chatgpt'), expected)

    def test_a_complete_record_is_not_refused(self):
        self.fail('opencode_chatgpt_unsupported')
        with mock.patch.object(opencode_account, '_complete', return_value=dict(observed_at=NOW)):
            self.assertIs(opencode_account.refused(self.settings, 'chatgpt'), False)


class MeteredSelectTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.fetch = Fetch(BODY)
        self.assertEqual(scores.refresh(self.root, [], NOW, fetch=self.fetch), 'stored')
        self.fetch.calls.clear()
        self.rules = routing_paths.load_rules(routing_paths.METERED)['paths']
        self.models = [model('openrouter', 'openai/gpt-6-2-sol')]
        self.request = dict(v=2, work_kind='review', task=dict(TASK), models=self.models)

    def select(self, **extra):
        source = metered_source.MeteredSource(self.root / 'router.json')
        return selector.select(self.request, state_dir=self.root, source=source, fetch=self.fetch, now=NOW, **extra)

    def test_select_with_metered_rules_and_source(self):
        result = self.select(rules=self.rules)
        self.assertEqual(result['state'], 'selected')
        self.assertEqual(result['route']['billing_class'], 'metered')
        self.assertEqual(result['route']['route'], 'metered-openrouter:openai/gpt-6-2-sol')
        self.assertIs(result['spend_permit'], False)
        self.assertEqual(self.fetch.calls, [])

    def test_without_given_rules_the_metered_model_has_no_route(self):
        self.assertEqual(self.select()['state'], 'no_selection')

    def test_strict_lab_is_accepted_and_changes_nothing_yet(self):
        self.assertEqual(self.select(rules=self.rules, strict_lab=True), self.select(rules=self.rules))

    def test_strict_lab_still_recognises_a_metered_author(self):
        rule = next(item for item in self.rules if item['provider'] == 'openai')
        request = dict(v=2, work_kind='review', task=dict(TASK), models=[model('openai', 'gpt-6-2-sol')],
                       reviewing='openai/gpt-6-2-sol')
        source = metered_source.MeteredSource(self.root / 'router.json')

        def answer(**extra):
            return selector.select(request, state_dir=self.root, source=source, fetch=self.fetch, now=NOW,
                                   rules=[rule], **extra)

        plain = answer()
        self.assertEqual((plain['state'], plain['route']['route']), ('selected', 'metered-openai-api:gpt-6-2-sol'))
        strict = answer(strict_lab=True)
        self.assertEqual((strict['state'], strict['reason'], strict['route'], strict['reviewer_independent']),
                         ('no_selection', 'only_author', None, False))


if __name__ == '__main__':
    unittest.main()
