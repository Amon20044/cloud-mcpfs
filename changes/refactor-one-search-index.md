**Fixed:** A search scoped to a directory finds files in that directory only. The index matched the scope as a string prefix, so `/notes` also returned `/notes-old/...` and `/notesX.md`, and `_` or `%` in the scope matched any character. Those hits used up the result limit before in-scope files.

**Fixed:** On D1, copying a branch's index rows runs as one batch. If the copy failed, the target branch was left with no index rows.

**Changed:** The D1 and local SQLite search adapters share one implementation of every statement. A test checks that the Worker's migration files build the same schema as `MCPFS_D1_INDEX_SQL`.

**Added:** `D1PreparedStatementLike`, and an optional `batch` on `D1DatabaseLike`.
