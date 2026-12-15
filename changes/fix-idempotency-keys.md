**Fixed:** Reusing an idempotency key for a different request now fails with `EEXIST` instead of replaying the first call's result. Before, `writeFile("/a.txt", "second", { idempotencyKey: "k" })` after `writeFile("/a.txt", "first", { idempotencyKey: "k" })` returned the first stat and silently dropped "second". Each key now stores a hash of what the call writes and the version it expects; side options such as `createParents` and `mode` are not part of it, and a string and its UTF-8 bytes count as the same content.

**Fixed:** A key is applied once even when calls race. Before, two calls with one key could both pass the check and both apply (two appends). Now calls with the same key on one engine run one at a time, and the key is recorded in the same transaction as the write it guards: an engine that loses the race rolls its write back and returns the winner's result.

**Fixed:** Restoring a snapshot forgets exactly the keys used after it. Keys now carry their commit's seq; before, restore compared timestamps, so a key used in the same millisecond as the snapshot survived and the retried write was skipped.

**Fixed:** Deleting a branch forgets the keys used on it, so a new branch with the same name doesn't replay a result for a file it never had.

**Changed:** Schema version 3 adds `request_hash` and `seq` to `idempotency_keys`. Existing databases upgrade in place; their old keys have no hash and keep replaying as before.

**Internal:** All keyed mutations (`writeFile`, `pwrite`, `appendFile`, `truncate`, `prepend`, `editFile`, `editLines`, `insertLines`, `moveLines`, `applyPatch`) go through one `once()` helper instead of eleven check-then-save pairs.
