**Fixed:** `mcpfs serve` keeps memory bounded per request. A POST /mcp body over `MCPFS_MAX_BODY_BYTES` (default 16 MiB) gets `413` with a JSON-RPC error. The limit is checked against `Content-Length` and again while the body streams, and the rest of an oversized body drains without being kept.

**Fixed:** A JSON-RPC batch over `MCPFS_MAX_BATCH` (default 100) is refused whole with `-32600`, before any call runs. An allowed batch runs `MCPFS_BATCH_CONCURRENCY` (default 8) calls at a time, and results keep the batch order. This applies to `mcpfs serve`, `mcpfs stdio` and the Worker, which uses the defaults.

**Fixed:** A failure inside the `serve` handler answers `500` with JSON-RPC `-32603` and is logged. `serve` also logs unhandled rejections instead of exiting.

**Changed:** The `serve` request handler moved to `packages/cli/src/http.ts` (`createMcpHttpHandler`) so it can be tested with a real HTTP server. A malformed limit in the environment stops startup with a message naming the variable.

**Added:** `McpMessageLimits`, `DEFAULT_MCP_MAX_BATCH` and `DEFAULT_MCP_BATCH_CONCURRENCY` in `@cloud-mcpfs/core`, and an optional `limits` argument on `handleMcpMessage`.

Credit: the design and test cases follow PR #17 by Slayerp1.
