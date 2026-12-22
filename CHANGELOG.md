# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Changes that are merged but not yet released live as one small file per PR in
[`changes/`](https://github.com/Amon20044/cloud-mcpfs/blob/main/changes/README.md); `pnpm changelog <version>` folds them in here.

## Unreleased

See `changes/` for notes not yet released.

## 0.1.1 - 2026-12-22

- Prevent CLI and server diagnostics from printing invalid configuration, remote error details or stack traces. Authentication failures still return useful status codes.
- Normalize trailing slashes in endpoint and memory paths with a single backwards scan.
- Include the agent index, MCP setup, FAQ, database and object-store guides in the public package. Add permission and diagnostic regression checks.

## 0.1.0 - 2026-12-22

First combined npm release. Install `cloud-mcpfs@0.1.0` for the Node drive, remote SDK, filesystem core and `mcpfs` CLI. Includes declarations, source, 67 MCP tools and no third-party runtime dependencies. [Start here](docs/QUICKSTART.md).
