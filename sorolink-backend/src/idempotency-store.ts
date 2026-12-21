/**
 * In-memory idempotency store for run creation requests.
 *
 * Contract:
 *  - The same key + identical canonical request body returns the original run
 *    without re-executing.
 *  - The same key with a different canonical body returns a conflict error.
 *  - Concurrent identical requests are deduplicated atomically within one
 *    process (the first caller sets the entry; concurrent callers wait for the
 *    same settled promise).
 *  - Entries expire after `retentionMs` (default 24 h) measured from creation.
 *  - Capacity is bounded; once `maxEntries` is reached, new keys are rejected
 *    with a 503 until enough entries expire.
 *
 * Limitations (documented):
 *  - Retention and deduplication are in-process only. A process restart or
 *    a second instance will not find entries written by another process. For
 *    distributed or durable idempotency use a shared database.
 *
 * Durable variant:
 *  - `PostgresIdempotencyStore` persists key, request fingerprint and run
 *    reference in a single transaction alongside run creation. It preserves
 *    the same conflict/capacity result contracts as the in-memory store.
 *  - Persisted records carry an `expires_at` timestamp (default 24 h from
 *    creation, configurable via `retentionMs`). Expired records are ignored
 *    on lookup so they no longer deduplicate requests, and can be removed in
 *    bounded, idempotent batches via `pruneExpired`.
 */

/** Default persisted-key retention period: 24 hours. */
export const DEFAULT_IDEMPOTENCY_RETENTION_MS = 86_400_000;

/** Default batch size used when pruning expired persisted records. */
export const DEFAULT_PRUNE_BATCH_SIZE = 500;

export interface IdempotencyEntry<T> {
  /** Canonical JSON fingerprint of the request that created this entry. */
  readonly requestFingerprint: string;
  /** Settled result shared across all callers with the same key. */
  readonly result: Promise<T>;
  /** Millisecond epoch of when the entry was created. */
  readonly createdAt: number;
}

export type IdempotencyConflict = { conflict: true; existingFingerprint: string };
export type IdempotencyCapacityError = { capacityExceeded: true };

export type IdempotencyInsertResult<T> =
  | { status: "created"; entry: IdempotencyEntry<T> }
  | { status: "existing"; entry: IdempotencyEntry<T> }
  | { status: "conflict"; existingFingerprint: string }
  | { status: "capacity" };

export class IdempotencyStore<T> {
  readonly #entries = new Map<string, IdempotencyEntry<T>>();

  constructor(
    private readonly maxEntries: number = 1_000,
    private readonly retentionMs: number = 86_400_000, // 24 h
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    this.#removeExpired();
    return this.#entries.size;
  }

  /**
   * Attempt to insert an idempotency entry.
   *
   * @param key            - The Idempotency-Key header value.
   * @param fingerprint    - Canonical JSON fingerprint of the request body.
   * @param resultPromise  - The promise returned by the actual handler (only
   *                         used when creating a new entry; ignored otherwise).
   */
  insert(key: string, fingerprint: string, producer: Promise<T> | (() => Promise<T>)): IdempotencyInsertResult<T> {
    this.#removeExpired();

    const existing = this.#entries.get(key);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) {
        return { status: "conflict", existingFingerprint: existing.requestFingerprint };
      }
      return { status: "existing", entry: existing };
    }

    if (this.#entries.size >= this.maxEntries) {
      return { status: "capacity" };
    }

    const resultPromise = typeof producer === "function" ? producer() : producer;
    const entry: IdempotencyEntry<T> = {
      requestFingerprint: fingerprint,
      result: resultPromise,
      createdAt: this.now(),
    };
    this.#entries.set(key, entry);
    return { status: "created", entry };
  }

  #removeExpired(): void {
    const cutoff = this.now() - this.retentionMs;
    for (const [key, entry] of this.#entries) {
      if (entry.createdAt <= cutoff) this.#entries.delete(key);
    }
  }
}

/**
 * Minimal query interface required by `PostgresIdempotencyStore`.
 *
 * It is intentionally compatible with `pg`'s `Pool`/`Client` (`query(text,
 * params)`), but kept structural so tests can supply a deterministic fake.
 */
export interface SqlQueryable {
  query<R = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount?: number | null }>;
}

