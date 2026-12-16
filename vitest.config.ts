import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    // Tests always run against package sources, so `pnpm test` needs no build first
    // and a test never mixes `src` and `dist` copies of the same class.
    // Exact matches, so `@cloud-mcpfs/sdk/node` is not read as a path under `@cloud-mcpfs/sdk`.
    alias: [
      { find: /^@cloud-mcpfs\/core$/, replacement: src("./packages/core/src/index.ts") },
      { find: /^@cloud-mcpfs\/sdk$/, replacement: src("./packages/sdk/src/index.ts") },
      { find: /^@cloud-mcpfs\/sdk\/node$/, replacement: src("./packages/sdk/src/self-hosted.ts") },
    ],
  },
  test: {
    environment: "node",
    include: ["packages/**/test/**/*.test.ts"],
    testTimeout: 20_000,
    // node:sqlite prints an ExperimentalWarning per worker on Node 22; keep test output readable.
    poolOptions: { forks: { execArgv: ["--disable-warning=ExperimentalWarning"] } },
  },
});
