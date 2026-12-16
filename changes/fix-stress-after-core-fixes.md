**Fixed:** The randomized stress job on `main` failed after the core fixes landed. Its model now follows the new rules: `restore` keeps every snapshot and is not blocked by a newer fork, a fork past `maxForkDepth` fails with `EMLINK`, the search index is flushed before a search, and search only has to find text in files the index keeps (not binary, not over `maxIndexBytes`).
**Changed:** All nine known issues the stress suite steps around are marked fixed, so every PR now checks them. The per-PR job passes the new `--skip-slow` flag, which leaves out 256-deep fork chains and 60+ deep trees (they made a seed take minutes); the nightly soak still runs them. Whole-workspace checks read a fork chain through its first, deepest and every 32nd branch instead of all of them.

Also folds in the stress model fixes from #58: after a restore, every fork of the restored
branch is checked file by file too; files that search treats as binary (a NUL byte in the
first 4 KiB, which truncate can add) are left out of the expected search tokens; tokens are
re-synced after a truncate; and the unused `baseSeq` map is gone.
