# Randomized stress tests

Every run generates random sequences of filesystem, branch and MCP operations, applies
them to a real `LinuxVfsEngine` and to a small in-memory reference model, and compares the
two after each step. When they disagree the run shrinks the sequence to the fewest
operations that still fail and saves it as a trace you can replay.

```bash
pnpm stress                                  # 20 seeds, known issues stepped around
pnpm stress --seeds 5 --start-seed 1234      # pick the seeds
pnpm stress:hunt                             # one focused run per open known issue
pnpm stress --replay stress/out/traces/seed-1234.json
```

Nothing to build first: the suite imports the packages' TypeScript sources and runs on
Node 22+ with `--experimental-strip-types`.

## What a run exercises

- **Files:** mkdir, write, overwrite, append, pwrite (including past the end), truncate,
  rm -r, rename of files and whole trees, copy. Contents mix text with searchable tokens
  and binary data shared between files so chunks deduplicate.
- **Branches:** fork, chains of forks, delete branch, snapshot, restore, garbage collection.
- **Engine shapes:** each seed picks an inline threshold, chunk sizes, chunk cache size and
  whether full-text search is on, so small and large files hit every storage path.
- **Negative cases:** operations that must fail with a specific errno (`EEXIST`, `ENOENT`,
  `EISDIR`, `ENOTDIR`, `ENOTEMPTY`, `EINVAL`).
- **MCP:** random `tools/call` requests built from each tool's input schema, other methods
  and malformed envelopes, checked for a well-formed JSON-RPC answer every time.
- **Checks:** file bytes, `stat` size and type, `readdir` listings, search hits, and after
  every gc a second read of every file through a fresh engine with no chunk cache, so a
  cached chunk cannot hide one that gc deleted.

## Known issues

`known-issues.json` lists open bugs by their ID in the living plan. In the default mode the
generator steps around each open issue, so a PR only fails on something new. In hunt mode
each open issue gets its own runs with only that issue's operations switched on; the report
says which issues still reproduce, and a finding that still fails with every open issue
switched off is reported as a new bug.

When a PR fixes one of them, set its `status` to `"fixed"` in the same PR. From then on every
run exercises that area, and a repeat fails CI.

## In CI

- `ci.yml`, job `stress (random seeds)`: 10 fresh seeds per run (about a minute), part of the
  required `ci` check. On failure the `stress-pr-<run id>` artifact holds the shrunk trace.
  Replay it on `main` to see whether your change caused it.
- `stress-nightly.yml`: a 60-seed soak with longer sequences, and the per-issue hunt. Both
  upload their report and traces.

## Reading a failure

`stress/out/summary.md` lists each failing seed, the operation that failed and the size of
the shrunk trace. The trace is plain JSON: one operation per entry, with the engine settings
it ran under, so it can be pasted into a Vitest test as a regression case.
