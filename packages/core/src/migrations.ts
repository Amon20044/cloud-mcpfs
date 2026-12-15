import { MCPFS_SCHEMA_SQL } from "./schema.ts";
import type { SqlAdapter } from "./storage.ts";

/**
 * Versioned schema migrations for a workspace database.
 *
 * The version lives in `workspace_meta` under `schema_version`, not in `PRAGMA user_version`,
 * so the same code works on Durable Object SQLite, D1 and node:sqlite alike.
 *
 * Rules (also in docs/ENGINEERING.md):
 * - A migration is append-only. Once released, its number and its SQL never change; a fix is
 *   a new migration.
 * - Each migration runs in one transaction together with the version bump, so a database is
 *   always at exactly one version. A failed migration rolls back and the engine refuses to
 *   start rather than run against a half-changed schema.
 * - A database newer than this code is refused, never "downgraded" by accident.
 */

/** The schema version this build of Cloud MCPFS creates and expects. */
export const SCHEMA_VERSION = 4;

const VERSION_KEY = "schema_version";

export interface MigrationContext {
  sql: SqlAdapter;
  /** Rows dropped because they referenced a branch that no longer exists, by table. */
  droppedOrphans: Record<string, number>;
}

export interface Migration {
  version: number;
  name: string;
  up(ctx: MigrationContext): void;
}

export interface MigrationReport {
  /** Version found before migrating; 0 means a new, empty database. */
  from: number;
  to: number;
  /** Names of the migrations that ran, oldest first. */
  applied: string[];
  droppedOrphans: Record<string, number>;
}

export class SchemaMigrationError extends Error {
  readonly fromVersion: number;
  readonly failedVersion: number | null;

  constructor(message: string, fromVersion: number, failedVersion: number | null, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SchemaMigrationError";
    this.fromVersion = fromVersion;
    this.failedVersion = failedVersion;
  }
}

/* ==================== Migration 2: constraints, foreign keys, no duplicate indexes ==================== */

/** Tables rebuilt by migration 2, parents first. */
const V2_TABLES = [
  "branches",
  "inode_revs",
  "dentry_revs",
  "file_manifests",
  "blobs",
  "snapshots",
  "locks",
  "xattrs",
  "trash_entries",
] as const;

/** Tables whose rows belong to one branch; rows of a deleted branch are dropped on copy. */
const BRANCH_OWNED = new Set<string>(["inode_revs", "dentry_revs", "snapshots", "locks", "xattrs", "trash_entries"]);

/** v1 indexes: four repeated a primary key or the rowid, the other two are recreated. */
const V1_INDEXES = [
  "idx_inode_revs_lookup",
  "idx_dentry_revs_dir",
  "idx_xattrs_lookup",
  "idx_audit_log_ts",
  "idx_file_manifests_chunk",
  "idx_trash_branch",
];

/**
 * Columns copied by migration 2. Spelled out rather than read from `pragma_table_info`, so
 * the migration never depends on which PRAGMAs a host allows, and a column added to the
 * schema later can't silently change what this released migration does.
 */
const V2_COLUMNS: Record<(typeof V2_TABLES)[number], string> = {
  branches: "id, name, parent_id, base_seq, head_seq, created_at, created_by",
  inode_revs:
    "branch_id, ino, seq, deleted, mode, uid, gid, size, nlink, version, content_hash, storage, inline_data, symlink_tgt, chunk_count, atime_ms, mtime_ms, ctime_ms",
  dentry_revs: "branch_id, parent_ino, name, seq, child_ino, deleted",
  file_manifests: "content_hash, ord, chunk_hash, offset_bytes, length_bytes",
  blobs: "hash, size, r2_key, created_at",
  snapshots: "name, branch_id, seq, message, created_at, created_by",
  locks: "branch_id, path, holder, mode, expires_at",
  xattrs: "branch_id, ino, name, seq, value, deleted",
  trash_entries:
    "id, branch_id, original_path, parent_ino, name, child_ino, deleted_at, deleted_by, restored_at",
};

function countRows(sql: SqlAdapter, table: string): number {
  return Number(sql.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0);
}

/**
 * SQLite can't add a CHECK or a foreign key to an existing table, so each table is rebuilt:
 * rename the old one aside, create the new one, copy, drop the old one. Renaming first (with
 * the default `legacy_alter_table = OFF`) moves every reference to the old name too, so the
 * old tables only ever point at each other and dropping them never trips a foreign key. This
 * needs no `PRAGMA foreign_keys = OFF`, which Durable Objects and D1 don't allow.
 */
const migration2: Migration = {
  version: 2,
  name: "0002_constraints_foreign_keys_drop_duplicate_indexes",
  up({ sql, droppedOrphans }) {
    for (const idx of V1_INDEXES) sql.exec(`DROP INDEX IF EXISTS ${idx}`);
    for (const t of V2_TABLES) sql.exec(`ALTER TABLE ${t} RENAME TO ${t}__v1`);

    // Creates the v2 tables (the IF NOT EXISTS ones left untouched) and their indexes.
    sql.exec(MCPFS_SCHEMA_SQL);

    for (const t of V2_TABLES) {
      const cols = V2_COLUMNS[t];
      const before = countRows(sql, `${t}__v1`);
      const where = BRANCH_OWNED.has(t) ? " WHERE branch_id IN (SELECT id FROM branches)" : "";
      const order = t === "branches" ? " ORDER BY id" : "";
      sql.run(`INSERT INTO ${t} (${cols}) SELECT ${cols} FROM ${t}__v1${where}${order}`);
      const dropped = before - countRows(sql, t);
      if (dropped > 0) droppedOrphans[t] = dropped;
    }

    // Keep AUTOINCREMENT from handing out the id of a branch deleted before the migration.
    const oldSeq = sql.first<{ seq: number | null }>(
      "SELECT MAX(seq) AS seq FROM sqlite_sequence WHERE name = 'branches__v1'",
    );
    if (oldSeq?.seq != null) {
      sql.run(
        "UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'branches'",
        Number(oldSeq.seq),
      );
    }

    // Children first: old child tables reference branches__v1.
    for (const t of [...V2_TABLES].reverse()) sql.exec(`DROP TABLE ${t}__v1`);
  },
};

