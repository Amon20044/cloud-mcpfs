**Fixed:** The search index now follows every change to the tree, not only `writeFile`. Before, a renamed, copied, hard-linked, restored-from-trash, forked or snapshot-restored file was missing from the index or still matched its old text, and a trashed directory left its files' documents behind. Now:
- `rename` moves the documents of a file or a whole directory to the new path.
- `copyFile`, `link` and `restoreTrash` index the new path (a whole tree for a restored directory), and a write through one hard link updates every link's document.
- `trash`, `rm -r` and `rmdir` remove every document under the path.
- `fork` copies the source branch's documents, then re-indexes what changed on the source since the fork; `deleteBranch` removes the branch's documents.
- `restore` re-indexes exactly the paths the snapshot rewound.

**Added:** `vfs.flushSearchIndex()` resolves when every queued index update has run. Index updates run one at a time in the order the changes were made, and each reads the path as it stands when it runs, so the index converges on the tree. Writes still return only after their own update, so a search right after a write finds it. The Worker hands the queue to `waitUntil`.

**Added:** Optional `removeTree`, `removeBranch` and `copyBranch` methods on `SearchIndexAdapter`, implemented by both built-in adapters. A custom adapter without them still works: the engine falls back to path-by-path updates.
