/**
 * Optional Extension Contracts for Cloud-MCPFS Pillars 4, 5, and 6:
 *   - Pillar 4: Cloud Computer (disposable execution attached to permanent workspaces)
 *   - Pillar 5: Cloud Knowledge (bulk source ingestion & provenance manifests)
 *   - Pillar 6: Cloud Agent Runtime (durable 24x7 jobs, schedules & fenced resource leases)
 *
 * NOTE: These are strongly typed provider-agnostic interfaces only.
 * Core Cloud-MCPFS storage, memory, search, and workspaces NEVER require a sandbox,
 * ingestion queue, vector database, or scheduler to run.
 */

/* ==================== Pillar 4: Cloud Computer (Disposable Compute) ==================== */

export interface ComputerSpec {
  workspaceId: string;
  branch: string;
  provider?: string;
  image?: string;
  cpuCores?: number;
  memoryMb?: number;
  diskMb?: number;
  gpu?: string;
  egressAllowlist?: string[];
  leaseTtlMs: number;
}

export type ComputerLifecycleState =
  | "provisioning"
  | "hydrating"
  | "ready"
  | "running"
  | "checkpointing"
  | "stopping"
  | "destroyed"
  | "failed";

export interface Computer {
  id: string;
  provider: string;
  workspaceId: string;
  branch: string;
  state: ComputerLifecycleState;
  createdAtMs: number;
  leaseExpiresAtMs: number;
}

export interface ComputerStatus {
  id: string;
  state: ComputerLifecycleState;
  cpuPct?: number;
  memoryUsedMb?: number;
  diskUsedMb?: number;
  uptimeMs: number;
  lastHeartbeatMs: number;
}

export interface ExecutionRequest {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface ExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export interface WorkspaceManifest {
  workspaceId: string;
  branch: string;
  headSeq: number;
  includePrefixes?: string[];
  excludeGlobs?: string[];
}

export interface Checkpoint {
  snapshotName: string;
  workspaceId: string;
  branch: string;
  headSeq: number;
  modifiedFiles: number;
  verifiedChecksums: boolean;
  createdAtMs: number;
}

/** Provider-independent interface for attaching temporary compute to a permanent Cloud-MCPFS workspace. */
export interface ComputeProvider {
  readonly name: string;
  create(spec: ComputerSpec): Promise<Computer>;
  status(id: string): Promise<ComputerStatus>;
  exec(id: string, command: ExecutionRequest): Promise<ExecutionResult>;
  hydrate(id: string, workspace: WorkspaceManifest): Promise<void>;
  checkpoint(id: string): Promise<Checkpoint>;
  stop(id: string): Promise<void>;
  destroy(id: string): Promise<void>;
}

/* ==================== Pillar 5: Cloud Knowledge (Bulk Source Ingestion) ==================== */

export interface DiscoveryRequest {
  sourceType: string;
  target: string;
  maxItems?: number;
  cursor?: string;
  filters?: Record<string, string | string[]>;
}

export interface SourceReference {
  sourceId: string;
  sourceType: string;
  uri: string;
  etag?: string;
  updatedAtMs?: number;
}

export interface SourceMetadata {
  sourceId: string;
  title?: string;
  contentType: string;
  sizeBytes?: number;
  attributes?: Record<string, string>;
}

export interface SourceContent {
  bytes: Uint8Array;
  contentType: string;
  sha256: string;
  fetchedAtIso: string;
}

export interface SourceChange {
  kind: "upsert" | "delete";
  reference: SourceReference;
  nextCursor?: string;
}

export interface SourceProvenance {
  sourceId: string;
  sourceType: string;
  originalUrl: string;
  fetchedAt: string;
  checksum: string;
  contentType: string;
  rawPath: string;
  extractedPath?: string;
  indexStatus: "pending" | "indexed" | "failed";
  version: number;
}

/** Provider-independent source connector for bulk resumable ingestion into Cloud-MCPFS. */
export interface SourceConnector {
  readonly sourceType: string;
  discover(request: DiscoveryRequest): AsyncIterable<SourceReference>;
  fetch(source: SourceReference): Promise<SourceContent>;
  metadata(source: SourceReference): Promise<SourceMetadata>;
  changes?(cursor: string): AsyncIterable<SourceChange>;
}

/* ==================== Pillar 6: Cloud Agent Runtime (Durable 24x7 Execution) ==================== */

export type JobState =
  | "queued"
  | "leased"
  | "running"
  | "checkpointing"
  | "completed"
  | "retry_scheduled"
  | "cancelled"
  | "failed";

export interface ResourceLease {
  leaseId: string;
  resourceId: string;
  ownerId: string;
  /** Monotonic fencing token preventing stale owners from committing after lease expiration. */
  fencingToken: number;
  acquiredAtMs: number;
  expiresAtMs: number;
  lastHeartbeatMs: number;
}

export interface DurableJobSpec {
  jobId: string;
  workspaceId: string;
  branch: string;
  trigger:
    | { kind: "manual" }
    | { kind: "cron"; expression: string }
    | { kind: "file_event"; pathPrefix: string }
    | { kind: "webhook"; eventId: string };
  requiresCompute: boolean;
  computeSpec?: Partial<ComputerSpec>;
  maxRetries: number;
  timeoutMs: number;
  idempotencyKey?: string;
}
