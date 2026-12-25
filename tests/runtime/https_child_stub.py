"""A plan child with no network: it answers one known secret and refuses another."""
from runtime import https_reader, processes

SECRET = "S" * 264
BODY = b'{"ok": 1}'


def fetch_one(secret, timeout):
    if secret == "R":
        raise processes.ReadError("refused")
    return BODY if secret == SECRET else None


def child(timeout):
    return https_reader.serve(fetch_one, timeout, max_secret=4096)
