"""A stored Codex reading applied to the ChatGPT pause, after the two reads that can store one.

`background` and `recheck` are the account module's background usage read and inline quota recheck. When the read
released nothing, a stored complete batch with a full window starts a pause or lengthens the active one
(`limit.from_reading`). A new limit error still goes through the account module's own mark."""
from pathlib import Path
import time

from runtime.accounts import opencode_account
from runtime.plans.chatgpt import limit as chatgpt_limit


def apply(settings_path):
    """Start or lengthen the pause from the batch stored for the current billable account. Optional: a failure
    changes nothing, the reading stays a ranking hint and the next read tries again."""
    try:
        now = int(time.time())
        store = opencode_account._store(settings_path)
        part = opencode_account._part(opencode_account.observations._read(store), 'chatgpt')
        account = opencode_account._billable(part, now)
        usage = opencode_account._usage(part, account) if account else None
        if usage and usage.get('ok') is True:
            chatgpt_limit.from_reading(Path(settings_path).parent, (account['key'], account['generation']),
                                       usage.get('quota'), now)
    except (OSError, ValueError, TypeError, LookupError, RecursionError):
        pass


def background(settings_path, *, environ=None, command=None):
    """The plugin's background usage read; its state is the account module's."""
    state = opencode_account.background_chatgpt_usage(settings_path, environ=environ, command=command)
    if state == 'stored':
        apply(settings_path)
    return state


def recheck(settings_path, route, now, *, marker, deadline=None, cancelled=lambda: False):
    """A pick's inline recheck of a paused ChatGPT route: whether the pause was released."""
    released = opencode_account.recheck_chatgpt_limit(settings_path, route, now, marker=marker, deadline=deadline,
                                                      cancelled=cancelled)
    if not released:
        apply(settings_path)
    return released
