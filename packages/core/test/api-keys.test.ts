import { describe, expect, it } from "vitest";
import { ApiKeyAuthenticator, apiKeysFromEnv, checkServerAuth, isLoopbackHost, parseApiKeys } from "../src/index.ts";
import { createTestEngine } from "./support/engine.ts";

// ISS-07: `mcpfs serve` was open when MCPFS_API_KEY was unset (on any host), compared
// keys with a plain string check, gave every caller admin, and took the actor name
// from a header, so one agent could act as another and get past its file locks.

const WRITER = "sk_writer_0123456789";
const VIEWER = "sk_viewer_0123456789";

describe("API key config", () => {
  it("parses the compact form", () => {
    expect(parseApiKeys(`ci:read+write:${WRITER}, viewer:read:${VIEWER}`)).toEqual([
      { name: "ci", key: WRITER, scopes: ["read", "write"] },
      { name: "viewer", key: VIEWER, scopes: ["read"] },
    ]);
  });

  it("keeps ':' inside the secret", () => {
    expect(parseApiKeys("a:read:sk:with:colons:123456")[0]!.key).toBe("sk:with:colons:123456");
  });

  it("parses the JSON form with prefixes and branches", () => {
    const [e] = parseApiKeys(JSON.stringify([{ name: "docs", key: WRITER, scopes: ["write"], allowedPrefixes: ["/docs"], allowedBranches: ["main"] }]));
    expect(e).toEqual({ name: "docs", key: WRITER, scopes: ["write"], allowedPrefixes: ["/docs"], allowedBranches: ["main"] });
  });

  it.each([
    ["no scopes part", `ci:${WRITER}`],
    ["unknown scope", `ci:read+root:${WRITER}`],
    ["short secret", "ci:read:short"],
    ["bad name", `c i:read:${WRITER}`],
    ["duplicate name", `a:read:${WRITER},a:read:${VIEWER}`],
    ["reused secret", `a:read:${WRITER},b:write:${WRITER}`],
    ["broken JSON", "[{"],
  ])("rejects %s", (_why, spec) => {
    expect(() => parseApiKeys(spec)).toThrow(RangeError);
  });

  it("turns the single MCPFS_API_KEY into a 'default' key with every scope", () => {
    expect(apiKeysFromEnv({ MCPFS_API_KEY: WRITER })).toEqual([{ name: "default", key: WRITER, scopes: ["read", "write", "admin"] }]);
    expect(() => apiKeysFromEnv({ MCPFS_API_KEY: WRITER, MCPFS_API_KEYS: `x:read:${WRITER}` })).toThrow(/reuses/);
    expect(apiKeysFromEnv({})).toEqual([]);
  });
});

describe("ApiKeyAuthenticator", () => {
  const auth = new ApiKeyAuthenticator(parseApiKeys(`ci:read+write:${WRITER}, viewer:read:${VIEWER}`));

  it("maps a key to its own name and scopes", async () => {
    expect(await auth.authenticate(`Bearer ${VIEWER}`)).toEqual({ agent: "viewer", scopes: ["read"] });
    expect(await auth.authenticate(`bearer ${WRITER}`, "claude")).toEqual({ agent: "ci/claude", scopes: ["read", "write"] });
  });

  it("rejects missing, malformed and wrong keys", async () => {
    for (const h of [undefined, null, "", WRITER, "Basic abc", `Bearer ${WRITER}x`, "Bearer "]) {
      expect(await auth.authenticate(h)).toBeNull();
    }
  });

  it("can't be used to take another key's name", async () => {
    const actor = await auth.authenticate(`Bearer ${VIEWER}`, "../ci");
    expect(actor!.agent).toBe("viewer/..ci");
  });

  it("a read-only key can read but not write", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/a.txt", "x");
    const viewer = (await auth.authenticate(`Bearer ${VIEWER}`))!;
    expect(vfs.readdir("/", { actor: viewer }).map((d) => d.name)).toEqual(["a.txt"]);
    await expect(vfs.writeFile("/b.txt", "y", { actor: viewer })).rejects.toThrow(/EACCES/);
  });

  it("another key's file lock holds even if the caller sends that key's name as its agent", async () => {
    const { vfs } = createTestEngine();
    await vfs.writeFile("/a.txt", "x");
    const owner = new ApiKeyAuthenticator(parseApiKeys(`owner:read+write:${WRITER}, other:read+write:${VIEWER}`));
    const holder = (await owner.authenticate(`Bearer ${WRITER}`))!;
    vfs.flock("/a.txt", "exclusive", { actor: holder });
    const intruder = (await owner.authenticate(`Bearer ${VIEWER}`, holder.agent))!;
    await expect(vfs.writeFile("/a.txt", "y", { actor: intruder })).rejects.toThrow(/EAGAIN/);
  });
});

describe("starting a server", () => {
  const open = new ApiKeyAuthenticator([]);
  const keyed = new ApiKeyAuthenticator(parseApiKeys(`ci:read:${WRITER}`));

  it("recognises loopback hosts", () => {
    for (const h of ["127.0.0.1", "127.8.9.1", "localhost", "::1", "[::1]"]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "::", "192.168.1.4", "example.com", "127.0.0.1.example.com"]) expect(isLoopbackHost(h)).toBe(false);
  });

  it("refuses to listen beyond loopback without a key", () => {
    expect(() => checkServerAuth({ host: "0.0.0.0", auth: open })).toThrow(/refusing/);
    expect(checkServerAuth({ host: "0.0.0.0", auth: open, allowNoAuth: true })).toMatch(/full access/);
    expect(checkServerAuth({ host: "127.0.0.1", auth: open })).toMatch(/no API key/);
    expect(checkServerAuth({ host: "0.0.0.0", auth: keyed })).toBeNull();
  });
});
