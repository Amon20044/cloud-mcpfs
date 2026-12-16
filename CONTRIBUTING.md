# Contributing to Cloud MCPFS

Bug fixes, POSIX edge cases, storage and index adapters (S3, GCS, Postgres, Qdrant),
framework adapters, FUSE improvements and real-world benchmarks are all welcome.

## Set up

Requirements: Node 22 or newer (see `.node-version`), pnpm 11 (`corepack enable`),
and Python 3 for the FUSE client.

```bash
pnpm install
pnpm test          # Vitest, runs straight from TypeScript sources (no build needed)
pnpm check         # build + typecheck (packages and tests) + tests: what CI runs
pnpm bench:local   # engine, FastCDC and CoW benchmarks
```

Handy while working:

```bash
pnpm test:watch                 # re-run tests on save
pnpm test:core                  # only packages/core
pnpm vitest run -t "gc"         # tests whose name matches
pnpm --filter @cloud-mcpfs/worker dev # local Worker with wrangler
```

## Repository layout

| Path | What lives there |
| --- | --- |
| `packages/core` | The engine: VFS, schema, CDC, search, memory, MCP tool registry. All shared logic lives here. |
| `packages/worker` | Cloudflare Worker and Durable Object host. Thin: wiring and auth only. |
| `packages/cli` | `mcpfs` command (stdio and HTTP MCP server). Thin. |
| `packages/sdk` | TypeScript client and Node `fs.promises` adapter. |
| `packages/fuse` | Python FUSE3 mount. |
| `benchmarks` | Benchmark harnesses and stored results. |
| `docs` | Architecture, engineering standards (`docs/ENGINEERING.md`), design notes. |

Rule of thumb: if two packages need the same logic, it goes in `packages/core` and
both call it. Copies drift.

## Customizing Cloud MCPFS

Everything that varies between deployments is an option, not a fork of the code:

- **Configuration:** `McpfsConfig` (`packages/core/src/config.ts`) covers branch
  names, tenant, key prefixes, inline threshold, chunk sizes, cache budget, lock and
  gc timings, search concurrency and the memory layout. Pass a partial config;
  everything else falls back to the documented defaults.
- **Storage:** implement `SqlAdapter` or `BlobStore` (`packages/core/src/storage.ts`)
  to run the engine on another SQLite host or object store.
- **Search:** implement `SearchIndexAdapter` (`packages/core/src/search.ts`).
- **Compute, ingestion and jobs:** typed provider contracts in
  `packages/core/src/extensions.ts`.

New knobs go into `McpfsConfig` with a default, a doc comment and a test.

## Making a change

1. Branch from `main`: `fix/<short-name>`, `feat/<short-name>`, `perf/...`,
   `docs/...` or `chore/...`.
2. Write the failing test first for bug fixes.
3. Follow `docs/ENGINEERING.md`, especially for schema, transactions and blobs.
4. Keep each PR to one change. Mechanical refactors go in their own PR.
5. Add a note file in `changes/` if a user would notice (see `changes/README.md`).
   One file per PR means parallel PRs never conflict on the changelog.
6. Use [Conventional Commits](https://www.conventionalcommits.org/) for commit and PR
   titles (`fix(gc): ...`, `feat(memory): ...`).
7. Fill in the PR template (Before, After, How).

Performance PRs include before and after numbers from `pnpm bench:local` (or
`pnpm bench:cloud` for Worker changes).

## Guidelines

1. **No hardcoded values:** paths, branch names, chunk sizes, thresholds and endpoints
   come from `McpfsConfig` or Worker env vars.
2. **Real POSIX semantics:** return real `PosixError` codes (`ENOENT`, `EEXIST`,
   `ENOTDIR`, `EISDIR`, `ENOTEMPTY`, `EACCES`, `ELOOP`, `EAGAIN`, `EINVAL`, `EIO`).
3. **Measure before claiming:** numbers in docs come from a benchmark in this repo.
4. **Security:** never commit credentials, account IDs or `.env.local` files. Report
   security issues privately through GitHub Security Advisories.

## Releases

Versions follow semver. `CHANGELOG.md` is the record of what changed. To release,
run `pnpm changelog <version>`, which folds the notes in `changes/` into
`CHANGELOG.md` and removes them.
