## Before

What a user or developer sees today (the bug, the gap, or the missing piece).

## After

What they see once this merges.

## How

The approach in a few sentences. Name the files that matter.

## Checklist

- [ ] One focused change; unrelated cleanups go in their own PR
- [ ] A test that fails on `main` and passes here (bug fixes), or tests for the new behaviour
- [ ] Schema changes ship as a new numbered migration, never an edit to an applied one (see `docs/ENGINEERING.md`)
- [ ] Multi-row changes run inside one transaction
- [ ] `pnpm check` passes locally
- [ ] A note in `changes/` for anything a user would notice (see `changes/README.md`)
- [ ] Living plan item(s): ISS-__ / DUP-__
