#!/usr/bin/env python3
"""List a worktree's leftover files by their stored names, fingerprint paths in it, check a worktree's identity,
or remove approved leftovers. `sort`, `expand`, `manifest` and `identity` only read; `discard` and `caches` remove."""
import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys

LISTED = (b"node_modules/", b"__pycache__/", b".pytest_cache/", b".mypy_cache/", b".ruff_cache/", b".DS_Store")
STATUS = ("status", "--porcelain=v1", "-z")
SORT = (*STATUS, "--ignored", "--untracked-files=normal")
EXPAND = (*STATUS, "--untracked-files=all")
EACH = (*STATUS, "--ignored", "--untracked-files=all")
ABSOLUTE = ("rev-parse", "--path-format=absolute")
BROKEN = "the worktree's Git pointer is broken"
# What a paused rebase, merge, cherry-pick, revert or bisect, or a stash it set aside, leaves in a worktree's own Git folder.
# `sequencer` holds the commits a multi-commit cherry-pick or revert has still to apply. `AUTO_MERGE` is not listed: Git
# leaves it after a clean, finished rebase, and a paused merge or rebase is already marked by MERGE_HEAD or its folder.
# Conflicts no marker names (a conflicted `stash pop`, `merge --squash` or `cherry-pick --no-commit`) are caught by the
# unmerged-index check instead. `NOTES_MERGE_WORKTREE` holds an unfinished `git notes merge`.
PAUSED = ("rebase-merge", "rebase-apply", "sequencer", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG",
          "MERGE_AUTOSTASH", "NOTES_MERGE_WORKTREE")
USAGE = ("invalid arguments; give sort, expand, manifest, discard, caches or identity, then --worktree <dir> and "
         "what that mode takes: --path <relative path>, --digest <digest>, --primary <dir>, --branch <name> or "
         "--detached, --head <commit> (the full hash)")
UNTOUCHED, PARTLY = "nothing in it was removed", "it may be partly removed"
UNREPORTED = "it was removed, but reporting that failed"
COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
CAPABLE = (hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY") and hasattr(os, "fchdir")
           and os.listdir in os.supports_fd and os.stat in os.supports_follow_symlinks
           and {os.open, os.stat, os.readlink, os.unlink, os.rmdir} <= os.supports_dir_fd)
FOLDER = os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
ABOVE = getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0)
FILE = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)


class Refused(Exception):
    """The answer cannot be trusted, or the removal must not go on."""


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Refused(USAGE)


def _git(*args, at=None, codes=(0,)):
    """Run Git in the current folder, or in `at`, and return its exit code and output.
    It takes no optional lock, so it never rewrites the index; the Git variables this process inherited are dropped.
    Pathspecs are literal names. Anything Git writes to standard error makes the answer incomplete."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env |= {"LC_ALL": "C", "GIT_OPTIONAL_LOCKS": "0"}
    command = ["git", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "--literal-pathspecs"]
    try:
        done = subprocess.run([*command, *(("-C", at) if at else ()), *args], env=env, capture_output=True, timeout=120)
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        raise Refused("Git could not run") from error
    if done.returncode not in codes or done.stderr:
        raise Refused("Git could not read the worktree completely")
    return done.returncode, done.stdout


def _out(*args, at=None):
    return _git(*args, at=at)[1]


def _line(*args, at=None):
    return _out(*args, at=at).removesuffix(b"\n")


def _same(first, second):
    try:
        return os.path.samefile(first, second)
    except OSError:
        return False


def _device(info):
    """The device an entry is on. A folder on another device than the worktree's top folder is a mount."""
    return info.st_dev


def _enter(worktree):
    """Open the worktree's top folder one component at a time from the root, never through a link, and make it the
    current folder, so Git and every descriptor work on the same folder whatever the name points to later."""
    if not CAPABLE:
        raise Refused("this system cannot read a worktree safely")
    parts = (worktree[:-1] if worktree.endswith("/") else worktree).split("/")
    if parts[0] != "" or len(parts) < 2 or any(part in ("", ".", "..") for part in parts[1:]):
        raise Refused("--worktree must be an absolute path with no empty, '.' or '..' part")
    try:
        top = os.open("/", ABOVE)
        for index, part in enumerate(parts[1:], 2):
            above = top
            try:
                top = os.open(part, FOLDER if index == len(parts) else ABOVE, dir_fd=above)
            finally:
                os.close(above)
    except OSError as error:
        raise Refused("--worktree, or a folder above it, is a symbolic link or not a folder") from error
    try:
        os.fchdir(top)
        if not os.path.samestat(os.stat(_line("rev-parse", "--show-toplevel")), os.fstat(top)):
            raise Refused("--worktree is not the worktree's top folder")
    except BaseException:
        os.close(top)
        raise
    return top


