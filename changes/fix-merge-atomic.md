**Fixed:** `merge` is one transaction. It either applies every change or none. Before, a path the caller could not write, or one another agent had locked, stopped the merge halfway with the earlier paths already changed on the target.

**Fixed:** `merge` carries extended attributes and permission bits. A file whose only change was an xattr or a `chmod` used to be skipped, and new files arrived without their xattrs. Removed xattrs are removed on the target too.

**Fixed:** Merging the same branches again no longer reports every earlier change as a conflict. Merges are recorded in a new `merges` table (schema version 4, migration `0004_merge_history`), and the next merge between the two branches, in either direction, starts from the last one instead of the fork point. `restore` and `deleteBranch` drop the records that no longer hold.

**Fixed:** A write that lands on the target while a merge runs is never overwritten. The merge reads the target and writes it inside the same transaction, so a concurrent write shows up as a conflict instead of being replaced.

**Fixed:** Deleting a directory on the source while the target added files in it is a conflict. `theirs` removes the directory with the target's new files, `ours` keeps it.

**Fixed:** `consolidateSession` keeps `memory.supersedes` and `memory.superseded_by` links, so recall on the shared branch leaves superseded memories out.

**Changed:** Merging a branch into itself fails with `EINVAL`. Merged files share stored chunks with the source instead of being copied, and the search index updates once the merge commits.
