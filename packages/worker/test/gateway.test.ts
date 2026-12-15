import { describe, expect, it } from "vitest";
import { actorFromForwarded, corsOrigin, forwardHeaders, identify, type GatewayEnv } from "../src/gateway.ts";

// ISS-08: the Worker was open when MCPFS_API_KEY was unset, and with a key it took the
// caller's scopes, path limits, branch limits and tenant from request headers. Anyone
// with any key could send `x-mcpfs-scopes: admin` or another tenant's id.

const WRITER = "sk_writer_0123456789";
const VIEWER = "sk_viewer_0123456789";
const ADMIN = "sk_admin_01234567890";

const env: GatewayEnv = {
  DEFAULT_TENANT: "acme",
  MCPFS_API_KEYS: JSON.stringify([
    { name: "ci", key: WRITER, scopes: ["read", "write"], allowedPrefixes: ["/src"] },
    { name: "viewer", key: VIEWER, scopes: ["read"], tenant: "globex" },
    { name: "ops", key: ADMIN, scopes: ["admin"], tenant: "*" },
  ]),
};

function req(headers: Record<string, string> = {}, url = "https://mcpfs.example/v1/ws/w1/cat?path=/a") {
  return new Request(url, { headers });
}

describe("Worker gateway (ISS-08)", () => {
  it("refuses every request when no key is configured", async () => {
    const d = await identify(req(), {});
    expect(d).toMatchObject({ ok: false, status: 503 });
  });

  it("allows an open Worker only with MCPFS_INSECURE_NO_AUTH=1", async () => {
    const d = await identify(req({ "x-mcpfs-agent": "dev" }), { MCPFS_INSECURE_NO_AUTH: "1" });
    expect(d).toMatchObject({ ok: true, identity: { actor: { agent: "dev" }, tenant: "default" } });
  });

  it("rejects missing and wrong keys", async () => {
    expect(await identify(req(), env)).toMatchObject({ ok: false, status: 401 });
    expect(await identify(req({ authorization: "Bearer sk_nope_0123456789" }), env)).toMatchObject({ ok: false, status: 401 });
  });

  it("takes scopes and limits from the key, ignoring the caller's headers", async () => {
    const d = await identify(
      req({
        authorization: `Bearer ${WRITER}`,
        "x-mcpfs-agent": "claude",
        "x-mcpfs-scopes": "admin",
        "x-mcpfs-prefixes": "/",
        "x-mcpfs-branches": "",
      }),
      env,
    );
    expect(d).toEqual({
      ok: true,
      identity: { actor: { agent: "ci/claude", scopes: ["read", "write"], allowedPrefixes: ["/src"] }, tenant: "acme" },
    });
  });

  it("keeps a key on its own tenant", async () => {
    expect(await identify(req({ "x-api-key": VIEWER }), env)).toMatchObject({ ok: true, identity: { tenant: "globex" } });
    expect(await identify(req({ "x-api-key": VIEWER, "x-mcpfs-tenant": "acme" }), env)).toMatchObject({ ok: false, status: 403 });
    expect(await identify(req({ authorization: `Bearer ${WRITER}`, "x-mcpfs-tenant": "globex" }), env)).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it('lets a "*" key pick any well-formed tenant', async () => {
    expect(await identify(req({ authorization: `Bearer ${ADMIN}`, "x-mcpfs-tenant": "initech" }), env)).toMatchObject({
      ok: true,
      identity: { tenant: "initech" },
    });
    // ':' would let "a" + "b:c" and "a:b" + "c" share one Durable Object name.
    expect(await identify(req({ authorization: `Bearer ${ADMIN}`, "x-mcpfs-tenant": "a:b" }), env)).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("accepts ?key= only on WebSocket /watch upgrades", async () => {
    const watch = "https://mcpfs.example/v1/ws/w1/watch?key=" + WRITER;
    expect(await identify(req({ upgrade: "websocket" }, watch), env)).toMatchObject({ ok: true });
    expect(await identify(req({}, watch), env)).toMatchObject({ ok: false, status: 401 });
    expect(await identify(req({}, "https://mcpfs.example/mcp?workspace=w1&key=" + WRITER), env)).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("forwards only the Worker's own identity headers to the Durable Object", async () => {
    const incoming = req({
      authorization: `Bearer ${WRITER}`,
      "x-api-key": WRITER,
      "x-mcpfs-scopes": "admin",
      "x-mcpfs-actor": JSON.stringify({ agent: "root", scopes: ["admin"] }),
      "x-mcpfs-tenant": "acme",
      "content-type": "application/json",
    });
    const d = await identify(incoming, env);
    if (!d.ok) throw new Error(d.error);
    const h = forwardHeaders(incoming, d.identity, "w1");
    expect(h.get("authorization")).toBeNull();
    expect(h.get("x-api-key")).toBeNull();
    expect(h.get("x-mcpfs-scopes")).toBeNull();
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("x-mcpfs-workspace")).toBe("w1");
    expect(actorFromForwarded(new Request("https://do/", { headers: h }))).toEqual({
      agent: "ci",
      scopes: ["read", "write"],
      allowedPrefixes: ["/src"],
    });
  });

  it("gives no access when the Durable Object gets no actor header", () => {
    expect(actorFromForwarded(new Request("https://do/"))).toEqual({ agent: "anonymous", scopes: [] });
    expect(actorFromForwarded(new Request("https://do/", { headers: { "x-mcpfs-actor": "{not json" } }))).toEqual({
      agent: "anonymous",
      scopes: [],
    });
  });

  it("limits CORS to configured origins", () => {
    const from = (o: string) => req({ origin: o });
    expect(corsOrigin(from("https://evil.example"), {})).toBe("*");
    const strict = { MCPFS_CORS_ORIGINS: "https://app.example, https://admin.example" };
    expect(corsOrigin(from("https://app.example"), strict)).toBe("https://app.example");
    expect(corsOrigin(from("https://evil.example"), strict)).toBeNull();
  });

  it("fails closed on a broken key config", async () => {
    await expect(identify(req({ authorization: `Bearer ${WRITER}` }), { MCPFS_API_KEYS: "ci:root:short" })).rejects.toThrow(
      RangeError,
    );
  });
});
