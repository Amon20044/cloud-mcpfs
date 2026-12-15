import type { LayeredSearchResult, MemoryTier, MergeResult, SnapshotInfo } from "@mcpfs/core";
import type { McpfsClient } from "./client.ts";

/**
 * Remote Agent Memory client over Cloud MCPFS HTTP/Worker API.
 * Lets any agent framework remember, recall (4-layer parallel D1 + R2 search),
 * isolate session work via O(1) CoW fork, consolidate via 3-way merge, and rollback cleanly.
 */
export class RemoteAgentMemory {
  private readonly client: McpfsClient;

  constructor(client: McpfsClient) {
    this.client = client;
  }

  remember(input: {
    tier: MemoryTier;
    key: string;
    content: string;
    tags?: string[];
    source?: string;
    confidence?: number;
    branch?: string;
  }): Promise<{ path: string; version: number; tier: MemoryTier }> {
    return this.client.mcpCall("memory_remember", input);
  }

  recall(
    query: string,
    opts?: { tier?: MemoryTier; limit?: number; branch?: string; includeSuperseded?: boolean },
  ): Promise<LayeredSearchResult> {
    return this.client.mcpCall("memory_recall", { query, ...opts });
  }

  checkpoint(name: string, opts?: { message?: string; branch?: string }): Promise<SnapshotInfo> {
    return this.client.mcpCall("memory_checkpoint", { name, ...opts });
  }

  rollback(name: string): Promise<SnapshotInfo> {
    return this.client.mcpCall("memory_rollback", { name });
  }

  async startSession(sessionId: string, fromBranch?: string): Promise<{ branch: string; client: McpfsClient }> {
    const branch = `session/${sessionId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}`;
    await this.client.fork(branch, fromBranch);
    return { branch, client: this.client.onBranch(branch) };
  }

  async consolidateSession(
    sessionBranch: string,
    targetBranch = this.client.defaultBranch,
    strategy: "abort" | "ours" | "theirs" = "abort",
  ): Promise<{ checkpoint: SnapshotInfo; merge: MergeResult }> {
    const checkpoint = await this.checkpoint(`pre-merge-${Date.now().toString(36)}`, {
      branch: targetBranch,
      message: `Auto checkpoint before merging ${sessionBranch}`,
    });
    const merge = await this.client.merge(sessionBranch, targetBranch, strategy);
    return { checkpoint, merge };
  }
}
