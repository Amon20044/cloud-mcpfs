**Fixed:** Tool results follow MCP's rule that `structuredContent` is a JSON object. Tools that return a list (`fs_ls`, `fs_find`, `fs_grep`, `fs_list_versions`, `fs_list_trash`, `fs_batch_read`, `memory_list`, `fs_audit` and others) used to put a bare array there, which strict MCP clients reject as an invalid result. A list now arrives as `{ "items": [...] }`, and a string, number, boolean or null as `{ "value": ... }`. The result's `_meta` names the key (`"cloud-mcpfs/wrapped": "items"` or `"value"`). Object results are unchanged, and the text block still carries the same result.

**Fixed:** `McpfsClient.mcpCall` returns what the tool returned. A remote `fs_read` used to give `{ value: "..." }` where a local call gave the string; remote and local calls through `createToolExecutor` now return the same value.

**Added:** `toolResult` and `unwrapToolResult` in `@cloud-mcpfs/core`, for servers and clients that build or read tools/call results themselves.

**Changed:** A client that read a list straight from `structuredContent` now reads `structuredContent.items`, or calls `unwrapToolResult`.
