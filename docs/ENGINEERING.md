# Engineering standards

Cloud MCPFS keeps every piece of filesystem metadata in SQLite: Node's built-in
`node:sqlite` when self-hosted, and the SQLite database inside each Durable Object
on Cloudflare. The rules below exist because a filesystem cannot "mostly" keep its
invariants. Every PR is reviewed against them.

## 1. Let the schema enforce the invariants

Application code checks are a second line of defence; the schema is the first.

- **Every column that must have a value is `NOT NULL`.** Nullable columns say what
  `NULL` means in a comment.
- **Closed sets are `CHECK` constraints**, for example
  `storage TEXT NOT NULL CHECK (storage IN ('none', 'inline', 'cas'))` and
  `deleted INTEGER NOT NULL CHECK (deleted IN (0, 1))`.
- **Cross-column rules are `CHECK` constraints too**, for example "a `cas` row has a
  `content_hash`" or "sizes are never negative".
- **References are `FOREIGN KEY`s** with an explicit `ON DELETE` rule.
  `node:sqlite` needs `PRAGMA foreign_keys = ON` per connection (the
  `NodeSqliteAdapter` sets it). Durable Object SQLite enforces foreign keys by
  default; use `PRAGMA defer_foreign_keys = ON` inside a transaction when rows must be
  written out of order.
- **Uniqueness is `UNIQUE` or the primary key**, never a "check then insert" in code.
- **Do not add an index that repeats the primary key or a unique constraint.** SQLite
  already has a B-tree for those; a duplicate doubles write cost for nothing.
  A new index states which query it serves in a comment.

## 2. Schema changes are migrations

- `MCPFS_SCHEMA_SQL` in `packages/core/src/schema.ts` is the schema at
  `SCHEMA_VERSION`. A fresh database gets it in one step. Never edit a table that has
  shipped without adding a migration for it.
- Migrations live in `packages/core/src/migrations.ts`, numbered and append-only. A
  migration is applied once, inside its own transaction together with the version
  bump, and never edited after it has shipped; fixes are new migrations. If it throws,
  the transaction rolls back and `SchemaMigrationError` says which version failed and
  that the database is still at the old one.
- The version is stored in the `workspace_meta` row `schema_version`, not in
  `PRAGMA user_version`, so the same code works on `node:sqlite`, Durable Object
  SQLite and D1. A database newer than the code is refused; upgrade the code instead.
- SQLite cannot add a `CHECK` or `FOREIGN KEY` to an existing table with `ALTER TABLE`.
  Rebuild it: rename the old table to `x__vN`, create the new table from the schema
  constant, copy the rows with an explicit column list, carry `sqlite_sequence` over,
  then drop the `__vN` tables children first. Rows that would break a new foreign key
  are left out and counted in the migration report, never silently kept.
- Never use `PRAGMA foreign_keys = OFF` in a migration: Durable Objects and D1 ignore
  it inside a transaction. Use `PRAGMA defer_foreign_keys = ON` when rows must be
  written out of order.
- Every migration ships with a test that builds a database at the previous version
  from a frozen copy of the old schema (`packages/core/test/schema/fixtures`),
  migrates it, and checks that the data survived, the new constraints hold, and a
  failing migration leaves the old database untouched.
- D1 migrations under `packages/worker/migrations` are numbered SQL files and must
  match the SQL constants in `packages/core/src/search.ts`. Apply them with
  `wrangler d1 migrations apply`.

## 3. Transactions

- **Any change that writes more than one row runs inside one `sql.transaction()`.**
  That includes "write a revision and bump the head", "record an idempotency key and
  the change it guards", and every delete that must remove rows from several tables.
- **Never `await` inside a transaction.** Both adapters run transactions
  synchronously. Do the slow work (hashing, blob uploads) first, then open the
  transaction, re-check anything the slow work assumed, and commit.
- Optimistic checks (`expectedVersion`, "row still unreferenced") are re-read inside
  the same transaction that acts on them.
- `node:sqlite` transactions use `BEGIN IMMEDIATE` so a writer takes the lock up front
  instead of failing at commit. Durable Objects use `transactionSync`; plain
  `BEGIN`/`COMMIT` statements are not allowed there.

## 4. Object storage and SQLite together

Blobs in R2 or S3 and rows in SQLite cannot share a transaction, so ordering is the
contract:

- **Upload before you reference.** A row may only point at a blob that is already
  stored. A crash between the two leaves an unreferenced blob, which gc reclaims,
  never a row that points at nothing.
- **Unreference before you delete.** gc removes the registry row in a transaction
  first and deletes the object afterwards, and it never deletes a blob that a write in
  progress has claimed.
- **A missing blob or manifest is an error (`EIO`), never zeros.**

## 5. Respect the platform limits

| Limit | Durable Object SQLite | D1 | `node:sqlite` |
| --- | --- | --- | --- |
| Bound parameters per statement | 100 | 100 | 32,766 |
| SQL statement length | 100 KB | 100 KB | 1,000,000,000 bytes default |
| String, BLOB or row size | 8 MB | 2 MB | 1,000,000,000 bytes default |
| Storage | 10 GB per object | 10 GB per database | disk |

Design for the smallest column: batch `IN (...)` lists in groups of at most 100
parameters, keep inline file data well under the row limit (the default inline
threshold is 16 KiB), and never build SQL by string concatenation with user data.

## 6. Recursion and depth

Do not hardcode depth limits in loops (a cap that silently stops a walk turns into
wrong answers or lost data). Walk trees and branch chains with `WITH RECURSIVE`
queries or explicit stacks, and when a limit is needed for safety, make it a config
value that fails loudly with an error when reached.

## 7. Tests

- Every bug fix starts with a test that fails on `main`.
- Use the fixtures in `packages/core/test/support/engine.ts`
  (`createTestEngine`, `seededBytes`, `hookedBlobStore`, `deferred`) instead of
  building engines by hand. They take options for every knob, so a test states only
  what it changes.
- Race conditions are tested deterministically: pause a blob call with
  `hookedBlobStore` and a `deferred`, run the competing operation, then release it.
- Schema constraints get a test that proves the database rejects a bad row.
