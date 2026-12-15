# Unreleased change notes

Each PR that changes something a user or developer would notice adds one small file
here instead of editing `CHANGELOG.md`, so parallel PRs never conflict.

- Name: the branch name with `/` replaced by `-`, for example `fix-gc-deep-trees.md`.
- Content: one or more lines that start with a section in bold, then the note:

```md
**Fixed:** `gc` no longer deletes chunks of files nested more than 64 folders deep.
```

Sections: **Added**, **Changed**, **Fixed**, **Removed**, **Security**.

At release time `pnpm changelog <version>` folds every note into `CHANGELOG.md`
under a new version heading and deletes the files.
