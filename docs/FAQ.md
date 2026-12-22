# Cloud-MCPFS FAQ

[Quickstart](QUICKSTART.md) · [Node and Cloudflare adapters](INTEGRATIONS.md) · [MCP configuration](../llms-install.md) · [Benchmarks](../BENCHMARKS.md)

## What is Cloud-MCPFS?

Cloud-MCPFS gives an AI agent a persistent, writable filesystem with files, folders, branches, snapshots, search and memory. You run it in a Node process, through an MCP client or on your own infrastructure. The CLI is called `mcpfs`. The npm package is `cloud-mcpfs`.

## Who should use it?

A personal assistant can reopen its notes after a restart. A coding agent can try a change on a branch while the main copy stays intact. A team can give workers separate branches for drafts. For a single immutable upload, an ordinary private object bucket may be enough. For verified original media, playback ranges and revocable citations, see [BrineVault](https://github.com/Amon20044/BrineVault).

## Which package do I install?

Run `npm install --save-exact cloud-mcpfs@0.1`. The SDK, core and CLI ship together. The repository's scoped workspace names are internal. Use the [npm import table](../README.md#which-interface-should-i-use). The Cloudflare Worker and Python FUSE bridge are separate source projects.

## Does a personal agent need an API key?

The local drive, search, memory, branch operations and examples in the [quickstart](QUICKSTART.md) work without a model provider. An external inference service has its own credential and data handling requirements. The host decides what data may leave the machine.

## What persists between sessions?

The SQLite database contains filesystem metadata, small content and optional local search data. Larger chunks live in the selected blob store. Preserve both, keep the same tenant and workspace settings and use stable paths. The in-memory drive is disposable. A branch or snapshot in the same store cannot protect against total disk loss.

## How do I give an agent read-only access?

Expose a short tool allowlist such as `['fs_cat']`, set `readOnly: true`, lock the branch and pass an actor with a read scope and allowed path prefixes. For remote use enforce scope at the server. Keep privileged engine objects and admin keys outside the model. An empty tool allowlist does not mean deny all. Disable the adapter entirely when no tools are allowed.

## What prevents two agents from overwriting each other?

Use a separate working branch per task. Pass the file's known `expectedVersion` for a conditional write and an `idempotencyKey` for a retried operation. Read the latest version and review conflicts before resubmitting a changed edit. Use version 0 to create only if the file is absent. Reusing one operation key for different edits can produce misleading results.

## Does it use a vector database?

The standard setup uses filesystem search and SQLite FTS5. A Worker can use D1 for a search index. Memory tiers organize files by purpose. A semantic memory entry stores a fact and does not imply that a hosted embedding model ran.

## Can I use PostgreSQL or MongoDB?

Keep those databases for your application. The engine relies on SQLite-compatible operations. A [BrineVault integration](INTEGRATIONS.md#postgresql-and-mongodb-with-brinevault) can link an application row or document to an original file and let Cloud-MCPFS keep a pointer in the agent's working directory.

## Can I use Amazon S3 or Cloudflare R2?

Yes, for larger content. On Node use complete bucket configuration and verify `drive.blobBackend`. On Workers inject a private R2 binding into `R2BlobStore`. Keep SQLite metadata persistent and back up both layers together. The [integration guide](INTEGRATIONS.md) covers instance roles, custom clients and the difference between a live chunk store and a BrineVault snapshot.

## How do I avoid filling agent memory with videos?

Store the original in BrineVault and give the agent a revision-bound reference. Allow a bounded excerpt from an approved transcript where appropriate. For playback use [verified media ranges](https://github.com/Amon20044/BrineVault/blob/main/docs/media.md). Keep access checks on the host and remove obsolete copies. A pointer is never a credential.

## Does copying a workspace duplicate all its bytes?

A fork initially shares existing content. Further writes add new data. Storage depends on the original size, edits, indexing, version retention, garbage collection and backups. See [measured scenarios](../BENCHMARKS.md) before estimating cost. Storage savings alone cannot predict RAM use or a cloud bill.

## Why did the server return an authorization error?

Check that the API key is valid, that the caller has the necessary scope and that the operation targets an allowed workspace, branch and path. The Worker needs keys before use. A client expecting a service origin will append `/mcp` itself. Do not disable authentication to troubleshoot a public endpoint.

## Why did a note disappear after restarting?

Check the working directory and the absolute database and blob paths. Confirm the drive is persistent, the expected tenant, branch and workspace are selected, and an unexpected environment variable did not change storage. Reopen a backup copy before attempting cleanup.

## Can I delete a memory permanently?

The default forget operation moves the file to trash. Permanent removal, old versions, other branches, snapshots, backups and any copies already sent to a model need separate retention decisions. Verify the result across those locations before promising erasure.

## Is it ready for production?

The 0.1 series is for early adopters. Exercise restart, permission boundaries, competing edits, restore and data loss handling with your own workload before rollout. Review [the capability matrix](CAPABILITY-MATRIX.md) and [known-issue register](../stress/known-issues.json). Use an encrypted volume, private buckets and TLS. Keep an independently recoverable backup.
