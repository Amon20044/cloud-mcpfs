**Fixed:** `restore` now rewinds extended attributes too. Before, xattrs changed after the snapshot came back as soon as the branch was written again.
**Fixed:** `restore` keeps the trash in step with the restored tree: items trashed after the snapshot leave the trash, and items restored from the trash after the snapshot go back in.
**Fixed:** `restore` lets an idempotent write that was rewound run again, instead of replaying a cached result for a change that no longer exists.
**Changed:** `restore` no longer deletes history. It appends one revision that rewinds what changed since the snapshot, so newer snapshots are kept (restoring one undoes the restore), file history stays listable, and a fork taken after the snapshot no longer blocks the restore.
