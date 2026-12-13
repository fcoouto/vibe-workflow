# Title Sync for patch additions

Start tracking when a completed `patch` reports an added spec or plan. The
original `write` trigger misses agents that create files through patches.
In three affected sessions, OpenCode 2.5.1 reported all 14 creations as
`result.metadata.files` entries with `status: "added"` and a relative `file`.

## Approaches

Use the structured patch result, as approved. Parsing patch text costs more
and describes intent. Step snapshots also catch shell writes, but included
16 unrelated additions from merges. No polling, Git probes, model calls,
or retrospective session recovery.

## Rules

Keep `write` intact. Only accept valid relative artifact paths from added
entries. Ignore failed patches, missing or malformed data, edits, deletions
and unrelated files before doing session work. Route through the same queue,
ownership checks, settings, storage and title timing as writes.

One title follows one task. For a batch, take the last added spec and its
matching plan (same checkout and slug), spec first regardless of file order.
Without a spec, route the last added plan as an ordinary plan write. This
keeps handoffs working and bounds work to two artifact paths per patch.
