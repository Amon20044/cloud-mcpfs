**Fixed:** `appendFile`, `pwrite`, `truncate`, `prepend` and `replaceInFiles` no longer lose updates that race with them. Before, each read the file, built the new bytes and wrote them back with no version check, so two appends at once kept only one line. Now each one writes against the version it read; when another writer got there first, it reads again and re-applies its change (up to 8 tries with a short random backoff), so every append lands.

**Fixed:** `editFile`, `editLines`, `insertLines` and `moveLines` within one file now fail with `EAGAIN` when the file changed between their read and their write, instead of overwriting the other change. They don't retry on their own, because the edit was computed from text the caller saw.

**Fixed:** `editFile` inserts `newString` literally. Before, `$&`, `$1` and `$$` in it were expanded as replacement patterns.

**Changed:** A call that passes its own `expectedVersion` gets exactly one attempt and fails with `EAGAIN` on a conflict, as before.

**Changed:** Calls to one path on one engine now run one at a time, so they don't spend retries on each other.

**Changed:** `appendFile`, `pwrite` and `truncate` record idempotency keys under their own names (`appendFile`, `pwrite`, `truncate`) instead of passing the key down to `writeFile`. A retried call with the same key returns the first result and does not apply twice.

**Internal:** Nine of the eleven copies of the read-modify-write sequence now share one helper, `updateFile`. `applyPatch` and `restoreVersion` keep their own code for now.
