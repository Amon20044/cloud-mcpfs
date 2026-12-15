import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";

/** The built CLI. Tests that spawn it skip when it is missing (`pnpm build` first; `pnpm check` does that). */
export const CLI = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

const running: { child: ChildProcess; dir: string }[] = [];
afterEach(() => {
  for (const r of running.splice(0)) {
    r.child.kill();
    rmSync(r.dir, { recursive: true, force: true });
  }
});

/** Spawns the CLI with a fresh workspace in a temp folder; killed and cleaned up after each test. */
export function spawnCli(args: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcpfs-cli-"));
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", MCPFS_SQLITE_PATH: join(dir, "ws.db"), MCPFS_BLOBS_DIR: join(dir, "blobs"), ...env },
  });
  running.push({ child, dir });
  let stderr = "";
  child.stderr!.on("data", (d) => (stderr += String(d)));
  const exited = new Promise<number | null>((res) => child.once("exit", (code) => res(code)));
  return { child, exited, stderr: () => stderr };
}

/** Starts `mcpfs serve` on a random port. */
export function startServe(env: Record<string, string>) {
  const port = String(20_000 + Math.floor(Math.random() * 20_000));
  const p = spawnCli(["serve", "--port", port], env);
  // Rejects only if awaited: a test that expects the process to exit doesn't await it.
  const ready = () =>
    new Promise<void>((res, rej) => {
      if (p.stderr().includes("listening")) return res();
      p.child.stderr!.on("data", () => p.stderr().includes("listening") && res());
      void p.exited.then(() => rej(new Error(p.stderr())));
    });
  return { url: `http://127.0.0.1:${port}`, ready, exited: p.exited, stderr: p.stderr, child: p.child };
}
