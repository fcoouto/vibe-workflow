"""Only the shipped subscription paths; configuration is not qualification."""
import json
from pathlib import Path

from runtime.plans.antigravity import route as antigravity
from runtime.selection import routing

SUBSCRIPTION = 'included_subscription'
MODEL_DEMAND = 'per_model'
WINDOW_UNIT = 'utilization_thousandths'
RULES = Path(__file__).resolve().parents[2] / 'config/routes.json'
METERED = Path(__file__).resolve().parents[2] / 'config/metered-routes.json'


def path_of(route_id):
    return route_id.split(':', 1)[0] if type(route_id) is str else ''


def load_rules(path=RULES):
    return json.loads(path.read_text())


def routes(models, rules=None):
    if type(models) is not list or len(models) > 512:
        raise ValueError('invalid_request')
    rules = {rule['provider']: rule for rule in (load_rules()['paths'] if rules is None else rules)}
    found = []
    for item in models:
        if type(item) is not dict or not routing._text(item.get('provider')) or not routing._text(item.get('id')) \
                or not routing._optional(item.get('model'), routing._text) \
                or not routing._optional(item.get('family'), routing._text) \
                or not routing._optional(item.get('context'), routing._amount) \
                or not routing._optional(item.get('released'), routing._amount):
            raise ValueError('invalid_request')
        variants = item.get('variants')
        if type(variants) is not list or len(variants) > 32 or not all(routing._text(name) for name in variants):
            raise ValueError('invalid_request')
        rule = rules.get(item['provider'])
        agy = rule is not None and rule['path'] == antigravity.PATH
        # A rule with a model_prefix serves only the ids that start with it. The orchestrator is never routed.
        if rule and item['id'].startswith(rule.get('model_prefix', '')) \
                and not (agy and antigravity.excluded(item['id'])):
            # An agy-client model without a backend name is named by its own id.
            model_id = item['model'] if item['model'] is not None or not agy else item['id']
            found.append(dict(rule, route=rule['path'] + ':' + item['id'], model=item['id'], model_id=model_id,
                              family=item['family'], variants=list(variants), context_limit=item['context'],
                              released=item['released'] or 0, demand=None,
                              # Set when the caller needs a model that reads images and this one does not, or may not.
                              **({} if item.get('images', True) is True else
                                 {'blind': 'no_image_input' if item['images'] is False else 'image_input_unknown'})))
    return found
