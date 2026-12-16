import type { LayeredSearchResult, MemoryTier, MergeResult, SnapshotInfo } from "@cloud-mcpfs/core";
import type { McpfsClient } from "./client.ts";

/**
 * Remote Agent Memory client over the Cloud MCPFS MCP endpoint (a Worker or `mcpfs serve`).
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

  /** Starts an isolated session branch on the server; work there through the returned client. */
  async startSession(sessionId: string, fromBranch?: string): Promise<{ branch: string; client: McpfsClient }> {
    const { branch } = await this.client.mcpCall<{ branch: string }>("memory_start_session", { sessionId, fromBranch });
    return { branch, client: this.client.onBranch(branch) };
  }

  /** Checkpoints the target branch, then merges the session into it, in one server call. */
  consolidateSession(
    sessionBranch: string,
    targetBranch = this.client.defaultBranch,
    strategy: "abort" | "ours" | "theirs" = "abort",
  ): Promise<{ checkpoint: SnapshotInfo; merge: MergeResult }> {
    return this.client.mcpCall("memory_consolidate", { sessionBranch, targetBranch, strategy });
  }
}
