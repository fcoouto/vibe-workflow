"""Selected-account identity for the five subscription paths (Claude, ChatGPT, Go, Google, Antigravity via agy acp).

LocalSource selects it by exact path only. One bounded `opencode api --standalone GET /api/credential` reads the
selected connections. Go also reads `GET /api/provider` on a private server after its catalog is ready.
Neither read uses or starts the background service. The credential answer carries full
tokens: it is parsed in memory and dropped; only domain-separated digests, a random generation per family (kept only
across proved continuity of the same key, exactly as `codex_account`) and fixed reasons persist, in a private 0600
store.

- Claude: the active `claude-agent` credential must be `external`/`claude-login`, which is the native Claude Code
  login. Its identity is the native one (`claude_usage.account`, rechecked at every read); when it is not current,
  the existing native reader runs once, asking for `5h`/`7d` only when a route demands them (else `need=()`). Its
  zero-token `get_usage` exchange is how that identity is read. None proved: refused.
- ChatGPT: the active `openai` credential must be `oauth`/`chatgpt-token-sharing`. The key is the access JWT's `sub`
  claim (its payload is decoded locally; no signature check is possible or claimed) with the credential id, so a token
  refresh keeps the generation.
- Go: the active `opencode-go` key and the active `opencode` Console login (`accountID`, `orgID`), whose org must be
  the `x-opencode-org-id` header the Go provider sends. Quota comes from Go's documented usage endpoint, using that
  key rather than the Console login. A replaced key or another Console account changes the generation.

A fact only confirms the account. Positive Go and Claude meter evidence can refuse a recommendation, not authorize
spending. ChatGPT has a separate limit mark.
The OpenCode ChatGPT subject and the native Codex login are never merged into one identity. Codex plan windows are
kept beside the proved ChatGPT binding as ranking hints, on the accepted assumption that both are one account: they
order comparable picks, and `runtime.plans.chatgpt.reading_pause` applies a full window to the limit mark.
"""
import base64
from contextlib import ExitStack, closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlencode

from runtime.plans.antigravity import agy, route as antigravity
from runtime.plans.chatgpt import limit as chatgpt_limit, codex as codex_reset
from runtime.plans.claude import usage as claude_usage
from runtime.accounts import continuity, routing_observations as observations, subscription_billing
from runtime.plans.go import usage as opencode_go
from runtime import processes as lifecycle, storage
from runtime.selection import routing, routing_paths, usage_balance
from runtime.plans.google import limit as google_limit
from runtime.accounts import opencode_credentials as credentials

PATHS = dict(claude='opencode-claude-subscription', chatgpt='opencode-chatgpt-subscription',
             go='opencode-go-subscription', google='opencode-google-subscription', antigravity=antigravity.PATH)
POOLS = dict(claude='claude-subscription', chatgpt='chatgpt-subscription', go='opencode-go-subscription',
             google='google-ai-subscription', antigravity='agy-acp-subscription')
FAMILIES = tuple(PATHS)
STORE_FILE = 'opencode-account.json'
LOCK = 'opencode-account'
GO_PROOF_LOCK = 'opencode-go-binding'
CREDENTIAL = '/api/credential'
EXHAUSTED = 'quota_exhausted'
BILLING_UNVERIFIED = 'billing_unverified'
CHATGPT_LOCK = '.chatgpt-usage.lock'  # held by the one usage worker of this store; never the store's write lock
CHATGPT_SPACING = 60  # the least time between two usage read starts
CHATGPT_COOLDOWN = 900  # after a failed or interrupted usage read
CHATGPT_KEY = re.compile(r'5h|7d|duration:[1-9][0-9]*')
PROVIDER = '/api/provider'  # the provider listing (2.2.6 `--standalone` answers 404 for `/api/provider/<id>`)
TIMEOUT = 10.0
MAX_OUTPUT = 256 << 10
ENV_ALLOWLIST = ('PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL', 'XDG_DATA_HOME')
# The managed launcher's server flags (`opencode_launcher.SERVER_FLAGS`, a test keeps them equal): no project config,
# auto-update or models fetch. User-global config is an unobserved residual, as for launches.
LAUNCH_FLAGS = dict(OPENCODE_DISABLE_AUTOUPDATE='1', OPENCODE_DISABLE_MODELS_FETCH='1',
                    OPENCODE_DISABLE_PROJECT_CONFIG='1')
REFUSED = ('opencode_claude_unsupported', 'opencode_chatgpt_unsupported', 'opencode_go_unsupported',
           'opencode_go_workspace_mismatch', 'opencode_google_unsupported',
           'agy_unavailable')  # refusal or change: continuity ends
REASONS = ('reader_busy', 'opencode_unavailable', 'opencode_exited', 'opencode_timeout', 'opencode_output_invalid',
           'opencode_credential_invalid', 'opencode_claude_unproved', 'opencode_go_provider_unlisted', *REFUSED,
           'observation_store_unsafe', 'observation_store_invalid', 'agy_read_failed')
ReadError = lifecycle.ReadError


def child_env(environ):
    """The allowlisted environment (of the XDG set only XDG_DATA_HOME, as the launcher passes; nothing
    credential-like); relative PATH entries are dropped and TMPDIR is kept only when private and absolute."""
    env = {key: value for key, value in environ.items() if type(value) is str and value and key in ENV_ALLOWLIST}
    env['PATH'] = lifecycle._absolute_path(env.get('PATH'))
    if 'TMPDIR' in env and not lifecycle._private_dir(env['TMPDIR']):
        del env['TMPDIR']
    return env


def default_command(environ):
    """`[<absolute opencode>]` from the absolute PATH entries only; never under the test runner's private home."""
    if environ.get('VCW_TEST_HOME'):
        raise ReadError('opencode_unavailable')
    for folder in lifecycle._absolute_path(environ.get('PATH')).split(':'):
        candidate = os.path.join(folder, 'opencode') if folder else ''
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return [candidate]
    raise ReadError('opencode_unavailable')