def _relative(path):
    """One stored name below the top folder, as its parts. One trailing slash is accepted, as Git prints a folder."""
    name = os.fsencode(path)
    name = name[:-1] if name.endswith(b"/") else name
    parts = name.split(b"/")
    if name.startswith(b"/") or any(part in (b"", b".", b"..") or part.lower() == b".git" for part in parts):
        raise Refused("each --path must be a relative path with no empty, '.', '..' or '.git' part")
    return parts


def _unsafe(name):
    """A control character or bytes that are not UTF-8: such a name cannot be typed into a command safely."""
    try:
        name.decode("utf-8")
    except UnicodeDecodeError:
        return True
    return any(byte < 0x20 or byte == 0x7F for byte in name)


def _rebuildable(status, name):
    """Ignored, and the last path component, as Git printed it, is a listed name or a compiled Python file."""
    if status != "!!" or _unsafe(name):
        return False
    folder = name.endswith(b"/")
    last = name[:-1].rsplit(b"/", 1)[-1] + b"/" if folder else name.rsplit(b"/", 1)[-1]
    return last in LISTED or (not folder and last.endswith(b".pyc"))


def _fields(raw):
    """Each NUL-ended status entry as (status, name, old name). A rename or copy has one more field, its old name."""
    fields = iter(raw.split(b"\0"))
    entry = next(fields)
    for following in fields:
        if len(entry) < 4 or entry[2:3] != b" ":
            raise Refused("Git's listing could not be read")
        status, old = entry[:2].decode("ascii", "replace"), None
        if "R" in status or "C" in status:
            old, following = following, next(fields, None)
            if following is None:
                raise Refused("Git's listing is incomplete")
        yield status, entry[3:], old
        entry = following
    if entry != b"":
        raise Refused("Git's listing is incomplete")


def _entries(raw, only=None):
    """One row per status entry, with its group."""
    rows = []
    for status, name, old in _fields(raw):
        row = {"status": status, "path": os.fsdecode(name)}
        if old is not None:
            row["from"] = os.fsdecode(old)
        row["group"] = "rebuildable" if _rebuildable(status, name) else "real work"
        if _unsafe(name):
            row["unsafe"] = True
        if only is None or status == only:
            rows.append(row)
    return rows


