import { describe, expect, it } from "vitest";
import { parseApiKeys, stripTrailingSlashes } from "@cloud-mcpfs/core";
import { McpfsClient, toMcpServerConfig } from "../src/index.ts";

describe("safe release defaults", () => {
  it.each([
    ["", ""],
    ["/", ""],
    ["///", ""],
    ["/a//b///", "/a//b"],
    ["https://files.example/api/", "https://files.example/api"],
    ["https://files.example/api", "https://files.example/api"],
  ])("removes only a trailing run in %s", (value, expected) => {
    expect(stripTrailingSlashes(value)).toBe(expected);
  });

  it("uses the same endpoint for SDK requests and MCP host configuration", () => {
    const baseUrl = "https://files.example/team///";
    const client = new McpfsClient({ baseUrl });
    const servers = toMcpServerConfig({ baseUrl, workspace: "my notes" }).mcpServers;
    expect(client.baseUrl).toBe("https://files.example/team");
    expect(servers.mcpfs?.url).toBe("https://files.example/team/mcp?workspace=my%20notes");
  });

  it("keeps rejected configuration values out of diagnostics", () => {
    for (const invalid of ["private-marker", "user:private-marker:unused", "[null]"]) {
      let message = "";
      try {
        parseApiKeys(invalid);
      } catch (err) {
        expect(err).toBeInstanceOf(RangeError);
        message = (err as Error).message;
      }
      expect(message).toMatch(/^invalid API key config:/);
      expect(message).not.toContain("private-marker");
    }
  });
});