def _api(command, path, environ, deadline, *, cancelled=None):
    """Private server only, with project config, auto-update and model fetch disabled."""
    folder = tempfile.mkdtemp(prefix='vibe-opencode-account-')  # 0700 and empty
    try:
        env = dict(child_env(environ), **LAUNCH_FLAGS, OPENCODE_CONFIG_DIR=folder)
        options = {} if cancelled is None else dict(cancelled=cancelled)
        if path == PROVIDER:
            return read_catalog(command, path, env, deadline, directory=folder, **options)
        return _call(command, path, env, deadline, **options)
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def _remaining(deadline, cancelled):
    if cancelled is not None and cancelled():
        raise KeyboardInterrupt
    left = deadline - time.monotonic()
    if left <= 0:
        raise ReadError('opencode_timeout')
    return left


def _wait_readable(selector, deadline, cancelled):
    while True:
        left = _remaining(deadline, cancelled)
        if selector.select(left if cancelled is None else min(left, 0.1)):
            _remaining(deadline, cancelled)
            return


def read_catalog(command, path, env, deadline, *, directory, max_output=MAX_OUTPUT, wait_for=None, cancelled=None):
    """Wait for plugins and read a catalog on one authenticated loopback server under a single deadline."""
    password = secrets.token_urlsafe(32)
    no_proxy = ','.join(filter(None, (env.get('NO_PROXY') or env.get('no_proxy'), '127.0.0.1')))
    env = dict(env, OPENCODE_PASSWORD=password, NO_PROXY=no_proxy)
    _remaining(deadline, cancelled)
    try:
        server = subprocess.Popen([*command, 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
                                  cwd=directory, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)
    except OSError:
        raise ReadError('opencode_unavailable') from None
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(server.stdout, selectors.EVENT_READ)
            _wait_readable(selector, deadline, cancelled)
            raw = os.read(server.stdout.fileno(), 4096).split(b'\n', 1)[0]
        ready = json.loads(raw)
        url = ready.get('url') if isinstance(ready, dict) else None
        match = re.fullmatch(r'http://127\.0\.0\.1:([1-9][0-9]{0,4})', url) if isinstance(url, str) else None
        if not match or int(match[1]) > 65535:
            raise ReadError('opencode_output_invalid')
        # A cold location can return an empty provider/model listing before its plugins finish loading.
        _read_command([*command, 'models', '--server', url], env, deadline, cwd=directory, cancelled=cancelled)
        path += '?' + urlencode({'location[directory]': directory})
        boot = 'import sys; sys.path.insert(0, sys.argv[1]); from runtime.accounts.opencode_account import _catalog_child; ' \
               '_catalog_child(int(sys.argv[2]), sys.argv[3], int(sys.argv[4]))'
        http = [sys.executable, '-I', '-B', '-c', boot, str(Path(__file__).resolve().parents[2]),
                match[1], path, str(max_output)]
        while True:
            # A bounded child covers headers and body. A direct HTTP read does not follow redirects.
            body = _read_command(http, {'OPENCODE_PASSWORD': password}, deadline, max_output=max_output,
                                 cancelled=cancelled)
            _remaining(deadline, cancelled)
            value = json.loads(body)
            if wait_for is None or wait_for(value):
                return value
            time.sleep(min(0.5, _remaining(deadline, cancelled)))  # Only development waits for all paths.
    except (OSError, ValueError, RecursionError):
        raise ReadError('opencode_output_invalid') from None
    finally:
        lifecycle._stop(server, True)  # Closes the lease, and can signal only this private process group.


def _catalog_child(port, path, max_output):
    """Write a complete catalog only after the private server proves it requires authentication."""
    try:
        with closing(http.client.HTTPConnection('127.0.0.1', port)) as client:
            client.request('GET', path)
            with client.getresponse() as response:
                if response.status not in (401, 403):
                    return
        auth = base64.b64encode(f"opencode:{os.environ['OPENCODE_PASSWORD']}".encode()).decode('ascii')
        with closing(http.client.HTTPConnection('127.0.0.1', port)) as client:
            client.request('GET', path, headers={'Authorization': f'Basic {auth}'})
            with client.getresponse() as response:
                if response.status != 200:
                    return
                body = response.read(max_output + 1)
                if len(body) <= max_output and response.length in (None, 0):
                    sys.stdout.buffer.write(body)
    except (OSError, ValueError, http.client.HTTPException):
        pass


def _read_command(command, env, deadline, *, cwd='/', max_output=MAX_OUTPUT, cancelled=None):
    _remaining(deadline, cancelled)
    try:
        process = subprocess.Popen(command, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, cwd=cwd,
                                   start_new_session=True, close_fds=True)
    except OSError:
        raise ReadError('opencode_unavailable') from None
    process.stdin.close()  # nothing is ever sent
    chunks, size, normal = [], 0, False
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                _wait_readable(selector, deadline, cancelled)
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk:
                    break
                size += len(chunk)
                if size > max_output:
                    raise ReadError('opencode_output_invalid')
                chunks.append(chunk)
        normal = True
    finally:
        lifecycle._stop(process, normal)  # signals only the still-unreaped group, then reaps it
    if process.returncode != 0:
        raise ReadError('opencode_exited')
    return b''.join(chunks)


def _call(command, path, env, deadline, *, cancelled=None):
    try:
        return json.loads(_read_command([*command, 'api', '--standalone', 'GET', path], env, deadline,
                                        cancelled=cancelled))
    except ValueError:
        raise ReadError('opencode_output_invalid') from None


_digest = credentials.digest
_native = credentials.native


def _go_key(found):
    key, account, org = found
    return _digest('go', account, org, key['id'], hashlib.sha256(key['value']['key'].encode()).hexdigest())


def _go(found, answer):
    """Verify Console workspace attribution; report whether this provider supports the key-bound quota read."""
    _key, _account, org = found
    listed = answer.get('data') if type(answer) is dict else None
    entries = [item for item in listed if type(item) is dict and item.get('id') == 'opencode-go'] \
        if type(listed) is list else []
    headers = entries[0].get('headers') if len(entries) == 1 else None
    workspace = [value for name, value in headers.items() if name.lower() == 'x-opencode-org-id'] \
        if type(headers) is dict else []
    attributed = workspace[0] if len(workspace) == 1 else None
    if not routing._text(attributed):  # no single listed Go provider with its header: a read problem, proving nothing
        raise ReadError('opencode_go_provider_unlisted')
    if attributed != org:
        raise ReadError('opencode_go_workspace_mismatch')
    settings = entries[0].get('settings')
    url = settings.get('baseURL') if type(settings) is dict else None
    return routing._text(url) and bool(re.fullmatch(r'https://opencode\.ai/inference/go(?:/[A-Za-z0-9_-]+)*/?', url)) \
        and not any(header.lower() in ('authorization', 'api-key', 'x-api-key') for header in headers)


def _go_request(key, deadline, *, cancelled=lambda: False):
    return opencode_go.request(key, deadline, env=child_env(os.environ), cancelled=cancelled)


def _go_live(command, environ, deadline, **options):
    """Resolve the active credential after reading the provider, so rotation during the listing cannot pass."""
    provider = _api(command, PROVIDER, environ, deadline, **options)
    answer = _api(command, CREDENTIAL, environ, deadline, **options)
    rows = answer.get('data') if type(answer) is dict else None
    if type(rows) is not list:
        raise ReadError('opencode_credential_invalid')
    found = credentials.console(rows)
    if not _go(found, provider):
        raise ReadError('opencode_go_unsupported')
    return _go_key(found), found[0]['value']['key']


def _go_quota(part, key, generation, reading, now, *, strictly_newer=False):
    previous = opencode_go.bound(part, key, generation)
    meters = opencode_go.merge(previous, reading, now, strictly_newer=strictly_newer)
    return dict(key=key, generation=generation, meters=meters,
                ranking=opencode_go.ranked(part, key, generation, reading))


def _store(settings_path):
    return observations._resolved(observations.window_path(settings_path)).parent / STORE_FILE


def _part(state, family):
    value = state.get(family) if type(state) is dict else None
    if family == 'antigravity' and type(value) is dict:
        record = value.get('account')
        if type(record) is dict and 'pending' not in record and record.get('source') != antigravity.SOURCE:
            return dict(value, account=None)
    return value if type(value) is dict else {}


def _storable_usage(usage):
    usage = usage_balance.storable_ranking(usage)
    if storage.storable(usage):
        return usage
    if type(usage) is not dict or not all(continuity._hex(usage.get(key)) for key in ('key', 'generation')) \
            or not routing._amount(usage.get('started')):
        return None
    # A damaged reading proves no reset, but cannot erase the failed/interrupted-read cooldown.
    started, finished = usage['started'], usage.get('finished')
    return dict(key=usage['key'], generation=usage['generation'], started=started,
                finished=finished if routing._amount(finished) and finished >= started else None,
                ok=False, reset=None, ranking=None)


def _storable(value):
    """The store as the strict write can store it. The file is shared, so one hint that cannot be written back would
    block every family's account and pause updates. Drop unstorable ranking evidence, but keep valid ChatGPT
    attempt timing. Accounts, identities and pause meters are never altered; the strict write still checks them."""
    if storage.storable(value):
        return value
    kept = dict(value)
    for name, part in value.items():
        if type(part) is dict:
            part = kept[name] = dict(part)
            if 'go_quota' in part:
                part['go_quota'] = usage_balance.storable_ranking(part['go_quota'])
            if 'chatgpt_usage' in part:
                part['chatgpt_usage'] = _storable_usage(part['chatgpt_usage'])
            if agy.FIELD in part:
                part[agy.FIELD] = _storable_usage(part[agy.FIELD])
    return kept


def _transition(settings_path, family, step, *, block=True, before_replace=None):
    """One read-validate-write of one family's state under the store lock (ValueError aborts)."""
    with observations._locked(_store(settings_path), block=block) as path:
        if path is None:
            raise storage.StorageError('observation_store_busy')
        value = continuity._owned(path)
        part = _part(value, family)
        value[family] = dict(part, **step(part))
        value = _storable(value)
        if before_replace is None:
            observations._write(path, value)
        else:
            observations._write(path, value, before_replace=lambda: before_replace(_part(value, family)))


def _complete(part, now):
    """The family's complete, proved and fresh account record within its state `part`, else None."""
    found = part.get('account')
    if type(found) is not dict or 'pending' in found or continuity._proved(part) is None \
            or not routing._amount(found.get('observed_at')) \
            or not 0 <= now - found['observed_at'] <= observations.FRESH_SECONDS:
        return None
    return found


def _billable(part, now):
    """The complete, proved account record while ordinary billing still accepts its proof. `_complete` keeps a record
    through its 900th second for the account reader's own schedule; `subscription_billing.problem` calls it stale from
    that second on, and so does this."""
    record = _complete(part, now)
    return record if record is not None and now - record['observed_at'] < observations.FRESH_SECONDS else None


def _account(settings_path, family, now):
    """The family's complete, proved and fresh account record, else None; Claude's native login is rechecked."""
    if settings_path is None or family not in PATHS:
        return None
    try:
        part = _part(observations._read(_store(settings_path)), family)
        native = claude_usage.account(settings_path, now) if family == 'claude' else None
        found = _complete(part, now)
        if family == 'go' and found is not None and opencode_go.refused(settings_path, found['key']):
            return None
    except (OSError, ValueError):
        return None
    if found is None:
        return None
    if family == 'claude' and (native is None or found.get('native') != credentials.native(native)):
        return None
    if family == 'go':
        return dict(found, go_quota=opencode_go.bound(part, found['key'], found['generation'])
                    if found.get('go_usage') is True else {})
    return found


def family(route):
    """The OpenCode family whose exact subscription path `route` names, or None."""
    if type(route) is not dict or route.get('billing_class', 'included_subscription') != 'included_subscription':
        return None
    path = routing_paths.path_of(route.get('route'))
    return next((name for name, value in PATHS.items() if value == path), None)


def applies(route):
    """Whether this producer supplies a route's account: a subscription route on an exact OpenCode path."""
    return family(route) is not None

refused = observations.refused

def _producer(name, current):
    """The billing producer of one family's account record: its key prefix and generation, never the raw key."""
    return 'opencode-%s:%s:%s' % (name, current['key'][:16], current['generation'])


def billing_fact(settings_path, route, now):
    """A pure bounded local read: the account-only fact while the family's read is current; quota stays unknown."""
    name = family(route)
    if name is None or route.get('pool') != POOLS[name]:
        return None
    current = _account(settings_path, name, now)
    if current is None:
        return None
    crossover = 'unknown'
    if name == 'claude':
        native = _native_account(settings_path, now)
        if native is None or current.get('native') != credentials.native(native):
            return None
        overflow = native.get('overflow')
        crossover = 'provider_blocked' if overflow == 'disabled' else \
            'provider_managed' if overflow == 'enabled' else 'unknown'
    return _fact(name, current, route, crossover)


def _fact(name, record, route, crossover):
    """The account-bound billing fact of one account record: the shape `eligible` marks and ranking compares."""
    return dict(producer=_producer(name, record), **subscription_billing.scope(route),
                observed_at=record['observed_at'], valid_until=record['observed_at'] + observations.FRESH_SECONDS,
                paid_crossover=crossover)


def native_current(settings_path, now):
    """Whether the OpenCode Claude fact is current, so its stored native login is the current one (key, generation)."""
    return _account(settings_path, 'claude', now) is not None


def ranking_meters(settings_path, route, now, *, marker):
    """Ranking hints for `route`'s account, valid only while its billing marker is `marker` (the candidate's marker
    from `eligible`). One read of the account store supplies both the marker's record and the Go hints, so a login
    switch between reads can never pair one account's marker with another's hints. Claude's hints come from its own
    store, bound to this record's native login. Empty when anything is unproved, stale, changed or malformed; never
    an exhaustion input."""
    name = family(route)
    if settings_path is None or name is None or route.get('pool') != POOLS[name] or type(marker) is not str:
        return {}
    try:
        part = _part(observations._read(_store(settings_path)), name)
    except (OSError, ValueError):
        return {}
    record = _complete(part, now)
    if record is None or subscription_billing.marker(_fact(name, record, route, 'unknown'), route, now) != marker:
        return {}
    if name == 'claude':
        return claude_usage.ranking_meters(settings_path, route, now, native=record.get('native'))
    if name == 'antigravity':
        return agy.meters(part.get(agy.FIELD), record, route, now)
    if name == 'chatgpt':  # only the Codex batch stored for this binding; never a Go-shaped field
        usage = _usage(part, record)
        return usage_balance.batch_meters(usage.get('ranking'), now=now,
                                          keep=lambda key: CHATGPT_KEY.fullmatch(key) is not None) if usage else {}
    quota = part.get('go_quota')
    if name != 'go' or record.get('go_usage') is not True or type(quota) is not dict \
            or quota.get('key') != record['key'] or quota.get('generation') != record['generation']:
        return {}
    hints = usage_balance.batch_meters(quota.get('ranking'), now=now, keep=lambda key: key in opencode_go.NATIVE)
    # A cached hint must pass the native parser's reset horizon again: the month has no duration to bound it.
    return {key: value for key, value in hints.items() if opencode_go.valid(opencode_go.NATIVE[key], dict(
        exhausted=False, reset_at=value['reset_at'], observed_at=value['latest']))}


def _usage(part, record):
    """The ChatGPT usage record stored for exactly this account record's key and generation, else None."""
    usage = part.get('chatgpt_usage')
    return usage if type(usage) is dict and usage.get('key') == record['key'] \
        and usage.get('generation') == record['generation'] else None


def _usage_due(usage, now, *, paused=False):
    """Whether one more Codex read may start for a binding whose usage record is `usage`. A failed or interrupted read
    waits out the cooldown, from its completion when it returned. A success allows one follow-up once its 900-second
    age or its earliest known reset is reached, never within the minimum spacing of that start. A clock behind the
    record starts nothing."""
    if type(usage) is not dict or not routing._amount(usage.get('started')):
        return True
    started, finished = usage['started'], usage.get('finished')
    if usage.get('ok') is not True:
        return now - (finished if routing._amount(finished) and finished >= started else started) >= CHATGPT_COOLDOWN
    reset = usage.get('reset')
    return now - started >= CHATGPT_SPACING and (
        paused or now - started >= storage.FRESH_SECONDS or not routing._amount(reset) or now >= reset)


def chatgpt_usage_due(settings_path, route, now, *, marker):
    """Whether an on-demand Codex usage read is due for the ChatGPT candidate `route`, answered only while its billing
    marker is still `marker` (the candidate's marker from `eligible`). One read of the account store supplies both the
    marker's record and its usage record, so a login that rotated after the candidate was marked is never answered
    for. A pure local read: no account, no current proof, another binding or an unreadable store is never due."""
    try:
        if family(route) != 'chatgpt' or route.get('pool') != POOLS['chatgpt'] or type(marker) is not str:
            return False
        part = _part(observations._read(_store(settings_path)), 'chatgpt')
        record = _complete(part, now)
        if record is None or subscription_billing.marker(_fact('chatgpt', record, route, 'unknown'), route,
                                                         now) != marker:
            return False
        return _usage_due(_usage(part, record), now)
    except (OSError, ValueError, TypeError):
        return False


def refresh_chatgpt_usage(settings_path, *, environ=None, command=None, binding=None, deadline=None,
                          cancelled=lambda: False):
    """One bounded Codex window read for the proved ChatGPT OAuth binding: `stored`, `busy`, `not_due`, `unbound` or
    `failed`, and nothing else.

    One worker per store holds a dedicated nonblocking lock, never the store's write lock, so picks and account reads
    go on. Under it the binding and the due status are checked again, and a start record that counts as failed is
    written before the exchange: a killed worker leaves the cooldown, not a retry. The reading is published only while
    the same key and generation are still the complete, proved account; a failed read keeps the batch already held.
    Both checks read the clock while holding the account lock, so a wait for it can neither shorten the spacing nor
    carry a binding past its freshness. The worker takes no candidate: it binds to the account proof it finds at the
    start, and that proof must be one ordinary billing still accepts, at the start and again at publication (stale
    once it is 900 seconds old). A success is spaced from the exchange start its meters carry; a failure cools down
    from the exchange's completion."""
    paused = deadline is not None
    try:
        if not isinstance(settings_path, Path) or not settings_path.is_absolute():
            return 'failed'
        store = _store(settings_path)
        if _billable(_part(observations._read(store), 'chatgpt'), int(time.time())) is None:
            return 'unbound'  # before the lock, so an absent store is not created to say so
        with storage._locked(store, block=False, lock=CHATGPT_LOCK) as held:
            if held is None:
                return 'busy'
            bound, skip, marks = {}, [], []

            def start(part):
                now = int(time.time())  # read while the account lock is held
                record = _billable(part, now)
                usage = _usage(part, record) if record else None
                wrong = record is None or binding is not None and (record['key'], record['generation']) != binding
                if wrong or not _usage_due(part.get('chatgpt_usage') if paused else usage, now, paused=paused):
                    skip.append('unbound' if wrong else 'not_due')
                    raise ValueError('skipped')
                if paused and (cancelled() or time.monotonic() >= deadline):
                    raise ValueError('deadline')
                marks.append(chatgpt_limit.watermark(chatgpt_limit._valid(Path(settings_path).parent, now)))
                bound.update(key=record['key'], generation=record['generation'], started=now, finished=None, ok=False,
                              reset=None, ranking=usage.get('ranking') if usage else None)
                return dict(chatgpt_usage=dict(bound))
            try:
                _transition(settings_path, 'chatgpt', start, block=not paused)
            except ValueError:
                if skip:
                    return skip[0]
                raise
            timeout = min(codex_reset.TIMEOUT, deadline - time.monotonic()) if paused else codex_reset.TIMEOUT
            if cancelled() or timeout <= 0:
                return 'failed'
            meters, quota = codex_reset.read_windows(environ=environ, command=command, timeout=timeout, quota=True)
            finished = int(time.time())  # the exchange's completion: what a failure cools down from

            def publish(part):
                if paused and (cancelled() or time.monotonic() >= deadline):
                    raise ValueError('deadline')
                record = _billable(part, int(time.time()))  # read while the account lock is held
                usage = _usage(part, record) if record else None
                if usage is None or continuity._proved(part, bound['key']) != bound['generation'] \
                        or usage.get('started') != bound['started'] or usage.get('ok') is not False:
                    skip.append('unbound')  # logged out, rotated or superseded during the read: nothing is published
                    raise ValueError('skipped')
                change = dict(bound, finished=finished)
                if meters:
                    first = next(iter(meters.values()))
                    change.update(ok=bool(quota) if paused else True, started=max(bound['started'], first['earliest']),
                                  reset=min(meter['reset_at'] for meter in meters.values()),
                                  ranking=usage_balance.batch_after(bound['ranking'], earliest=first['earliest'],
                                                                     latest=first['latest'], meters=meters))
                    if quota:
                        change['quota'] = dict(earliest=first['earliest'], latest=first['latest'], meters=quota)
                        if marks[0] is not None:
                            change['quota_mark'] = marks[0]
                return dict(chatgpt_usage=change)

            def verify(part):
                if _billable(part, int(time.time())) is None or cancelled() or time.monotonic() >= deadline:
                    raise ValueError('deadline')

            try:
                _transition(settings_path, 'chatgpt', publish, block=not paused, before_replace=verify if paused else None)
            except ValueError:
                if not skip:
                    raise
                return skip[0] if meters else 'failed'
            return 'stored' if meters else 'failed'
    except KeyboardInterrupt:
        if paused:
            raise
        return 'failed'
    except (OSError, ValueError, TypeError, LookupError, RecursionError):
        return 'failed'  # an interrupted or broken read publishes nothing; its start record keeps the cooldown


def _apply_chatgpt_snapshot(settings_path, original, binding, deadline, *, floor=None, cancelled=lambda: False):
    with storage._locked(_store(settings_path), block=False) as path:
        if path is None:
            return None
        now = int(time.time())
        part = _part(observations._read(path), 'chatgpt')
        account = _billable(part, now)
        if account is None or (account['key'], account['generation']) != binding:
            return None
        usage = _usage(part, account)
        latest = chatgpt_limit.watermark(original)
        batch = usage.get('quota') if latest is not None and usage and usage.get('ok') is True \
            and usage.get('quota_mark') == latest else None
        meters = usage_balance.batch_meters(batch, now=now, keep=lambda key: CHATGPT_KEY.fullmatch(key) is not None)
        if not meters or len(meters) != len(batch['meters']):
            return None
        return chatgpt_limit.apply(Path(settings_path).parent, original, binding, meters, now, deadline,
                                   floor=floor, cancelled=cancelled)


def record_chatgpt_limit(settings_path, *, observed_at_ms, event_id):
    deadline = time.monotonic() + codex_reset.TIMEOUT
    now = int(time.time())
    original, floor = chatgpt_limit.record(Path(settings_path).parent, now, observed_at_ms, event_id)
    account = _account(settings_path, 'chatgpt', now)
    if floor is None or account is None:
        return original
    binding = (account['key'], account['generation'])
    refresh_chatgpt_usage(settings_path, binding=binding, deadline=deadline)
    return _apply_chatgpt_snapshot(settings_path, original, binding, deadline, floor=floor) or original


def _revisable_chatgpt_pause(settings_path, now):
    """`(active Codex-sourced pause, current account, its binding)` when a Codex batch may revise that pause, else
    None."""
    original = chatgpt_limit._valid(Path(settings_path).parent, now)
    if not original or original.get('source') != 'codex':
        return None
    account = _account(settings_path, 'chatgpt', now)
    if account is None:
        return None
    binding = (account['key'], account['generation'])
    if 'binding' in original and original['binding'] != list(binding):
        return None
    return original, account, binding


def background_chatgpt_usage(settings_path, *, environ=None, command=None):
    """The plugin's background usage read. A stored batch may also end an active pause early, under every check a
    pick's inline recheck applies, so a plan that reset early is noticed even when no pick needs it."""
    state = refresh_chatgpt_usage(settings_path, environ=environ, command=command)
    if state == 'stored':
        try:
            found = _revisable_chatgpt_pause(settings_path, int(time.time()))
            if found is not None:
                _apply_chatgpt_snapshot(settings_path, found[0], found[2], time.monotonic() + codex_reset.TIMEOUT)
        except (OSError, ValueError, TypeError, LookupError, RecursionError):
            pass  # the original pause stays in force
    return state


def recheck_chatgpt_limit(settings_path, route, now, *, marker, deadline=None, cancelled=lambda: False):
    bound = time.monotonic() + codex_reset.TIMEOUT
    deadline = bound if deadline is None else min(deadline, bound)
    try:
        if cancelled() or time.monotonic() >= deadline:
            return False
        if family(route) != 'chatgpt' or route.get('pool') != POOLS['chatgpt'] or type(marker) is not str:
            return False
        found = _revisable_chatgpt_pause(settings_path, now)
        if found is None:
            return False
        original, account, binding = found
        if subscription_billing.marker(_fact('chatgpt', account, route, 'unknown'), route, now) != marker:
            return False
        if _apply_chatgpt_snapshot(settings_path, original, binding, deadline, cancelled=cancelled) is not None:
            return True
        if cancelled() or refresh_chatgpt_usage(settings_path, binding=binding, deadline=deadline,
                                                 cancelled=cancelled) != 'stored':
            return False
        return _apply_chatgpt_snapshot(settings_path, original, binding, deadline, cancelled=cancelled) is not None
    except (OSError, ValueError, TypeError, LookupError, RecursionError):
        return False


def _quota_gate(settings_path, route, now, producer=None, *, rechecked=False, earliest=False):
    """Refuse confirmed exhaustion until reset. A Go, Claude, Google or Antigravity billing producer must still be
    current; ChatGPT retains its separate limit mark."""
    name = family(route)
    if name in ('claude', 'go'):
        if route.get('pool') != POOLS[name]:
            return None, None
        found = _account(settings_path, name, now)
        if producer is not None and (found is None or _producer(name, found) != producer):
            return BILLING_UNVERIFIED, None  # the fact's login is no longer the current one: no quota for it
        if found is None:
            return None, None
        if name == 'go':
            meters = opencode_go.active(found['go_quota'], now,
                                        original=route.get('_quota_evidence') if rechecked else None)
            boundary = min if earliest else max
            left = boundary((meter['reset_at'] - now for meter in meters.values()), default=None)
            return (EXHAUSTED, left) if left is not None else (None, None)
        bound, left = claude_usage._bound_exhaustion(settings_path, route, now, found['native'],
                                                    required=rechecked, earliest=earliest,
                                                    original=route.get('_quota_evidence') if rechecked else None)
        if not bound and producer is not None:
            return BILLING_UNVERIFIED, None  # the native login changed after the fact's read: its proof is lost
        return (EXHAUSTED, left) if left is not None else (None, None)
    if name == 'google':
        if route.get('pool') != POOLS[name]:
            return None, None
        found = _account(settings_path, name, now)
        if producer is not None and (found is None or _producer(name, found) != producer):
            return BILLING_UNVERIFIED, None
        if settings_path is None:
            return None, None
        kind, left = google_limit.status(Path(settings_path).parent, now,
                                         binding=(found['key'], found['generation']) if found else None)
        return (EXHAUSTED, left) if kind == 'quota' else (BILLING_UNVERIFIED, None) if kind == 'ineligible' \
            else (None, None)
    if name == 'antigravity':
        if route.get('pool') != POOLS[name]:
            return None, None
        try:
            part = _part(observations._read(_store(settings_path)), name) if settings_path is not None else {}
        except (OSError, ValueError):
            return BILLING_UNVERIFIED, None
        found = _complete(part, now)
        if producer is not None and (found is None or _producer(name, found) != producer):
            return BILLING_UNVERIFIED, None
        return agy.gate(part, found, route, now, earliest=earliest)
    if name == 'chatgpt':
        found = _account(settings_path, name, now)
        if producer is not None and (found is None or _producer(name, found) != producer):
            return BILLING_UNVERIFIED, None
        binding = (found['key'], found['generation']) if found else None
        left = chatgpt_limit.remaining(Path(settings_path).parent, now, binding=binding, required=rechecked) \
            if settings_path is not None else None
        return (EXHAUSTED, left) if left else (None, None)
    return None, None


def quota_problem(settings_path, route, now, producer=None, *, rechecked=False):
    """`quota_exhausted` on positive evidence, or `billing_unverified` when a Go or Claude billing producer is no
    longer current. None otherwise. Without a producer the current login is used."""
    return _quota_gate(settings_path, route, now, producer, rechecked=rechecked)[0]


def quota_retry_after(settings_path, route, now):
    return _quota_gate(settings_path, route, now)[1]


def recheck_go_quota(settings_path, route, *, marker, deadline, cancelled, command=None, environ=None):
    """Recheck bound Go meters without acquiring or renewing billing."""
    if settings_path is None or type(marker) is not str or family(route) != 'go' or route.get('pool') != POOLS['go']:
        return
    environ = os.environ if environ is None else environ

    def budget():
        if cancelled():
            raise KeyboardInterrupt
        if time.monotonic() >= deadline:
            raise ReadError('opencode_timeout')

    def verified(part, binding=None):
        budget()
        now = int(time.time())
        record = _billable(part, now)
        if record is None or record.get('go_usage') is not True or \
                binding is not None and (record['key'], record['generation']) != binding or \
                opencode_go.refused(settings_path, record['key']) or \
                subscription_billing.marker(_fact('go', record, route, 'unknown'), route, now) != marker:
            raise ReadError('opencode_go_unsupported')
        budget()
        return record

    try:
        budget()
        with lifecycle._pool_lock(settings_path, GO_PROOF_LOCK) as locked:
            if not locked:
                return
            path = _store(settings_path)
            part = _part(observations._read(path), 'go')
            record = verified(part)
            key, generation = record['key'], record['generation']
            if not opencode_go.active(opencode_go.bound(part, key, generation), int(time.time())):
                return
            with opencode_go.guard(settings_path, key, deadline, cancelled=cancelled) as reserve, ExitStack() as owned:
                if reserve is None:
                    return
                with storage._locked(path, block=False) as writable:
                    if writable is None:
                        return
                    verified(_part(observations._read(path), 'go'), (key, generation))
                    finish, refuse = owned.enter_context(reserve())
                command = command or default_command(environ)
                active, secret = _go_live(command, environ, deadline, cancelled=cancelled)
                if active != key:
                    return
                verified(_part(observations._read(path), 'go'), (key, generation))
                reading = opencode_go.sample(secret, deadline,
                                             reader=lambda key, end: _go_request(key, end, cancelled=cancelled),
                                             refused=refuse)
                budget()
                if not reading[1] or _go_live(command, environ, deadline, cancelled=cancelled)[0] != key:
                    return

                def publish(part):
                    verified(part, (key, generation))
                    now = int(time.time())
                    quota = _go_quota(part, key, generation, reading, now, strictly_newer=True)
                    if quota['meters'] == opencode_go.bound(part, key, generation):
                        raise ReadError('opencode_go_unsupported')
                    return dict(go_quota=quota)

                _transition(settings_path, 'go', publish, block=False,
                            before_replace=lambda part: verified(part, (key, generation)))
                finish(reading[0])
    except (OSError, ReadError, ValueError):
        return


def _native_account(settings_path, now):
    try:
        return claude_usage.account(settings_path, now)
    except (OSError, ValueError):
        return None


def _observe(rows, name, settings_path, command, environ, deadline, observed):
    """(key, extra record fields) for one family from the credential rows, or a fixed ReadError. A Go key derived
    from the rows is put in `observed` before the listing is read, so a listing problem still records it (pending)."""
    if name == 'claude':
        key, native = credentials.claude(rows, claude_usage.account(settings_path, int(time.time())))
        return key, dict(native=native)
    if name == 'chatgpt':
        return credentials.chatgpt(rows), {}
    if name == 'google':
        return credentials.google(rows), {}
    found = credentials.console(rows)
    observed.append(_go_key(found))
    supported = _go(found, _api(command, PROVIDER, environ, deadline))
    return observed[0], dict(go_usage=supported, usage_key=found[0]['value']['key'] if supported else None)


def refresh(settings_path, *, families=FAMILIES, force=False, command=None, environ=None, timeout=TIMEOUT, need=(),
            agy_command=None):
    """At most one bounded credential read (and Go's provider read) for the wanted families that are not current.

    Returns `{state, reason, families}` with fixed reasons only. An observed refusal ends that family's continuity;
    a transport failure brings back only proved continuity, pending; an interrupted read leaves an unprovable fence.
    """
    environ = os.environ if environ is None else environ
    wanted = tuple(name for name in FAMILIES if name in families)
    if not wanted:
        return dict(state='fresh', reason=None, families={})
    try:
        with lifecycle._pool_lock(settings_path, LOCK, timeout + lifecycle.LOCK_EXTRA) as locked, ExitStack() as readers:
            if not locked:
                return dict(state='busy', reason='reader_busy', families={})
            now = int(time.time())
            state = continuity._owned(_store(settings_path))  # unsafe: no exchange; malformed: reinitialized
            if not force:
                wanted = tuple(name for name in wanted if _account(settings_path, name, now) is None)
                if not wanted:
                    return dict(state='fresh', reason=None, families={})
                failures = [_part(state, name).get('failure') for name in wanted]
                if all(type(item) is dict and routing._amount(item.get('at'))
                       and 0 <= now - item['at'] < lifecycle.FAILURE_BACKOFF for item in failures):
                    reason = failures[0].get('reason')
                    return dict(state='backoff', reason=reason if reason in REASONS else 'observation_store_invalid',
                                families={})
            go_busy = 'go' in wanted and not readers.enter_context(lifecycle._pool_lock(settings_path, GO_PROOF_LOCK))
            if go_busy:
                wanted = tuple(name for name in wanted if name != 'go')
                if not wanted:
                    return dict(state='busy', reason='reader_busy', families={})
            if 'claude' in wanted and (_native_account(settings_path, now) is None
                                       or need and not claude_usage.usable(settings_path, now)):
                # The OpenCode Claude identity is the native login: the existing bounded native reader, with the
                # `5h`/`7d` windows only when the route demands them (`need`), never for ChatGPT or Go.
                claude_usage.refresh(settings_path, need=tuple(need), environ=environ)
            held = {name: {} for name in wanted}
            for name in wanted:
                _transition(settings_path, name, lambda part, name=name: continuity._fence(part, held[name]))
            deadline = time.monotonic() + timeout
            opencode_wanted = tuple(name for name in wanted if name != 'antigravity')
            outcome = {'go': 'reader_busy'} if go_busy else {}
            if opencode_wanted:
                try:
                    command = command or default_command(environ)
                    answer = _api(command, CREDENTIAL, environ, deadline)
                    rows = answer.get('data') if type(answer) is dict else None
                    if type(rows) is not list:
                        raise ReadError('opencode_credential_invalid')
                except (ReadError, OSError, ValueError) as error:
                    reason = str(error) if str(error) in REASONS else 'observation_store_invalid'
                    for name in opencode_wanted:
                        _transition(settings_path, name, lambda part, name=name: dict(
                            continuity._settle(part, held[name]), failure=dict(at=int(time.time()), reason=reason)))
                        outcome[name] = reason
                    if 'antigravity' not in wanted:
                        return dict(state='failed', reason=reason, families=outcome)
                else:
                    for name in opencode_wanted:
                        outcome[name] = _record(settings_path, name, rows, held[name], command, environ, deadline)
            if 'antigravity' in wanted:
                outcome['antigravity'] = agy.record_account(settings_path, held['antigravity'], environ, timeout,
                                                            agy_command=agy_command)
            if all(outcome.get(name) for name in wanted) and len(wanted) == 1 and not go_busy:
                only = outcome[wanted[0]]
                return dict(state='failed', reason=only, families=outcome)
            return dict(state='stored' if not any(outcome.values()) else 'partial', reason=None, families=outcome)
    except (ReadError, OSError, ValueError) as error:
        reason = str(error) if str(error) in REASONS else 'observation_store_invalid'
        return dict(state='failed', reason=reason, families={})


def _record(settings_path, name, rows, held, command, environ, deadline):
    """Record one family's observation (its complete account) or its refusal; returns the fixed reason or None."""
    observed = []
    try:
        with ExitStack() as usage:
            key, extra = _observe(rows, name, settings_path, command, environ, deadline, observed)
            usage_key = extra.pop('usage_key', None)
            sample = finish = None
            if usage_key is not None:
                try:
                    reserve = usage.enter_context(opencode_go.guard(settings_path, key, deadline, cancelled=lambda: False))
                    if reserve is not None:
                        finish, refuse = usage.enter_context(reserve())
                except (OSError, ValueError):
                    pass  # Optional usage does not invalidate complete billing proof.
                if finish is not None:
                    sample = opencode_go.sample(usage_key, deadline, reader=_go_request, refused=refuse)
                    if sample[1] and _go_live(command, environ, deadline)[0] != key:
                        raise ReadError('opencode_go_workspace_mismatch')
            if name == 'go' and opencode_go.refused(settings_path, key) and not (sample and sample[2] and sample[2][1]):
                raise ReadError('opencode_go_unsupported')
            _transition(settings_path, name, continuity._observe(key, held))
            generation = held['observed']
            record = dict(key=key, generation=generation, observed_at=int(time.time()), **extra)

            def publish(part):  # the complete account, only while the state still proves its generation
                if continuity._proved(part, key) != generation:
                    raise ValueError('observation_store_invalid')
                change = dict(account=record, failure=None)
                if sample is not None:
                    change['go_quota'] = _go_quota(part, key, generation, sample, record['observed_at'])
                return change

            _transition(settings_path, name, publish)
            if finish is not None and sample[1]:
                finish(sample[0])
            return None
    except (ReadError, OSError, ValueError) as error:
        reason = str(error) if str(error) in REASONS else 'observation_store_invalid'
        ended = dict(account=None, identity=None) if reason in REFUSED else None
        kept = continuity._observe(observed[0], held) if observed and 'observed' not in held \
            else lambda part: continuity._settle(part, held)
        _transition(settings_path, name, lambda part: dict(
            ended if ended is not None else kept(part), failure=dict(at=int(time.time()), reason=reason)))
        return reason


def probe_claude_limit(settings_path, *, reset_at, command=None, environ=None, timeout=claude_usage.TIMEOUT):
    """`{state}` of one native probe under the current proved OpenCode Claude login (`claude_usage.probe_limit`).

    The OpenCode fact's native digest must match the complete native account read after it, so a race skips. The
    probe never waits for, or fences, ordinary account reads."""
    try:
        now = int(time.time())
        if type(reset_at) is not int or not isinstance(settings_path, Path) or not settings_path.is_absolute():
            return dict(state='failed')
        folder = storage._resolved(settings_path).parent
        try:
            storage.private(folder, True)
        except FileNotFoundError:
            return dict(state='skipped')
        found = _account(settings_path, 'claude', now)
        observations._read(_store(settings_path))
        state = observations._read(claude_usage._store(settings_path))
        current = claude_usage._current(state, now)
        if found is None or current is None or credentials.native(current) != found['native']:
            return dict(state='skipped')
        return claude_usage.probe_limit(settings_path, expected=(current['key'], current['generation']),
                                        reset_at=reset_at, command=command, environ=environ, timeout=timeout)
    except (OSError, ValueError, KeyboardInterrupt):  # a cancelled read or probe publishes nothing
        return dict(state='failed')
