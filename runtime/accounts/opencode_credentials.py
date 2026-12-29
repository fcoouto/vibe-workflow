"""Credential-row parsers for the OpenCode selected-account identity (Claude, ChatGPT, Go, Google).

`opencode_account` reads the selected connections once and passes their rows here. Each parser proves one account
from the row fields and returns a domain-separated digest, never a token; an unproved row raises `ReadError` with a
fixed reason. One named function, `google_token`, returns the Google token, only to the usage reader.
"""
import base64
import hashlib
import json

from runtime import processes
from runtime.selection import routing

ReadError = processes.ReadError
TOKEN_MARGIN_MS = 60000  # a token that could expire during the read is not sent: a 401 would back off for a day
MAX_TOKEN = 4096  # mirrors `plans.google.usage.MAX_SECRET` (importing it here would be a cycle); a test pins them equal


def digest(*parts):
    return hashlib.sha256(json.dumps(['opencode-account', 1, *parts], separators=(',', ':')).encode()).hexdigest()[:32]


def selected(rows, integration):
    """The single active credential of `integration`, or None (absent, inactive or ambiguous)."""
    found = [row for row in rows if type(row) is dict and row.get('integrationID') == integration
             and row.get('active') is True]
    if len(found) != 1 or not routing._text(found[0].get('id')) or type(found[0].get('value')) is not dict:
        return None
    return found[0]


def subject(token):
    """The `sub` claim of an access JWT, decoded locally (no signature check is possible here or claimed)."""
    parts = token.split('.') if type(token) is str else []
    if len(parts) != 3:
        return None
    try:
        claims = json.loads(base64.urlsafe_b64decode(parts[1] + '=' * (-len(parts[1]) % 4)))
    except (ValueError, TypeError):
        return None
    sub = claims.get('sub') if type(claims) is dict else None
    return sub if routing._text(sub) and sub.strip() else None


def claude(rows, account):
    row = selected(rows, 'claude-agent')
    if row is None or row['value'].get('type') != 'external' or row['value'].get('methodID') != 'claude-login':
        raise ReadError('opencode_claude_unsupported')
    if account is None:
        raise ReadError('opencode_claude_unproved')
    return digest('claude', account['key'], account['generation'], row['id']), native(account)


def native(native):
    return digest('claude-native', native['key'], native['generation'])


def google(rows):
    """The `google-ai-plan` OAuth `sub` as sent (only the blank check strips it) with its row id; never a token."""
    row = selected(rows, 'google-ai-plan')
    value = row['value'] if row else {}
    metadata = value.get('metadata') if value.get('type') == 'oauth' and value.get('methodID') == 'google' else None
    sub = metadata.get('sub') if type(metadata) is dict else None
    if not routing._text(sub) or not sub.strip():
        raise ReadError('opencode_google_unsupported')
    return digest('google', sub, row['id'])


def google_token(rows, key, now_ms):
    """The active `google-ai-plan` access token, for the usage reader alone: only while the row still proves the
    account `key`, the token is at most `MAX_TOKEN` long and it has more than `TOKEN_MARGIN_MS` left (`expires` is
    epoch milliseconds), else None. Raises what `google` does."""
    if google(rows) != key:
        return None
    value = selected(rows, 'google-ai-plan')['value']
    access, expires = value.get('access'), value.get('expires')
    if type(access) is not str or not 0 < len(access) <= MAX_TOKEN or not access.isascii() or not access.isprintable() \
            or any(c.isspace() for c in access) or type(expires) is not int or expires <= now_ms + TOKEN_MARGIN_MS:
        return None
    return access


CHATGPT_LEGACY_METHODS = frozenset({'chatgpt-browser', 'chatgpt-headless'})
CHATGPT_METHODS = frozenset({'chatgpt-token-sharing', *CHATGPT_LEGACY_METHODS})


def chatgpt(rows):
    row = selected(rows, 'openai')
    value = row['value'] if row else {}
    method = value.get('methodID') if value.get('type') == 'oauth' else None
    if type(method) is not str or method not in CHATGPT_METHODS:
        raise ReadError('opencode_chatgpt_unsupported')
    sub = subject(value.get('access'))
    if sub is None:
        raise ReadError('opencode_chatgpt_unproved')
    if method in CHATGPT_LEGACY_METHODS:
        metadata = value.get('metadata')
        if metadata is not None and type(metadata) is not dict:
            raise ReadError('opencode_chatgpt_unproved')
        if type(metadata) is dict and metadata.get('accountID') is not None:
            account_id = metadata['accountID']
            if not routing._text(account_id) or not account_id.strip():
                raise ReadError('opencode_chatgpt_unproved')
            return digest('chatgpt', sub, row['id'], account_id)
    return digest('chatgpt', sub, row['id'])


def console(rows):
    """(Go key credential, Console account, Console org) when both selected connections are complete."""
    key, console = selected(rows, 'opencode-go'), selected(rows, 'opencode')
    metadata = console['value'].get('metadata') if console and console['value'].get('type') == 'oauth' else None
    if key is None or key['value'].get('type') != 'key' or not routing._text(key['value'].get('key')) \
            or type(metadata) is not dict or not routing._text(metadata.get('accountID')) \
            or not routing._text(metadata.get('orgID')):
        raise ReadError('opencode_go_unsupported')
    return key, metadata['accountID'], metadata['orgID']
