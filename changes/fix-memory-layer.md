**Fixed:** `remember` no longer overwrites a different memory. A second episodic note with the same slug on the same day is stored beside the first as `slug-2.md`, `slug-3.md`, and so on. In the semantic, procedural and working tiers, remembering the same `key` again still updates that note, but a different key that slugifies the same way (`"Rate limits"` and `"rate-limits"`) gets its own file. Notes are created with `expectedVersion: 0`, so agents remembering at the same time cannot overwrite each other either.

**Fixed:** `recall` searches the memory tree only. Before, it walked the whole workspace (2,021 SQL statements for one recall in a workspace with 2,000 other files) and then filtered by glob.

**Fixed:** `recall` leaves out memories that a newer one superseded. Pass `includeSuperseded: true` (also on the `memory_recall` MCP tool and the SDK) to get them back. It asks search for twice the limit so dropping superseded notes still fills the limit.

**Fixed:** `supersede` is one atomic change. The new note, its `memory.supersedes` link and the old note's `memory.superseded_by` link commit in one transaction, or nothing is written (for example when the old memory does not exist or the caller may not change it). The replacement always gets its own file; before, superseding with the same key overwrote the old note and pointed it at itself.

**Fixed:** Search and `memory_recall` work for an agent jailed to `allowedPrefixes`. With the default prefix `/`, the tree walk now covers only the parts of the jail, and a jailed prefix that doesn't exist yet holds nothing instead of failing. A prefix outside the jail still fails with `EACCES`.

**Added:** `writeFile` takes `xattrs: [{ path?, name, value }]`, set in the same transaction as the bytes. An entry without `path` tags the file being written. Attributes are part of the idempotency request, and `restore` undoes them with the write.

**Tests:** The AgentMemory lifecycle test failed now and then on CI: notes carry an `updated_at` time, search matches the term `93` anywhere in a file, and a run whose clock read `...:44.931Z` found "93% upload bandwidth" on trunk. The test now pins the clock. Search still matches number terms inside timestamps; that is tracked separately.
