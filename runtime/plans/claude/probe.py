"""Bounded native Claude usage probes that do not renew or fence billing."""
import os
import time

from runtime.plans.claude import quota as claude_quota, usage as native
from runtime.selection import routing
from runtime import storage

PROBE_FILE = 'claude-limit-probe.json'
PROBE_LOCK = '.claude-limit-probe.lock'
PROBE_INTERVAL = 60
PROBE_KEYS = 8


class _Skip(Exception):
    """The probe can no longer publish to the account that requested it."""


def _hint(reset_at, now):
    return type(reset_at) is int and now < reset_at <= now + claude_quota.LENGTHS['7d'] + storage.CLOCK_MARGIN


def _bound(state, expected, now):
    current = native._current(state, now)
    if current is None or (current['key'], current['generation']) != expected:
        return None
    if not all(field in current for field in ('client_version', 'overflow', 'usage_at', 'scoped')) \
            or current['overflow'] not in ('enabled', 'disabled', 'unknown') \
            or not routing._text(current['client_version']) \
            or not (current['usage_at'] is None or routing._amount(current['usage_at'])) \
            or not (current['scoped'] is None or type(current['scoped']) is list):
        raise native.ReadError('observation_store_invalid')
    return current


def _attempt(value):
    return routing._amount(value) or (type(value) is dict and set(value) == {'failed_at'}
                                      and routing._amount(value['failed_at']))


def _starts(path):
    """Never repair a malformed cooldown; legacy integers are successful starts."""
    if not os.path.lexists(path):
        return {}
    record = storage.read_json(path)
    if type(record) is not dict or set(record) != {'version', 'accounts'} or type(record['version']) is not int \
            or record['version'] != 1:
        raise native.ReadError('observation_store_invalid')
    accounts = record['accounts']
    if type(accounts) is not dict or len(accounts) > PROBE_KEYS \
            or not all(native._hex(key) and _attempt(value) for key, value in accounts.items()):
        raise native.ReadError('observation_store_invalid')
    return accounts


def _live(value, now):
    if type(value) is dict:
        return now - value['failed_at'] < native.FAILURE_BACKOFF
    return now - value < PROBE_INTERVAL


def _ended(state, key, generation):
    """Retire only this exact generation, including its suspension or pending re-observation."""
    pending = state.get('account')
    suspended = state.get('identity') is None and type(pending) is dict and pending.get('pending') is True \
        and pending.get('suspended') == dict(key=key, generation=generation)
    if not suspended and native._proved(state, key) != generation:
        raise _Skip()
    return dict(account=None, identity=None)


def _budget(deadline, cancelled):
    left = deadline - time.monotonic()
    if cancelled() or left <= 0:
        raise native.ReadError('claude_timeout')
    return left


def _explicit_refusal(init):
    """Unknown or missing account fields do not prove a logout or a change of billing source."""
    account = init.get('account')
    return type(account) is dict and routing._text(account.get('email')) \
        and routing._optional(account.get('organization'), routing._text) \
        and any(routing._text(account.get(field)) for field in ('tokenSource', 'apiKeySource'))


def _probe(settings_path, *, expected, reset_at, current, cancelled, deadline, command, environ):
    owned = current is not None
    key, generation = expected if type(expected) is tuple and len(expected) == 2 else (None, None)
    if not native._hex(key) or not native._hex(generation) or (not owned and type(reset_at) is not int):
        return dict(state='failed')
    if not owned and not _hint(reset_at, int(time.time())):
        return dict(state='skipped')
    try:
        from runtime.plans.claude import catalog as native_catalog

        _budget(deadline, cancelled)
        command = command or native.default_command(environ)
        with storage._locked(native._store(settings_path), block=False, lock=PROBE_LOCK) as path:
            if path is None:
                raise _Skip()
            probe = path.parent / PROBE_FILE
            # Do not reserve an attempt behind a busy account writer.
            with storage._locked(path, block=False) as writable:
                if writable is None:
                    raise _Skip()
                starts = _starts(probe)
                state = native.observations._read(path)
                now = int(time.time())
                starts = {item: value for item, value in starts.items() if _live(value, now)}
                if key in starts or len(starts) >= PROBE_KEYS or _bound(state, expected, now) is None:
                    raise _Skip()
                if owned:
                    failure = state.get('failure')
                    if not current() or (type(failure) is dict and routing._amount(failure.get('at'))
                                         and now - failure['at'] < native.FAILURE_BACKOFF):
                        raise _Skip()
                elif not _hint(reset_at, now):
                    raise _Skip()
                _budget(deadline, cancelled)
                starts[key] = dict(failed_at=now) if owned else now
                storage._write(probe, dict(version=1, accounts=starts))

            init = None
            try:
                init, use, started, received = native.exchange(
                    command, environ, min(native.TIMEOUT, _budget(deadline, cancelled)))
                native.check_quiet(use)
                observed = native.parse_identity(init, use)
            except native.ReadError as error:
                if not owned or str(error) != 'claude_account_unsupported' or init is None or not _explicit_refusal(init):
                    raise
                observed = None
            if observed != key:
                _budget(deadline, cancelled)
                native._transition(settings_path, lambda state: _ended(state, key, generation), block=not owned)
                raise _Skip()

            outcome = {}

            def commit(state):
                at = int(time.time())
                account = _bound(state, expected, at)
                if account is None or (not current() if owned else not _hint(reset_at, at)):
                    raise _Skip()
                snapshot = native_catalog.stored(settings_path, native.CLIENT)
                bound = snapshot is not None and snapshot['binding'] == native._binding_of(account)
                sample = claude_quota.evidence(use, snapshot['models'] if bound else [], started=started,
                                              received=received, include_usage=True)
                if sample is None:
                    raise _Skip()
                usable = bool(sample['meters'] or sample['scopes_complete'])
                if owned and not usable:
                    raise _Skip()
                _budget(deadline, cancelled)
                outcome['state'] = 'stored' if usable else 'skipped'
                return native._quota_change(state, expected, sample, at, merge=usable)

            def verify(state):
                at = int(time.time())
                if _bound(state, expected, at) is None or (not current() if owned else not _hint(reset_at, at)):
                    raise _Skip()
                _budget(deadline, cancelled)

            native._transition(settings_path, commit, block=False, before_replace=verify)
            if owned:
                starts[key] = now
                storage._write(probe, dict(version=1, accounts=starts))
            return dict(state=outcome['state'])
    except _Skip:
        return dict(state='skipped')
    except KeyboardInterrupt:
        if owned:
            raise
        return dict(state='failed')
    except (native.ReadError, OSError, ValueError, RecursionError):
        return dict(state='failed')


def probe_limit(settings_path, *, expected, reset_at, command=None, environ=None, timeout=native.TIMEOUT):
    """Confirm a limit event under its existing hint and account binding."""
    return _probe(settings_path, expected=expected, reset_at=reset_at, current=None, cancelled=lambda: False,
                  deadline=time.monotonic() + timeout, command=command, environ=os.environ if environ is None else environ)


def recheck(settings_path, *, expected, deadline, cancelled, current, command=None, environ=None):
    """Refresh quota for the decision that owns this proof and deadline."""
    return _probe(settings_path, expected=expected, reset_at=None, current=current, cancelled=cancelled,
                  deadline=deadline, command=command, environ=os.environ if environ is None else environ)
