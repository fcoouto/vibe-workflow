"""The `agy-client` models: each host model is one route, named by its id. The orchestrator is never routed.
Pure mapping with no network or file I/O."""

PATH = 'agy-acp-subscription'
PROVIDER = 'agy-client'
# The account source and digest label of the built-in runner, kept so stored proofs stay valid.
SOURCE = 'agy-acp'
# Fields that never leave a selector or council answer.
PRIVATE = ('home',)
# The pool carries several labs, so the creator comes from the backend id's leading token.
CREATORS = (('claude-', 'anthropic'), ('gemini-', 'google'), ('gemma-', 'google'), ('gpt-oss-', 'openai'))
GROUPS = (('claude', 'claude'), ('gpt', 'claude'), ('gemini', 'gemini-pro'))


def excluded(model_id):
    """True for orchestrator models, which are never routed or seated."""
    return type(model_id) is str and 'orchestrator' in model_id.casefold()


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