/* ==================== Migration 3: idempotency request hash and commit seq ==================== */

/**
 * Adds `request_hash` and `seq` to `idempotency_keys`. Old rows keep NULL in both: they replay
 * without a request check, and restore falls back to their timestamp.
 */
const migration3: Migration = {
  version: 3,
  name: "0003_idempotency_request_hash_and_seq",
  up({ sql }) {
    // Read the table's own CREATE statement: sqlite_master is readable on every backend, while
    // pragma table functions are not allowed on all of them.
    const ddl =
      sql.first<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys'")?.sql ?? "";
    if (!/\brequest_hash\b/.test(ddl)) sql.exec("ALTER TABLE idempotency_keys ADD COLUMN request_hash TEXT");
    if (!/\bseq\b/.test(ddl)) sql.exec("ALTER TABLE idempotency_keys ADD COLUMN seq INTEGER");
    sql.exec("CREATE INDEX IF NOT EXISTS idx_idempotency_keys_branch ON idempotency_keys(branch)");
  },
};

/* ==================== Migration 4: merge history ==================== */

/**
 * Adds `merges`, one row per completed merge. Databases from before have no rows, so their
 * next merge starts from the fork point exactly as before.
 */
const migration4: Migration = {
  version: 4,
  name: "0004_merge_history",
  up({ sql }) {
    sql.exec(`CREATE TABLE IF NOT EXISTS merges (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  source_branch_id  INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  target_branch_id  INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  source_seq        INTEGER NOT NULL CHECK (source_seq >= 0),
  target_seq        INTEGER NOT NULL CHECK (target_seq >= 0),
  created_at        INTEGER NOT NULL,
  created_by        TEXT NOT NULL,
  CHECK (source_branch_id != target_branch_id)
)`);
    sql.exec("CREATE INDEX IF NOT EXISTS idx_merges_pair ON merges(target_branch_id, source_branch_id)");
  },
};

/** Every migration, oldest first. Version 1 is the schema released before versioning. */
export const MIGRATIONS: readonly Migration[] = [migration2, migration3, migration4];

/* ==================== Runner ==================== */

function readVersion(sql: SqlAdapter): number {
  const row = sql.first<{ value: string }>("SELECT value FROM workspace_meta WHERE key = ?", VERSION_KEY);
  if (row) {
    const v = Number(row.value);
    if (!Number.isInteger(v) || v < 1) {
      throw new SchemaMigrationError(`workspace_meta.${VERSION_KEY} holds '${row.value}', not a version number`, 0, null);
    }
    return v;
  }
  // No version recorded: an empty database, or one created before versioning (version 1).
  const legacy = sql.first<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'branches'",
  );
  return legacy ? 1 : 0;
}

function writeVersion(sql: SqlAdapter, version: number): void {
  sql.run("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)", VERSION_KEY, String(version));
}

/** Version recorded in a workspace database (0 for an empty one). */
export function schemaVersionOf(sql: SqlAdapter): number {
  sql.exec("CREATE TABLE IF NOT EXISTS workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  return readVersion(sql);
}

/**
 * Bring a workspace database to SCHEMA_VERSION. Safe to call on every start: a database that
 * is already current costs two small reads.
 */
export function migrateSchema(sql: SqlAdapter, migrations: readonly Migration[] = MIGRATIONS): MigrationReport {
  const target = migrations.length ? migrations[migrations.length - 1]!.version : 1;
  const from = schemaVersionOf(sql);
  const report: MigrationReport = { from, to: from, applied: [], droppedOrphans: {} };

  if (from > target) {
    throw new SchemaMigrationError(
      `workspace database is at schema version ${from}, newer than this build of Cloud MCPFS (${target}); upgrade the code instead`,
      from,
      null,
    );
  }

  if (from === 0) {
    sql.transaction(() => {
      sql.exec(MCPFS_SCHEMA_SQL);
      writeVersion(sql, target);
    });
    report.to = target;
    return report;
  }

  for (const m of migrations) {
    if (m.version <= report.to) continue;
    if (m.version !== report.to + 1) {
      throw new SchemaMigrationError(`no migration from version ${report.to} to ${m.version}`, from, m.version);
    }
    const droppedOrphans: Record<string, number> = {};
    try {
      sql.transaction(() => {
        m.up({ sql, droppedOrphans });
        writeVersion(sql, m.version);
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new SchemaMigrationError(
        `schema migration ${m.name} failed and was rolled back; the database is still at version ${report.to}: ${detail}`,
        from,
        m.version,
        err,
      );
    }
    for (const [t, n] of Object.entries(droppedOrphans)) {
      report.droppedOrphans[t] = (report.droppedOrphans[t] ?? 0) + n;
    }
    report.applied.push(m.name);
    report.to = m.version;
  }
  return report;
}
