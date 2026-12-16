/**
 * 08 · Persistence on disk
 *
 * Point the drive at a SQLite file and a blob folder, close it, open it again:
 * files, branches, snapshots and history are all still there. This is what
 * `mcpfs stdio` and `mcpfs serve` use by default (./.mcpfs/).
 *
 *   pnpm start 08-persistence.ts
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSelfHostedMcpfs } from "@cloud-mcpfs/sdk/node";
import { expect, show, step, title } from "./_shared/drive.ts";

const dir = mkdtempSync(join(tmpdir(), "mcpfs-example-"));
const options = { workspaceId: "journal", sqlitePath: join(dir, "workspace.db"), blobsDir: join(dir, "blobs"), env: {} };

title("08 · Persistence on disk");

step(`First process: write a journal under ${dir}`);
{
  const drive = createSelfHostedMcpfs(options);
  await drive.vfs.writeFile("/journal/2026-12-15.md", "Shipped the stress tests.\n", { createParents: true });
  // Large files are split into content-defined chunks and stored as blobs.
  await drive.vfs.writeFile("/data/export.csv", "id,value\n" + "1,abc\n".repeat(20_000), { createParents: true });
  drive.vfs.snapshot("end-of-day");
  show("backend", { blobs: drive.blobBackend, sqlite: drive.sqlitePath });
  drive.close();
}
show("on disk", readdirSync(dir));

step("Second process: open the same files and keep going");
{
  const drive = createSelfHostedMcpfs(options);
  show("journal", (await drive.vfs.readText("/journal/2026-12-15.md")).trim());
  show("export.csv size", drive.vfs.stat("/data/export.csv").size);
  show("snapshots", drive.vfs.listSnapshots().map((s) => s.name));
  expect(drive.vfs.listSnapshots().some((s) => s.name === "end-of-day"), "snapshot survived a restart");
  expect((await drive.vfs.readText("/data/export.csv")).length === 9 + 6 * 20_000, "chunked file reads back whole");
  drive.close();
}

rmSync(dir, { recursive: true, force: true });
