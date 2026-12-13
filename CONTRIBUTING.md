# Contributing to Cloud MCPFS

Contributions are welcome — bug fixes, POSIX compliance edge cases, new storage/index adapters (S3, GCS, Postgres, Qdrant), framework adapters, FUSE improvements, and real-world benchmarks.

## Local Development

```bash
pnpm install
pnpm build
pnpm check        # Typecheck + full Vitest suite (POSIX, FastCDC, CoW, MCP, Memory, Adapters)
pnpm bench:local  # Run local Linux VFS kernel + FastCDC + 100-agent CoW benchmarks
```

## Guidelines

1. **Zero hardcoding:** Never hardcode paths, branch names, chunk sizes, thresholds, or provider endpoints. Thread configuration through `McpfsConfig` or Worker env vars.
2. **Real POSIX semantics:** Return authentic `PosixError` codes (`ENOENT`, `EEXIST`, `ENOTDIR`, `EISDIR`, `ENOTEMPTY`, `EACCES`, `ELOOP`, `EAGAIN`, `EINVAL`).
3. **Measure before claiming:** Any performance PR should include before/after numbers from `pnpm bench:local` (or `pnpm bench:cloud` for edge changes).
4. **Security:** Never commit credentials, account IDs, or `.env.local` files. Report security issues privately via GitHub Security Advisories.
