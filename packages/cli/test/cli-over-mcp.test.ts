import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CLI, startServe } from "./support/cli.ts";

// ISS-17: the CLI's file commands and the FUSE client used REST routes that only the Worker had,
// so they couldn't reach `mcpfs serve`. Now both speak MCP, which every server has.
const run = promisify(execFile);
const KEY = randomUUID();
const FUSE_CHECK = fileURLToPath(new URL("../../fuse/tests/client_check.py", import.meta.url));

async function hasPython(): Promise<boolean> {
  try {
    await run("python3", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!existsSync(CLI))("CLI and FUSE client against mcpfs serve (ISS-17)", () => {
  it("writes, reads and lists files through the CLI", async () => {
    const s = startServe({ MCPFS_API_KEYS: `ci:read+write+admin:${KEY}` });
    await s.ready();
    const env = { PATH: process.env.PATH ?? "", MCPFS_URL: s.url, MCPFS_API_KEY: KEY };
    const cli = (...args: string[]) => run(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { env });

    await cli("write", "/notes/a.txt", "hello world");
    expect((await cli("cat", "/notes/a.txt")).stdout).toBe("hello world");
    expect((await cli("ls", "/notes")).stdout).toMatch(/a\.txt/);

    const dir = mkdtempSync(join(tmpdir(), "mcpfs-bin-"));
    const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 31) % 256));
    writeFileSync(join(dir, "b.dat"), bytes);
    await cli("write", "/bin/b.dat", `@${join(dir, "b.dat")}`);
    expect(JSON.parse((await cli("stat", "/bin/b.dat")).stdout).size).toBe(70_000);

    await expect(run(process.execPath, [CLI, "cat", "/notes/a.txt"], { env: { ...env, MCPFS_API_KEY: randomUUID() } })).rejects.toThrow(
      /401/,
    );
  });

  it("runs the FUSE client's syscalls over MCP", async () => {
    if (!(await hasPython())) return;
    const s = startServe({ MCPFS_API_KEYS: `ci:read+write+admin:${KEY}` });
    await s.ready();
    const out = await run("python3", ["-I", FUSE_CHECK, s.url], { env: { PATH: process.env.PATH ?? "", MCPFS_API_KEY: KEY } });
    expect(out.stdout.trim()).toBe("ok");
  });
});
