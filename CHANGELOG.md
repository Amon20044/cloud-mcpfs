# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Every PR that changes behaviour a user or developer would notice adds one line
under **Unreleased**, in the section that fits (Added, Changed, Fixed, Removed,
Security). Releases move those lines under a version heading.

## Unreleased

### Added

- Developer flow: CI on Node 22 and 24 with a strict lockfile, a PR template,
  `docs/ENGINEERING.md` (SQLite and Durable Object rules), shared test
  fixtures in `packages/core/test/support`, and this changelog.
