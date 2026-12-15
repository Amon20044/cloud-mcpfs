**Security:** The Worker no longer takes scopes, path limits, branch limits or tenant from request headers. They come from the API key; `x-mcpfs-scopes`, `x-mcpfs-prefixes` and `x-mcpfs-branches` are ignored, and a key can only use its own tenant unless its `tenant` is `"*"`.
**Security:** The Worker answers `503` when no key is configured, unless `MCPFS_INSECURE_NO_AUTH=1` (for `wrangler dev`). `?key=` is accepted only on WebSocket `/watch` upgrades.
**Security:** The Worker strips every caller-sent `x-mcpfs-*` header before forwarding to the Durable Object and passes the checked identity in one `x-mcpfs-actor` header; the Durable Object gives no access without it.
**Changed:** Blob responses are `cache-control: private` so shared caches never serve them to other callers. Tenant ids must be 1-64 letters, digits, `.`, `_` or `-`.
**Added:** `MCPFS_API_KEYS` on the Worker (same format as `mcpfs serve`, plus `tenant` in the JSON form) and `MCPFS_CORS_ORIGINS`.
