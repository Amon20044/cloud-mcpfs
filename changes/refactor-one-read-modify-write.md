**Fixed:** `applyPatch` calls on one file no longer fail each other. Two patches to different lines, or a patch and an append, started together used to fail with `EAGAIN: version conflict` because the patch read the file twice and wrote it back outside the engine's per-file queue. They now wait their turn and each applies to the content it actually replaces.

**Fixed:** `restoreVersion` takes part in idempotency keys itself. A retried restore with the same key replays the first result and writes one `restore_version` audit entry, not two. It also waits behind other edits to the same file and fails with `EAGAIN` if one of them changed the file after the version history was read.

**Changed:** `applyPatch`, `restoreVersion`, append, pwrite, truncate and the line editors all share one read-modify-write path. `previewPatch` and `applyPatch` share one patch implementation.

**Added:** `applyUnifiedDiff(original, diff, path)` in `@cloud-mcpfs/core`, the pure patch step with no I/O.
