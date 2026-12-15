# CI/CD

Every workflow lives in `.github/workflows/`. They are split by purpose so each one can be
made a required check (or not) on its own.

| Workflow | Runs on | What it proves |
| --- | --- | --- |
| `ci.yml` | every PR, pushes to `main` | Build, typecheck and the Vitest suite on Node 22 and 24; FUSE script compiles; local benchmark smoke. The `ci` job is the single required check. |
| `pr-hygiene.yml` | every PR | Title follows Conventional Commits; no new dependency with a known high-severity advisory or a GPL/AGPL licence; every workflow passes `actionlint`. |
| `codeql.yml` | PRs, `main`, Mondays | CodeQL security-and-quality queries for TypeScript, the Python FUSE mount and the workflows themselves. |
| `worker.yml` | PRs that touch the Worker or engine; manual; releases | Bundles the Worker with `wrangler deploy --dry-run` (no account needed) and keeps it under a size budget. Deploys only by hand or on a published release. |
| `release.yml` | tags `v*.*.*` | Re-verifies the tagged commit, checks the tag matches the package versions, packs and inspects the tarballs, writes the GitHub Release from `CHANGELOG.md`, optionally publishes to npm. |
| `stress.yml` | PRs, nightly, manual | Randomised model-based stress test (see `stress/README.md`). |
| `examples.yml` | PRs, `main` | Runs every example with a fake model, so examples never rot. |

Dependabot (`.github/dependabot.yml`) opens grouped weekly PRs for npm dev tooling and for
the actions themselves.

## Maintainer setup (one time)

Nothing below is needed for PR checks; they run without secrets.

1. **Branch protection on `main`:** require the checks `ci`, `conventional title` and
   `actionlint`.
2. **Dependency review (off until enabled):** turn on the Dependency graph
   (Settings > Code security), set the repository variable `DEPENDENCY_REVIEW=true`, then
   add `dependency review` to the required checks. Without the graph GitHub refuses the check.
3. **Worker deploys:** create the GitHub Environments `staging` and `production`
   (Settings > Environments), add required reviewers to `production`, and add the secrets
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to each. Optional variable
   `WRANGLER_ENV` picks an `env.<name>` block in `packages/worker/wrangler.jsonc`.
   Once the auth fix in the P0 stack is merged, the deployed Worker answers 503 until the
   Worker secret `MCPFS_API_KEYS` is set (`wrangler secret put MCPFS_API_KEYS`, keys of at
   least 16 characters), so set it once per environment before the first deploy.
4. **npm publishing (off by default):** the packages are `@cloud-mcpfs/core`, `@cloud-mcpfs/sdk`
   and `@cloud-mcpfs/cli` (the `@mcpfs` scope on npm belongs to an unrelated project).
   - On npmjs.com, create the free organization `cloud-mcpfs`, so you own the scope.
   - Create a granular access token with read and write access to that organization's packages.
   - In GitHub, add it as the secret `NPM_TOKEN` (repository secret, or a secret of the
     Environment `npm`), and set the repository variable `NPM_PUBLISH=true`.
   Packages are published publicly with npm provenance. `pnpm publish` turns each
   `workspace:*` dependency into the released version.

## Cutting a release

```bash
pnpm changelog 1.1.0                 # folds changes/*.md into CHANGELOG.md
# bump "version" in packages/core, packages/sdk and packages/cli to 1.1.0
git commit -am "chore(release): 1.1.0"
git tag v1.1.0 && git push origin main --tags
```

A tag with a suffix such as `v1.1.0-rc.1` becomes a GitHub pre-release and, if npm
publishing is on, goes out under the `next` dist-tag.

## Running the same checks locally

```bash
pnpm install --frozen-lockfile
pnpm check                                   # build + typecheck + tests
node scripts/ci/check-release-version.mjs v1.0.0
pnpm --filter @cloud-mcpfs/worker exec wrangler deploy --dry-run --outdir /tmp/worker
node scripts/ci/worker-bundle-size.mjs /tmp/worker/index.js
```
