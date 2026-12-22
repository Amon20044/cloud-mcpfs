# Verify and package Cloud-MCPFS

The public distribution is one package, `cloud-mcpfs`. The source workspaces compile independently during development. The published version comes from [the npm manifest](../release/npm/package.json).

## What runs on GitHub?

| Workflow | Trigger | Checks |
| --- | --- | --- |
| [CI](../.github/workflows/ci.yml) | Pull requests and pushes to main | Node 22 and 24 builds, type checks and tests, one packed install, randomized stress, local benchmark smoke, Python syntax and 25 offline examples |
| [CodeQL](../.github/workflows/codeql.yml) | Source changes, main and a weekly schedule | JavaScript, TypeScript, Python and workflow analysis |
| [PR hygiene](../.github/workflows/pr-hygiene.yml) | Pull requests | Title, workflow lint and optional dependency review |
| [Worker](../.github/workflows/worker.yml) | Selected changes, manual runs or a published release | Bundle check. Deployments require the configured release or manual trigger and Cloudflare credentials. |
| [Nightly stress](../.github/workflows/stress-nightly.yml) | Schedule or manual run | Randomized sequences and reproduction of known issues |
| [Release](../.github/workflows/release.yml) | Version tag or explicit manual run | Verify the public version, build and test one archive, publish a GitHub release and optionally promote the verified archive to npm |

The aggregate `ci` check requires the npm package job. Maintainers can require that check, conventional titles and workflow lint in branch protection. The dependency review job additionally requires the dependency graph and the `DEPENDENCY_REVIEW` repository variable. Grouped Dependabot updates stay subject to normal tests and review.

## Reproduce the public artifact

The [original 0.1.0 npm package](https://www.npmjs.com/package/cloud-mcpfs/v/0.1.0) corresponds to [f2ec19e](https://github.com/Amon20044/cloud-mcpfs/tree/f2ec19e79609d686ba1b04fc7210fb5d62c527f6). Current source includes the CLI diagnostics fix prepared for 0.1.1. Check `npm view cloud-mcpfs version` to see what the registry serves. To use the patch directly from the checkout, follow the verification steps and install the resulting archive in your application with `npm install --ignore-scripts /absolute/path/to/dist/cloud-mcpfs-0.1.1.tgz`.

Start with a clean checkout. Use the repository's pinned pnpm version, a patched Node release from the CI matrix and a clean `dist` directory. Use Node 26.15.1 and npm 11.21.3 for the 0.1.1 pack environment.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
node scripts/ci/check-release-version.mjs v0.1.1
node release/build.mjs
node scripts/ci/check-tarballs.mjs dist
node release/smoke.mjs dist
```

The [builder](../release/build.mjs) checks the compiler and declaration package versions, compiles the core, SDK and CLI into one ESM tree, rewrites workspace imports and packs the public manifest, declarations, source, license and README. The smoke test installs the archive offline with lifecycle scripts disabled. It checks branch isolation, reopening a file larger than the inline threshold, the tool count, the MCP version, stdio and loopback HTTP. The published package has no runtime dependencies.

Review the exact tarball with `npm publish --dry-run --ignore-scripts ./dist/cloud-mcpfs-0.1.1.tgz`. After release compare the tested archive's SHA-512 integrity against `npm view cloud-mcpfs@0.1.1 dist.integrity`. Version numbers are immutable. Corrections to the package require a new version.

## Release controls

For future releases update the public manifest, npm README, release notes and compiler pins where needed. Keep a tag consistent with the version. Never publish individual workspace packages. The automated npm job requires a repository opt-in, an authorized publishing environment and npm authentication. An ordinary push to main does not publish a package or deploy infrastructure. The Worker workflow can deploy on a published GitHub release. Check environment protections and deployment intent before creating one.
