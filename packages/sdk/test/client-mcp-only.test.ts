import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { handleMcpRequest, LinuxVfsEngine, MemoryBlobStore, NodeSqliteAdapter, PosixError } from "../../core/src/index.ts";
import { McpfsClient, RemoteAgentMemory } from "../src/index.ts";

// MCP is the only server API: every McpfsClient method is one tools/call on POST /mcp.
// These cover what used to need the REST routes: binary bytes, positional writes, truncate,
// rmdir, readlink, chown, locks, branches, snapshots and memory sessions.

type Scope = "read" | "write" | "admin";

function setup(scopes: Scope[] = ["read", "write", "admin"]) {
  const vfs = new LinuxVfsEngine({
    workspaceId: "w",
    sql: new NodeSqliteAdapter(new DatabaseSync(":memory:")),
    blobs: new MemoryBlobStore(),
  });
  const urls: string[] = [];
  const fetchImpl = (async (url: string, init: { body: string }) => {
    urls.push(url);
    return Response.json(await handleMcpRequest(vfs, JSON.parse(init.body), { agent: "t", scopes }));
  }) as unknown as typeof fetch;
  const client = new McpfsClient({ baseUrl: "http://mcpfs.test", workspace: "w", fetchImpl });
  return { vfs, client, urls };
}

describe("McpfsClient over MCP only", () => {
  it("sends every call to POST /mcp", async () => {
    const { client, urls } = setup();
    await client.writeFile("/a.txt", "x");
    await client.readText("/a.txt");
    await client.readdir("/");
    expect(new Set(urls)).toEqual(new Set(["http://mcpfs.test/mcp?workspace=w"]));
  });

  it("round-trips binary files exactly, inline and chunked", async () => {
    const { client } = setup();
    for (const size of [0, 255, 70_000]) {
      const bytes = new Uint8Array(randomBytes(size));
      await client.writeFile(`/bin/${size}.dat`, bytes);
      expect(await client.readFile(`/bin/${size}.dat`)).toEqual(bytes);
    }
    const bytes = await client.readFile("/bin/70000.dat", { offset: 1000, length: 16 });
    expect(bytes.byteLength).toBe(16);
  });

  it("writes at an offset, appends bytes and truncates", async () => {
    const { client } = setup();
    await client.writeFile("/f", "hello world");
    await client.writeFile("/f", "HELLO", { offset: 0 });
    await client.appendFile("/f", new Uint8Array([0x21]));
    expect(await client.readText("/f")).toBe("HELLO world!");
    expect((await client.truncate("/f", 5)).size).toBe(5);
    expect(await client.readText("/f")).toBe("HELLO");
  });

  it("covers rmdir, readlink, chown and locks", async () => {
    const { client } = setup();
    await client.mkdir("/d");
    await client.writeFile("/d/x", "1");
    await expect(client.rmdir("/d")).rejects.toMatchObject({ code: "ENOTEMPTY" });
    await client.symlink("/d/x", "/d/l");
    expect(await client.readlink("/d/l")).toBe("/d/x");
    const st = await client.chown("/d/x", 1000, 1000);
    expect([st.uid, st.gid]).toEqual([1000, 1000]);
    await client.flock("/d/x", "exclusive");
    await client.funlock("/d/x");
    await client.rm("/d", { recursive: true });
    await expect(client.stat("/d")).rejects.toBeInstanceOf(PosixError);
  });

  it("lists and deletes branches and snapshots", async () => {
    const { client } = setup();
    await client.writeFile("/a", "1");
    await client.fork("feature");
    await client.snapshot("s1");
    expect((await client.listBranches()).map((b) => b.name)).toEqual(expect.arrayContaining(["main", "feature"]));
    expect((await client.listSnapshots()).map((s) => s.name)).toContain("s1");
    await client.deleteBranch("feature");
    expect((await client.listBranches()).map((b) => b.name)).not.toContain("feature");
  });

  it("runs memory sessions on the server", async () => {
    const { client } = setup();
    const memory = new RemoteAgentMemory(client);
    const { branch, client: session } = await memory.startSession("s-1");
    await new RemoteAgentMemory(session).remember({ tier: "semantic", key: "fact", content: "the sky is blue", branch });
    const out = await memory.consolidateSession(branch);
    expect(out.merge.conflicts ?? []).toEqual([]);
    expect((await memory.recall("sky")).hits.length).toBeGreaterThan(0);
  });

  it("keeps scope checks: a read key can't write or collect garbage", async () => {
    const { vfs, client } = setup(["read"]);
    await vfs.writeFile("/a", "x");
    expect(await client.readText("/a")).toBe("x");
    await expect(client.writeFile("/a", "y")).rejects.toMatchObject({ code: "EACCES" });
    await expect(client.truncate("/a", 0)).rejects.toMatchObject({ code: "EACCES" });
    await expect(client.gc()).rejects.toMatchObject({ code: "EACCES" });
  });

  it("names the HTTP status when the server answers without JSON-RPC", async () => {
    const fetchImpl = (async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;
    const client = new McpfsClient({ baseUrl: "http://mcpfs.test", fetchImpl });
    await expect(client.readText("/a")).rejects.toThrow(/MCPFS HTTP 401/);
  });
});
