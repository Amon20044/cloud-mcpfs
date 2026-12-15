/**
 * Runs every numbered example in its own process and fails if any of them
 * fails. CI runs this with no API keys, so every LLM example plays its script.
 *
 *   pnpm all              # everything
 *   pnpm all 14 16 21     # just these
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const only = process.argv.slice(2);
const files = readdirSync(here)
  .filter((f) => /^\d\d-.*\.ts$/.test(f))
  .filter((f) => only.length === 0 || only.some((n) => f.startsWith(n.padStart(2, "0"))))
  .sort();

const results: { file: string; ok: boolean; ms: number }[] = [];
for (const file of files) {
  const started = performance.now();
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", file], {
    cwd: here,
    encoding: "utf8",
    timeout: 120_000,
  });
  const ok = run.status === 0;
  results.push({ file, ok, ms: Math.round(performance.now() - started) });
  console.log(`${ok ? "pass" : "FAIL"}  ${file}  ${results.at(-1)!.ms} ms`);
  if (!ok) {
    process.stdout.write(run.stdout ?? "");
    process.stderr.write(run.stderr ?? "");
    if (run.error) console.error(run.error);
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} examples passed`);
process.exit(failed.length ? 1 : 0);
