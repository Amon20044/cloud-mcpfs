# Plug Cloud-MCPFS into a Node.js app, Cloudflare Worker or MCP host

Choose the boundary where your application already authenticates a user. The filesystem needs SQLite-compatible transactions for its metadata. It can store larger file chunks in a private directory, Cloudflare R2, Amazon S3 or a custom blob store. Your app can continue using PostgreSQL, MongoDB or D1 for its own records.

| Existing app | Import | What you supply |
| --- | --- | --- |
| Node service, VPS or personal assistant | `cloud-mcpfs` or `cloud-mcpfs/node` | SQLite path, private blob directory or bucket settings |
| Existing application with a separate MCP server | `cloud-mcpfs/sdk` | Service origin and a scoped server credential |
| Worker with a SQLite Durable Object | `cloud-mcpfs/core` | Durable Object storage, private R2 binding and optional D1 search index |
| AI tool runtime | `drive.openAI`, `drive.anthropic`, `drive.vercelAI` or `drive.langChain` | Tool allowlist, actor and branch policy |
| App storing media or citations | `brinevault/plugin` plus `cloud-mcpfs` | Host database client, BrineVault client and authorization callback |

## Node with local disk or an R2 bucket

Start with [a disk-only drive](QUICKSTART.md). For Cloudflare R2 via its S3 API, pass credentials from your secret manager on the server. Give the identity access only to a private bucket for this workspace. This factory rejects missing configuration before opening a drive.

```js
import { createSelfHostedMcpfs } from 'cloud-mcpfs'

export function openWorkspace(config) {
  const { accountId, bucket, accessKeyId, secretAccessKey } = config
  if (![accountId, bucket, accessKeyId, secretAccessKey].every(Boolean)) {
    throw new Error('Incomplete R2 configuration')
  }
  if (!/^[a-f0-9]{32}$/.test(accountId)) throw new Error('Invalid R2 account')
  return createSelfHostedMcpfs({
    env: {}, sqlitePath: './state/drive.db',
    s3: {
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      region: 'auto', bucket, accessKeyId, secretAccessKey
    }
  })
}
```

Check `drive.blobBackend === 'r2-s3'` before writes. This confirms selection only. Verify a file larger than the inline threshold by closing and reopening the drive and comparing the bytes. The default inline threshold is 16 KiB. A short note may never exercise the bucket. Keep the metadata directory persistent, back it up along with the bucket and call `drive.close()` at shutdown. A new bucket setting does not move data from an old one.

For Amazon S3 supply the regional HTTPS endpoint without a bucket suffix, the bucket and the actual AWS region. The 0.1 HTTP store takes an access key and secret and builds path-style requests. It has no session-token field or automatic instance-role refresh. For EC2 roles, pass an application-managed `blobs` implementation backed by your approved AWS SDK client. Its methods must implement [BlobStore](../packages/core/src/storage.ts), including conditional creation and missing-key behavior. Avoid permanent access keys on an instance. Keep ordinary callers away from blob keys and cleanup operations.

## Worker with a Durable Object and an existing R2 binding

Within one SQLite-backed Durable Object, use the engine directly. The host must authenticate and route a tenant and workspace to their own object **before** opening the engine. Keep one engine for that identity for the object's lifetime.

```js
import {
  DurableObjectSqlAdapter, LinuxVfsEngine, R2BlobStore
} from 'cloud-mcpfs/core'

export function openDrive(ctx, env, tenantId, workspaceId) {
  return new LinuxVfsEngine({
    tenantId, workspaceId,
    sql: new DurableObjectSqlAdapter(ctx.storage),
    blobs: new R2BlobStore(env.MCPFS_R2)
  })
}
```

The [Worker source](../packages/worker/src/workspace-do.ts) also shows the optional `D1SearchIndexAdapter` and index flushing. The [deployment template](../packages/worker/wrangler.jsonc) and [D1 migration](../packages/worker/migrations/0001_mcpfs_d1_index.sql) live in the repository. D1 serves full-text search in this design. Keep R2 private and avoid public caching of authenticated content. Use the Worker binding from trusted code. The Node entry point imports `node:sqlite`, so use the explicit core or SDK subpath on Workers.

## PostgreSQL and MongoDB with BrineVault

An agent's notes and drafts live on its drive. A user's original file can stay in BrineVault with separate permission to search and cite it. Your existing application database links a record to that original. Neither PostgreSQL nor MongoDB implements the internal Cloud-MCPFS catalog in this version.

```sh
npm install --save-exact cloud-mcpfs@0.1 brinevault@0.1.0
node node_modules/brinevault/examples/coral/agent.mjs
```

The executable uses real local SQLite and synthetic text. For PostgreSQL migrate once with `await pool.query(referenceSchema)` and select `postgresReferences(pool)`. For MongoDB create a unique compound index before accepting writes.

```js
import { mongoReferences, postgresReferences, referenceSchema } from 'brinevault/plugin'

export async function configurePostgres(pool) {
  await pool.query(referenceSchema)
  return postgresReferences(pool)
}

export async function configureMongo(db) {
  const refs = db.collection('brinevault_refs')
  await refs.createIndex({ workspace: 1, principal: 1, slot: 1 }, { unique: true })
  return mongoReferences(refs)
}
```

Run one of those configuration functions during setup. For requests, reuse the adapter and pass the caller's scoped BrineVault SDK client. `canAccess` must check the authenticated member, card and requested operation. Do not let an agent set those identities.

```js
import { storagePlugin } from 'brinevault/plugin'

export function filesFor(session, client, references, canAccess) {
  return storagePlugin({
    client, references,
    workspace: session.orgId,
    principal: session.memberId,
    authorize: request => canAccess(session, request)
  })
}
```

For an already approved, indexed plain-text asset, call `await files.remember(cardId, drive.vfs, { runId, expectedVersion: 0 })`. The saved file contains only an ID, source version and policy revision. At use time pass the saved pointer to `await files.context(cardId, savedPointer)`. If the source, policy or mapping changed, stop and request fresh authorization. An agent cannot withdraw text another system has already copied.

[BrineVault adapter contract, D1 setup and retry rules](https://github.com/Amon20044/BrineVault/blob/main/docs/plugin.md) · [End-to-end example](https://github.com/Amon20044/BrineVault/blob/main/examples/coral/agent.mjs) · [Agent safety](https://github.com/Amon20044/BrineVault/blob/main/docs/agents.md)

## Deployment checklist

- Keep scoped keys in the host. Use a separate private workspace for each tenant. Deny unknown operations and unexpected branches.
- Persist both the database and its exact blob store. Check missing-object failures, retention and restore using synthetic data in a fresh namespace.
- Require the current version for edits. Reuse the same idempotency key only for the same operation. Keep destructive tools out of ordinary agent sessions.
- The npm examples exercise local storage. Rehearse live cloud credentials, bucket semantics, real database drivers and recovery in your environment before switching traffic.