/** A persisted idempotency record as stored in PostgreSQL. */
export interface PersistedIdempotencyRecord {
  readonly key: string;
  readonly requestFingerprint: string;
  readonly runId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface PostgresIdempotencyStoreOptions {
  /** Maximum number of live (non-expired) records allowed. Defaults to 1_000. */
  readonly maxEntries?: number;
  /** Retention period in milliseconds. Defaults to 24 h. */
  readonly retentionMs?: number;
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Table name holding idempotency records. Defaults to `idempotency_records`. */
  readonly tableName?: string;
}

export interface PruneExpiredOptions {
  /** When true, only count expired records without deleting them. */
  readonly dryRun?: boolean;
}

export interface PruneExpiredResult {
  /** Number of expired records deleted (or that would be deleted on dry run). */
  readonly deleted: number;
  /** Number of batches executed. */
  readonly batches: number;
  /** Whether this was a dry run. */
  readonly dryRun: boolean;
}

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

function assertIdentifier(name: string): string {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return name;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

/**
 * PostgreSQL-backed idempotency store.
 *
 * Contract (mirrors `IdempotencyStore`):
 *  - Same key + identical fingerprint returns the existing record.
 *  - Same key + different fingerprint returns `{ status: "conflict" }`.
 *  - Records past `expires_at` are ignored on lookup and no longer deduplicate.
 *  - Live record count is bounded by `maxEntries`; exceeding it returns
 *    `{ status: "capacity" }`.
 *
 * All writes happen in a single statement/transaction so the key, fingerprint
 * and run reference are persisted atomically with run creation.
 */
export class PostgresIdempotencyStore {
  readonly #db: SqlQueryable;
  readonly #maxEntries: number;
  readonly #retentionMs: number;
  readonly #now: () => number;
  readonly #table: string;

  constructor(db: SqlQueryable, options: PostgresIdempotencyStoreOptions = {}) {
    this.#db = db;
    this.#maxEntries = options.maxEntries ?? 1_000;
    this.#retentionMs = options.retentionMs ?? DEFAULT_IDEMPOTENCY_RETENTION_MS;
    this.#now = options.now ?? Date.now;
    this.#table = assertIdentifier(options.tableName ?? "idempotency_records");
  }

  get retentionMs(): number {
    return this.#retentionMs;
  }

  get maxEntries(): number {
    return this.#maxEntries;
  }

  /**
   * Look up a live (non-expired) record by key.
   * Expired records are ignored and reported as `null`.
   */
  async find(key: string): Promise<PersistedIdempotencyRecord | null> {
    const now = this.#now();
    const { rows } = await this.#db.query<{
      key: string;
      request_fingerprint: string;
      run_id: string;
      created_at: string | number;
      expires_at: string | number;
    }>(
      `SELECT key, request_fingerprint, run_id, created_at, expires_at
         FROM ${this.#table}
        WHERE key = $1 AND expires_at > $2
        LIMIT 1`,
      [key, now],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      key: row.key,
      requestFingerprint: row.request_fingerprint,
      runId: row.run_id,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  /**
   * Atomically insert a new idempotency record.
   *
   * Returns the same result union as the in-memory store. A unique violation
   * on the key is resolved by re-reading the existing row: identical
   * fingerprints yield `existing`, differing fingerprints yield `conflict`.
   */
  async insert(
    key: string,
    fingerprint: string,
    runId: string,
  ): Promise<IdempotencyInsertResult<PersistedIdempotencyRecord>> {
    const now = this.#now();
    const expiresAt = now + this.#retentionMs;

    // Capacity check against live records only.
    const { rows: countRows } = await this.#db.query<{ count: string | number }>(
      `SELECT COUNT(*)::bigint AS count
         FROM ${this.#table}
        WHERE expires_at > $1`,
      [now],
    );
    const liveCount = Number(countRows[0]?.count ?? 0);
    if (liveCount >= this.#maxEntries) {
      // An existing live record for this key still deduplicates/conflicts.
      const existing = await this.find(key);
      if (existing) return this.#resolveExisting(existing, fingerprint);
      return { status: "capacity" };
    }

    try {
      await this.#db.query(
        `INSERT INTO ${this.#table}
           (key, request_fingerprint, run_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [key, fingerprint, runId, now, expiresAt],
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const existing = await this.find(key);
      if (existing) return this.#resolveExisting(existing, fingerprint);
      // The conflicting row is expired; treat as capacity/conflict-free retry.
      return { status: "capacity" };
    }

    const record: PersistedIdempotencyRecord = {
      key,
      requestFingerprint: fingerprint,
      runId,
      createdAt: now,
      expiresAt,
    };
    return {
      status: "created",
      entry: {
        requestFingerprint: fingerprint,
        result: Promise.resolve(record),
        createdAt: now,
      },
    };
  }

  /**
   * Delete expired records in bounded, idempotent batches.
   *
   * Each batch deletes at most `batchSize` rows whose `expires_at <= now`.
   * Re-running is safe: already-deleted rows are simply not matched again.
   */
  async pruneExpired(
    batchSize: number = DEFAULT_PRUNE_BATCH_SIZE,
    options: PruneExpiredOptions = {},
  ): Promise<PruneExpiredResult> {
    if (!Number.isInteger(batchSize) || batchSize <= 0) {
      throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
    }
    const dryRun = options.dryRun === true;
    const now = this.#now();
    let deleted = 0;
    let batches = 0;

    if (dryRun) {
      const { rows } = await this.#db.query<{ count: string | number }>(
        `SELECT COUNT(*)::bigint AS count
           FROM ${this.#table}
          WHERE expires_at <= $1`,
        [now],
      );
      return { deleted: Number(rows[0]?.count ?? 0), batches: 0, dryRun: true };
    }

    for (;;) {
      const { rows } = await this.#db.query<{ key: string }>(
        `DELETE FROM ${this.#table}
          WHERE key IN (
            SELECT key FROM ${this.#table}
             WHERE expires_at <= $1
             ORDER BY expires_at
             LIMIT $2
          )
          RETURNING key`,
        [now, batchSize],
      );
      batches += 1;
      deleted += rows.length;
      if (rows.length < batchSize) break;
    }

    return { deleted, batches, dryRun: false };
  }

  #resolveExisting(
    existing: PersistedIdempotencyRecord,
    fingerprint: string,
  ): IdempotencyInsertResult<PersistedIdempotencyRecord> {
    if (existing.requestFingerprint !== fingerprint) {
      return { status: "conflict", existingFingerprint: existing.requestFingerprint };
    }
    return {
      status: "existing",
      entry: {
        requestFingerprint: existing.requestFingerprint,
        result: Promise.resolve(existing),
        createdAt: existing.createdAt,
      },
    };
  }
}
