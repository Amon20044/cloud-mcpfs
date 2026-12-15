import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    // Tests always run against package sources, so `pnpm test` needs no build first
    // and a test never mixes `src` and `dist` copies of the same class.
    alias: {
      "@cloud-mcpfs/core": src("./packages/core/src/index.ts"),
      "@cloud-mcpfs/sdk": src("./packages/sdk/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["packages/**/test/**/*.test.ts"],
    testTimeout: 20_000,
    // node:sqlite prints an ExperimentalWarning per worker on Node 22; keep test output readable.
    poolOptions: { forks: { execArgv: ["--disable-warning=ExperimentalWarning"] } },
  },
});
