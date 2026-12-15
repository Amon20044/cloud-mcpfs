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

- The schema is versioned with `PRAGMA user_version` and an ordered list of
  migrations. A migration is applied once, inside one transaction, and never edited
  after it has shipped; fixes are new migrations.
- SQLite cannot add a `CHECK` or `FOREIGN KEY` to an existing table with `ALTER TABLE`.
  Use the documented 12-step rebuild: create `new_x`, copy rows, drop `x`, rename,
  recreate indexes, then run `PRAGMA foreign_key_check` before committing.
- Every migration ships with a test that opens a database at the previous version,
  migrates it, and checks the data survived and the new constraints hold.
- D1 migrations under `packages/worker/migrations` are generated from the same SQL
  constants in `packages/core`, never maintained by hand.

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