class _Node:
    """One entry found below an approved path: its name in its folder, what it was, and its row."""

    def __init__(self, name, info, row):
        self.name, self.row, self.children = name, row, []
        self.folder = stat.S_ISDIR(info.st_mode)
        self.inode = (info.st_dev, info.st_ino)
        self.seen = (*self.inode, stat.S_IFMT(info.st_mode)) if self.folder else (
            *self.inode, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    def unchanged(self, info, unlinked=None):
        if self.folder:
            return self.seen == (info.st_dev, info.st_ino, stat.S_IFMT(info.st_mode))
        seen = (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
        if unlinked and self.inode in unlinked:
            return self.seen[:-1] == seen[:-1] and unlinked[self.inode] in (None, seen[-1])
        return self.seen == seen

    def walk(self):
        yield self
        for child in self.children:
            yield from child.walk()


def _open_folder(parent, name, device, node=None):
    """Open one folder below an open folder, never through a link or onto another device, and check it is the
    entry that was seen."""
    try:
        descriptor = os.open(name, FOLDER, dir_fd=parent)
    except OSError as error:
        raise Refused(f"{os.fsdecode(name)!r} is a symbolic link, not a folder, or cannot be opened") from error
    info = os.fstat(descriptor)
    if _device(info) != device or (node is not None and not node.unchanged(info)):
        os.close(descriptor)
        raise Refused(f"{os.fsdecode(name)!r} is on another device (a mount)" if _device(info) != device
                      else f"{os.fsdecode(name)!r} changed while it was read")
    return descriptor


def _parent(top, parts, opened):
    """Open every folder above a path from the top folder; a linked folder or a mount on the way is refused."""
    folder, device = top, _device(os.fstat(top))
    for part in parts[:-1]:
        folder = _open_folder(folder, part, device)
        opened.append(folder)
    return folder, device


def _scan(parent, name, shown, hashed, device):
    """Read one entry and everything below it through descriptors opened from its own folder."""
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if _device(info) != device:
        raise Refused(f"{os.fsdecode(shown)!r} is on another device (a mount)")
    node = _Node(name, info, {"path": os.fsdecode(shown)})
    if node.folder:
        node.row["type"] = "folder"
        descriptor = _open_folder(parent, name, device, node)
        try:
            for child in sorted(os.fsencode(child) for child in os.listdir(descriptor)):
                node.children.append(_scan(descriptor, child, shown + b"/" + child, hashed, device))
        finally:
            os.close(descriptor)
    elif stat.S_ISLNK(info.st_mode):
        node.row["type"], node.row["target"] = "link", os.fsdecode(os.readlink(name, dir_fd=parent))
    elif stat.S_ISREG(info.st_mode):
        node.row["type"] = "file"
        if hashed:
            with open(os.open(name, FILE, dir_fd=parent), "rb") as file:
                if not node.unchanged(os.fstat(file.fileno())):
                    raise Refused(f"{os.fsdecode(shown)!r} changed while it was read")
                node.row["sha256"] = hashlib.file_digest(file, "sha256").hexdigest()
                if not node.unchanged(os.fstat(file.fileno())):
                    raise Refused(f"{os.fsdecode(shown)!r} changed while it was read")
    else:
        node.row["type"] = "other"
    if _unsafe(name) or name.lower() == b".git":
        node.row["unsafe"] = True
    return node


def _nested(folder, shown, device):
    """Refuse a `.git` entry anywhere below an open folder, except the worktree's own. Git lists nothing for a
    folder that holds only a repository, yet removing the worktree deletes it; its other rows say nothing about
    one. No link is followed and no other device is entered."""
    for name in sorted(os.fsencode(name) for name in os.listdir(folder)):
        if name.lower() == b".git":
            if shown or name != b".git":
                raise Refused(f"{os.fsdecode(shown + name)!r} is a repository inside the worktree that Git does not "
                              "list; removing the worktree would delete it")
        elif stat.S_ISDIR(os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode):
            descriptor = _open_folder(folder, name, device)
            try:
                _nested(descriptor, shown + name + b"/", device)
            finally:
                os.close(descriptor)


def _overlooked():
    """Refuse a worktree with a tracked file that Git was told to overlook, by assume-unchanged or skip-worktree.
    An edit to such a file gets no status row, so the worktree would look clean and removing it would lose the edit."""
    for entry in _out("ls-files", "-v", "-z").split(b"\0"):
        if entry[:1].islower() or entry[:1] == b"S":
            raise Refused(f"{os.fsdecode(entry[2:])!r} is marked assume-unchanged or skip-worktree, so Git may hide a "
                          "change to it")


def _statuses(shown):
    """Everything Git says at and below a path: every status of each name, and the names its index holds.
    One name can have two statuses, such as a staged deletion next to the same untracked file."""
    files, folders = {}, {}
    for status, name, _ in _fields(_out(*EACH, "--", shown)):
        (folders if name.endswith(b"/") else files).setdefault(name, []).append(status)
    tracked = {name for name in _out("ls-files", "-z", "--", shown).split(b"\0") if name}
    return files, folders, tracked


def _inspect(top, parts, hashed=True):
    """One path's entries with their Git statuses, and the digest row that changes when any of it changes."""
    shown = b"/".join(parts)
    opened = []
    try:
        parent, device = _parent(top, parts, opened)
        root = _scan(parent, parts[-1], shown, hashed, device)
    finally:
        for descriptor in opened:
            os.close(descriptor)
    files, folders, tracked = _statuses(shown)
    nodes = list(root.walk())
    rows, found = [node.row for node in nodes], set()
    for node in nodes:
        name = os.fsencode(node.row["path"])
        own = name + b"/" if node.folder else name
        found.add(own)
        inside = [folder for folder in folders if own.startswith(folder)]
        statuses = folders.get(own) if node.folder else files.get(name) or (folders[max(inside, key=len)] if inside else None)
        if statuses:
            node.row["status"] = sorted(statuses)
        if name in tracked:
            node.row["tracked"] = True
    for name, statuses in sorted({**files, **folders}.items()):
        if name not in found:
            rows.append({"path": os.fsdecode(name), "type": "missing", "status": sorted(statuses)})
    lines = [json.dumps(row, sort_keys=True) for row in rows]
    every = [status for row in rows for status in row.get("status", ())]
    summary = {"digest": hashlib.sha256("\n".join(lines).encode("ascii")).hexdigest(), "path": os.fsdecode(shown),
               "entries": len(lines), "statuses": sorted(set(every)), "tracked": len(tracked),
               "staged": sum(status not in ("??", "!!") for status in every)}
    if any(row.get("unsafe") for row in rows):
        summary["unsafe"] = True
    return root, lines, summary


def _removable(root, summary, allowed):
    """Why one inspected path must stay, or None: nothing in it may be tracked, staged, unsafe or of another status."""
    if summary["tracked"] or summary["staged"]:
        return "Git tracks or stages a path in it"
    if summary.get("unsafe"):
        return "it holds a repository or a name that cannot be typed"
    if any(not set(node.row.get("status", ())) <= allowed or "status" not in node.row
           for node in root.walk() if node.row["type"] in ("file", "link")):
        return "it holds a file with another Git status"
    return None


def _delete(parent, node, device, unlinked):
    """Remove one scanned entry through its folder's descriptor. Anything that is not what was scanned stops it."""
    info = os.stat(node.name, dir_fd=parent, follow_symlinks=False)
    if not node.unchanged(info, unlinked):
        raise Refused(f"{node.row['path']!r} changed before it was removed")
    if not node.folder:
        fd = None
        if info.st_nlink > 1 and stat.S_ISREG(info.st_mode):
            try:
                fd = os.open(node.name, FILE, dir_fd=parent)
            except PermissionError:
                pass
        try:
            if fd is not None and not node.unchanged(os.fstat(fd), unlinked):
                raise Refused(f"{node.row['path']!r} changed before it was removed")
            os.unlink(node.name, dir_fd=parent)
            if info.st_nlink > 1:
                # shortcut: unreadable or non-regular hard links cannot be fstat'd after unlink, upgrade if platform fd opens them
                unlinked[node.inode] = os.fstat(fd).st_ctime_ns if fd is not None else None
            else:
                unlinked.pop(node.inode, None)
        finally:
            if fd is not None:
                os.close(fd)
        return
    descriptor = _open_folder(parent, node.name, device, node)
    try:
        if {os.fsencode(name) for name in os.listdir(descriptor)} != {child.name for child in node.children}:
            raise Refused(f"{node.row['path']!r} changed before it was removed")
        for child in node.children:
            _delete(descriptor, child, device, unlinked)
    finally:
        os.close(descriptor)
    os.rmdir(node.name, dir_fd=parent)


def _take(top, parts, shown, check, done):
    """Read one path, check it again with `check`, remove it straight after, and report it with `done`. A refusal
    names the path and says whether any of it can be gone: nothing before the removal starts, perhaps some of it
    after, all of it when only the report failed."""
    try:
        root, _, summary = _inspect(top, parts, hashed=check.hashed)
        reason = check(root, summary)
        if reason:
            raise Refused(reason)
    except (OSError, RecursionError, Refused) as error:
        raise Refused(f"{shown}: {_reason(error)}; {UNTOUCHED}") from error
    opened = []
    try:
        try:
            parent, device = _parent(top, parts, opened)
            _delete(parent, root, device, {})
        finally:
            for descriptor in opened:
                os.close(descriptor)
    except (OSError, RecursionError, Refused) as error:
        raise Refused(f"{shown}: {_reason(error)}; {PARTLY}") from error
    try:
        done(shown)
    except (OSError, ValueError) as error:
        raise Refused(f"{shown}: {UNREPORTED} ({type(error).__name__}); nothing after it was touched") from error


def _reason(error):
    return str(error) if isinstance(error, Refused) else f"it could not be read or removed ({type(error).__name__})"


def _approved(digest):
    """The check for one approved path: the digest the user approved, and nothing that must stay."""
    def check(root, summary):
        if summary["digest"] != digest:
            return "it is not what was approved: its digest changed"
        return _removable(root, summary, {"??", "!!"})
    check.hashed = True
    return check


def _cache(name):
    """The check for one rebuildable row: still that one ignored entry, and nothing in it that must stay."""
    def check(root, summary):
        if list(_fields(_out(*SORT, "--", name.removesuffix(b"/")))) != [("!!", name, None)] or root.folder != name.endswith(b"/"):
            return "it is no longer one ignored entry"
        return _removable(root, summary, {"!!"})
    check.hashed = False
    return check


def _records(primary):
    """The worktrees a repository registers: path, branch, locked. The first one is its main checkout."""
    records = []
    for field in _out("worktree", "list", "--porcelain", "-z", at=primary).split(b"\0"):
        if field.startswith(b"worktree "):
            records.append({"path": os.fsdecode(field[len(b"worktree "):]), "branch": None, "locked": False})
        elif records and field.startswith(b"branch refs/heads/"):
            records[-1]["branch"] = os.fsdecode(field[len(b"branch refs/heads/"):])
        elif records and (field == b"locked" or field.startswith(b"locked ")):
            records[-1]["locked"] = True
    return records


def _pointed(worktree, pointer):
    """The Git folder a worktree's `.git` file names, read as Git reads it: every trailing CR and LF is dropped,
    and a relative name starts at the worktree. The pointer is broken only when that folder is verified absent."""
    try:
        if not stat.S_ISREG(os.lstat(pointer).st_mode):
            raise Refused("the path's .git is not a worktree pointer file")
        with open(os.open(pointer, FILE), "rb") as file:
            named = file.read(1 << 16).rstrip(b"\r\n")
    except OSError as error:
        raise Refused("the path is not a worktree folder") from error
    if not named.startswith(b"gitdir: ") or named == b"gitdir: ":
        raise Refused("the path's .git is not a worktree pointer file")
    named = os.path.join(os.fsencode(worktree), named[len(b"gitdir: "):])
    try:
        os.lstat(named)
    except FileNotFoundError as error:
        raise Refused(BROKEN) from error
    except (OSError, ValueError) as error:
        raise Refused("the Git folder that the path's .git names could not be checked") from error
    return named


def identity(worktree, primary, branch, head=None):
    """Enter the named folder only when it is the worktree this repository registers under that name and nothing
    else, on that branch, where None is a detached head, and, when `head` is given, at that commit. Returns the
    open top folder and the row."""
    if not primary or not os.path.isabs(worktree) or os.path.realpath(worktree) != worktree:
        raise Refused("--worktree must be an absolute path that is not, and does not pass through, a symbolic link, "
                      "and --primary must name the repository's main checkout")
    primary = os.path.abspath(primary)
    records = _records(primary)
    if not records or not _same(records[0]["path"], primary):
        raise Refused("--primary is not the repository's main checkout")
    mine = [record for record in records[1:] if record["path"] == worktree]
    if len(mine) != 1 or mine[0]["locked"] or mine[0]["branch"] != branch:
        raise Refused("the repository does not register this path as an unlocked worktree on that branch")
    if any(record is not mine[0] and os.path.realpath(record["path"]) == worktree for record in records):
        raise Refused("another registered worktree resolves to this path")
    pointer = os.path.join(worktree, ".git")
    named = _pointed(worktree, pointer)
    common = _line(*ABSOLUTE, "--git-common-dir", at=primary)
    top = _enter(worktree)
    try:
        git_dir = _line(*ABSOLUTE, "--git-dir")
        if not _same(_line(*ABSOLUTE, "--git-common-dir"), common):
            raise Refused("the path belongs to another repository")
        try:
            with open(os.path.join(git_dir, b"gitdir"), "rb") as file:
                backlink = os.fsdecode(file.read(1 << 16).removesuffix(b"\n"))
        except OSError as error:
            raise Refused("the worktree's backlink could not be read") from error
        if (not _same(named, git_dir) or not _same(os.path.dirname(git_dir), os.path.join(common, b"worktrees"))
                or backlink != pointer):
            raise Refused("the repository's backlink does not point at this path")
        for name in PAUSED:
            if os.path.lexists(os.path.join(git_dir, os.fsencode(name))):
                raise Refused(f"a Git operation is paused in the worktree ({name})")
        if _out("ls-files", "--unmerged", "-z"):
            raise Refused("the worktree has unresolved conflicts")
        code, name = _git("symbolic-ref", "--short", "-q", "HEAD", codes=(0, 1))
        if (os.fsdecode(name.removesuffix(b"\n")) if code == 0 else None) != branch:
            raise Refused("the worktree is not on that branch")
        live = os.fsdecode(_line("rev-parse", "--verify", "HEAD^{commit}"))
        if head is not None and live != head:
            raise Refused("the worktree's HEAD is not the commit that was confirmed")
        return top, {"worktree": worktree, "branch": branch, "head": live}
    except BaseException:
        os.close(top)
        raise


def run(args, done):
    """Do one mode. Read modes return every line at once; removing modes report each removed path as they go,
    and only in the worktree, on the branch and at the commit the merge was confirmed for."""
    mode, paths = args.mode, [_relative(path) for path in args.paths]
    pinned = ("primary", "branch", "detached", "head")
    takes = {"sort": (), "expand": ("paths",), "manifest": ("paths",), "discard": ("paths", "digests", *pinned),
             "caches": pinned, "identity": pinned[:3]}[mode]
    given = {"paths": args.paths, "digests": args.digests, "primary": args.primary, "branch": args.branch,
             "detached": args.detached, "head": args.head}
    if any(value and name not in takes for name, value in given.items()):
        raise Refused(USAGE)
    if (mode in ("manifest", "discard") and not paths) or (mode == "discard" and len(paths) != len(args.digests)):
        raise Refused(USAGE)
    if mode in ("discard", "caches", "identity"):
        if not args.primary or bool(args.branch) == args.detached:
            raise Refused(USAGE)
        if mode != "identity" and not COMMIT.fullmatch(args.head or ""):
            raise Refused(USAGE)
        top, row = identity(args.worktree, args.primary, args.branch or None, args.head)
    else:
        top = _enter(args.worktree)
    try:
        if mode == "identity":
            return [json.dumps(row)]
        if mode != "manifest":
            _overlooked()  # Before any listing is trusted and before anything is removed.
        if mode in ("sort", "expand"):
            listing = (*EXPAND, "--", *(b"/".join(path) for path in paths)) if mode == "expand" else SORT
            rows = _entries(_out(*listing), only="??" if mode == "expand" else None)
            _nested(top, b"", _device(os.fstat(top)))  # Whatever the rows: no listing passes over a hidden repository.
            return [json.dumps(row) for row in rows]
        if mode == "manifest":
            lines = []
            for path in paths:
                _, rows, summary = _inspect(top, path)
                lines += [*rows, json.dumps(summary)]
            return lines
        if mode == "discard":
            for path, digest in zip(paths, args.digests):
                shown = os.fsdecode(b"/".join(path))
                _take(top, path, json.dumps(shown) if _unsafe(os.fsencode(shown)) else shown, _approved(digest), done)
            return []
        for status, name, _ in list(_fields(_out(*SORT))):
            if _rebuildable(status, name):
                shown = os.fsdecode(name)
                try:
                    parts = _relative(shown)
                except Refused as refusal:
                    raise Refused(f"{shown}: {refusal}; {UNTOUCHED}") from refusal
                _take(top, parts, shown, _cache(name), done)
        return []
    finally:
        try:
            os.close(top)
        except OSError:
            pass  # A failed close of a folder that was only read must not hide what was removed.


def _mute():
    """Point a standard output that failed at nothing, so the refusal's exit code survives the last flush."""
    try:
        nothing = os.open(os.devnull, os.O_WRONLY)
        try:
            os.dup2(nothing, sys.stdout.fileno())
        finally:
            os.close(nothing)
    except (OSError, ValueError, AttributeError):
        pass


def main(argv=None):
    parser = _Parser(description=__doc__)
    parser.add_argument("mode", choices=("sort", "expand", "manifest", "discard", "caches", "identity"))
    parser.add_argument("--worktree", required=True)
    parser.add_argument("--path", dest="paths", action="append", default=[])
    parser.add_argument("--digest", dest="digests", action="append", default=[])
    parser.add_argument("--primary")
    parser.add_argument("--branch")
    parser.add_argument("--detached", action="store_true")
    parser.add_argument("--head")
    try:
        try:
            lines = run(parser.parse_args(argv), lambda path: print(f"removed: {path}", flush=True))
        except (OSError, RecursionError) as error:
            raise Refused(f"a path could not be read or removed ({type(error).__name__})") from error
    except Refused as refusal:
        if UNREPORTED in str(refusal):
            _mute()
        print(f"refused: {refusal}", file=sys.stderr)
        return 2
    for line in lines:
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
