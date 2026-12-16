**Fixed:** An empty variable in `.env` (`DEFAULT_BRANCH=`, `MCPFS_TENANT=`) means unset in `createSelfHostedMcpfs` and `mcpfs serve`, as it already did in the Worker. It used to set an empty branch or tenant name.

**Changed:** A config number that is not a whole number (`MAX_FORK_DEPTH=lots`) stops startup with an error naming the variable. It used to run with the default without saying so. Chunk sizes out of order (`CDC_MIN_BYTES` above `CDC_AVG_BYTES`) are refused the same way.

**Added:** `configFromEnv(env)` and `MCPFS_ENV_VARS` in `@cloud-mcpfs/core`: one table of variable names that the Worker, the SDK and `mcpfs serve` all read. New variables for the settings that had none: `MAX_SYMLINK_DEPTH`, `LOCK_TTL_MS`, `MAX_LOCK_TTL_MS`, `GC_GRACE_MS`, `MAX_INDEX_BYTES`. The Worker also accepts `MCPFS_BRANCH`.

**Deprecated:** `envNum`, which hid bad values. Use `configFromEnv`.
