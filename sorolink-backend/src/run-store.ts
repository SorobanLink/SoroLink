import { randomUUID } from "node:crypto";
import type { RunReport, RunStatus } from "./domain.js";
import { OptimisticConcurrencyError, RunCapacityError } from "./errors.js";
import type { PoolClient, QueryResultRow } from "pg";
import type { Database } from "./database.js";

/** Issue #41: one page of runs, newest first. */
export interface RunPage {
  items: RunReport[];
  hasMore: boolean;
  /** Issue #233: opaque cursor for the next page, present only when `hasMore` is true. */
  nextCursor?: string;
}

/** Issues #145, #230-#232: optional filters applied before pagination. */
export interface RunListFilter {
  status?: RunReport["status"];
  scenarioId?: string;
  /** Inclusive lower bound on `createdAt` (ISO-8601 UTC). */
  createdFrom?: string;
  /** Exclusive upper bound on `createdAt` (ISO-8601 UTC). */
  createdTo?: string;
  /** Issue #145: only runs tagged with this exact tag. */
  tag?: string;
}

export interface RunListOptions {
  filter?: RunListFilter;
  /** Issue #233: opaque cursor returned by a previous page. */
  cursor?: string;
}

export interface RunStore {
  create(run: RunReport): void | Promise<void>;
  get(id: string): RunReport | undefined | Promise<RunReport | undefined>;
  update(id: string, update: Partial<RunReport>): RunReport | Promise<RunReport>;
  /** Issue #41: list retained runs newest first (createdAt desc, id desc). */
  list(limit: number, offset: number, options?: RunListOptions): RunPage | Promise<RunPage>;
}

/** Issue #233: opaque cursor encoding the last seen (createdAt, id) position. */
export interface RunCursor {
  createdAt: string;
  id: string;
}

export function encodeRunCursor(cursor: RunCursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id }), "utf8").toString("base64url");
}

export function decodeRunCursor(value: string): RunCursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { c?: unknown; i?: unknown };
    if (typeof parsed.c !== "string" || typeof parsed.i !== "string") return undefined;
    if (!Number.isFinite(Date.parse(parsed.c))) return undefined;
    return { createdAt: parsed.c, id: parsed.i };
  } catch {
    return undefined;
  }
}

function matchesFilter(run: RunReport, filter: RunListFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.status && run.status !== filter.status) return false;
  if (filter.scenarioId && run.scenarioId !== filter.scenarioId) return false;
  if (filter.tag && !(run.tags ?? []).includes(filter.tag)) return false;
  const created = Date.parse(run.createdAt);
  if (filter.createdFrom && !(created >= Date.parse(filter.createdFrom))) return false;
  if (filter.createdTo && !(created < Date.parse(filter.createdTo))) return false;
  return true;
}

function isAfterCursor(run: RunReport, cursor: RunCursor): boolean {
  const byCreated = Date.parse(run.createdAt) - Date.parse(cursor.createdAt);
  if (byCreated !== 0) return byCreated < 0;
  return run.id.localeCompare(cursor.id) < 0;
}

/** A row's place in the export's stable (created_at, run_id) ordering. */
export interface RunExportPosition {
  /** Database timestamp text, kept verbatim so no precision is lost. */
  createdAt: string;
  runId: string;
}

export interface RunExportOptions {
  batchSize?: number;
  /** Only export runs whose status matches when their batch is read. */
  status?: RunStatus;
  /** Resume strictly after this row. */
  after?: RunExportPosition;
}

export interface RunExportRow {
  runId: string;
  scenarioId: string;
  status: RunReport["status"];
  createdAt: string;
  completedAt?: string;
  durationMs: number;
  report: RunReport;
  position: RunExportPosition;
}

/**
 * Issue #252: deterministic helper for run-service to detect optimistic
 * concurrency conflicts during finalization without string matching.
 */
export function isOptimisticConcurrencyError(error: unknown): error is OptimisticConcurrencyError {
  return error instanceof OptimisticConcurrencyError;
}

export class InMemoryRunStore implements RunStore {
  readonly #runs = new Map<string, RunReport>();

  constructor(
    private readonly maxEntries = 500,
    private readonly retentionMs = 3_600_000,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    this.removeExpired();
    return this.#runs.size;
  }

  create(run: RunReport): void {
    this.removeExpired();
    while (this.#runs.size >= this.maxEntries) {
      const oldestTerminal = this.oldestTerminalRun();
      if (!oldestTerminal) throw new RunCapacityError("The run store is full with active runs. Try again later.");
      this.#runs.delete(oldestTerminal);
    }
    this.#runs.set(run.id, structuredClone(run));
  }

  get(id: string): RunReport | undefined {
    this.removeExpired();
    const run = this.#runs.get(id);
    return run ? structuredClone(run) : undefined;
  }

  update(id: string, update: Partial<RunReport>): RunReport {
    this.removeExpired();
    const current = this.#runs.get(id);
    if (!current) throw new Error(`Run ${id} does not exist`);
    const updated = { ...current, ...structuredClone(update) };
    this.#runs.set(id, updated);
    return structuredClone(updated);
  }

  list(limit: number, offset: number, options: RunListOptions = {}): RunPage {
    this.removeExpired();
    const cursor = options.cursor ? decodeRunCursor(options.cursor) : undefined;
    const sorted = [...this.#runs.values()]
      .filter((run) => matchesFilter(run, options.filter))
      .filter((run) => !cursor || isAfterCursor(run, cursor))
      .sort((a, b) => {
        const byCreated = Date.parse(b.createdAt) - Date.parse(a.createdAt);
        return byCreated !== 0 ? byCreated : b.id.localeCompare(a.id);
      });
    const start = cursor ? 0 : offset;
    const page = sorted.slice(start, start + limit);
    const hasMore = start + page.length < sorted.length;
    const last = page[page.length - 1];
    return {
      items: page.map((run) => structuredClone(run)),
      hasMore,
      ...(hasMore && last && { nextCursor: encodeRunCursor({ createdAt: last.createdAt, id: last.id }) }),
    };
  }

  private removeExpired(): void {
    const cutoff = this.now() - this.retentionMs;
    for (const [id, run] of this.#runs) {
      const terminalAt = run.completedAt ? Date.parse(run.completedAt) : Number.NaN;
      if (isTerminal(run) && Number.isFinite(terminalAt) && terminalAt <= cutoff) this.#runs.delete(id);
    }
  }

  private oldestTerminalRun(): string | undefined {
    let oldestId: string | undefined;
    let oldestCompletedAt = Number.POSITIVE_INFINITY;
    for (const [id, run] of this.#runs) {
      if (!isTerminal(run)) continue;
      const completedAt = run.completedAt ? Date.parse(run.completedAt) : Number.NaN;
      const timestamp = Number.isFinite(completedAt) ? completedAt : Number.NEGATIVE_INFINITY;
      if (timestamp < oldestCompletedAt) {
        oldestId = id;
        oldestCompletedAt = timestamp;
      }
    }
    return oldestId;
  }
}

interface PersistedRunRow extends QueryResultRow {
  run_id: string;
  scenario_id: string;
  scenario_version: string;
  scenario_schema_version: 1;
  scenario_content_hash: string;
  network: "testnet";
  status: RunReport["status"];
  version: number;
  created_at: Date | string;
  completed_at: Date | string | null;
  steps: RunReport["steps"];
  assertions: RunReport["assertions"];
  summary: RunReport["summary"];
  error: RunReport["error"] | null;
  duration_ms: number | string | null;
  tags: string[] | null;
  created_at_cursor: string;
}

export class PostgresRunStore implements RunStore {
  readonly #versions = new Map<string, number>();

  constructor(
    private readonly database: Database,
    private readonly retentionMs = 3_600_000,
  ) {}

  async create(run: RunReport): Promise<void> {
    const safeRun = sanitizeRunReport(run);
    await this.database.query(
      `INSERT INTO runs (
        id, run_id, scenario_id, scenario_version, scenario_schema_version,
        scenario_content_hash, scenario_version_id, network, status, created_at,
        completed_at, duration_ms, steps, assertions, summary, error, tags
      ) VALUES ($1, $1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb)`,
      runValues(safeRun),
    );
  }

  /**
   * Issue #234: persist a run together with its idempotency record in a single
   * transaction so a retry after a restart or on another replica can be
   * deduplicated from durable state. The idempotency insert runs inside the
   * same transaction as the run insert; if it fails (e.g. a unique-key
   * conflict) the run insert is rolled back and the error propagates with its
   * existing contract.
   */
  async createWithIdempotency(
    run: RunReport,
    record: { key: string; requestFingerprint: string },
  ): Promise<void> {
    const safeRun = sanitizeRunReport(run);
    await this.database.transaction(async (client) => {
      await client.query(
        `INSERT INTO runs (
          id, run_id, scenario_id, scenario_version, scenario_schema_version,
          scenario_content_hash, scenario_version_id, network, status, created_at,
          completed_at, duration_ms, steps, assertions, summary, error
        ) VALUES ($1, $1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb)`,
        runValues(safeRun),
      );
      await client.query(
        `INSERT INTO idempotency_records (idempotency_key, request_fingerprint, run_id)
         VALUES ($1, $2, $3)`,
        [record.key, record.requestFingerprint, safeRun.id],
      );
    });
  }

  async get(id: string): Promise<RunReport | undefined> {
    const result = await this.database.query<PersistedRunRow>(
      `SELECT run_id, scenario_id, scenario_version, scenario_schema_version,
        scenario_content_hash, network, status, version, created_at, completed_at,
        steps, assertions, summary, error, tags
      FROM runs
      WHERE run_id = $1
        AND scenario_id IS NOT NULL
        AND (completed_at IS NULL OR completed_at > clock_timestamp() - ($2 * interval '1 millisecond'))`,
      [id, this.retentionMs],
    );
    const row = result.rows[0];
    if (row) this.#versions.set(id, row.version);
    return row ? reportFromRow(row) : undefined;
  }

  async list(limit: number, offset: number, options: RunListOptions = {}): Promise<RunPage> {
    // Issue #250: keep the history query on the documented bounded filter
    // (retention predicate + newest-first (created_at, run_id) ordering) so the
    // planner can use the run-history index instead of scanning the table.
    const filter = options.filter;
    const cursor = options.cursor ? decodeRunCursor(options.cursor) : undefined;
    const params: unknown[] = [limit + 1, cursor ? 0 : offset, this.retentionMs];
    const conditions = [
      "scenario_id IS NOT NULL",
      "(completed_at IS NULL OR completed_at > clock_timestamp() - ($3 * interval '1 millisecond'))",
    ];
    if (filter?.status) {
      params.push(filter.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filter?.scenarioId) {
      params.push(filter.scenarioId);
      conditions.push(`scenario_id = $${params.length}`);
    }
    if (filter?.createdFrom) {
      params.push(filter.createdFrom);
      conditions.push(`created_at >= $${params.length}::timestamptz`);
    }
    if (filter?.createdTo) {
      params.push(filter.createdTo);
      conditions.push(`created_at < $${params.length}::timestamptz`);
    }
    // Issue #145: tag filter (runs tagged with this exact tag).
    if (filter?.tag) {
      params.push(filter.tag);
      conditions.push(`COALESCE(tags, '[]'::jsonb) @> jsonb_build_array($${params.length}::text)`);
    }
    if (cursor) {
      params.push(cursor.createdAt);
      const createdParam = params.length;
      params.push(cursor.id);
      const idParam = params.length;
      conditions.push(`(created_at, run_id) < ($${createdParam}::timestamptz, $${idParam}::uuid)`);
    }
    const result = await this.database.query<PersistedRunRow>(
      `SELECT run_id, scenario_id, scenario_version, scenario_schema_version,
        scenario_content_hash, network, status, version, created_at, completed_at,
        steps, assertions, summary, error, tags
      FROM runs
      WHERE ${conditions.join("\n        AND ")}
      ORDER BY created_at DESC, run_id DESC
      LIMIT $1 OFFSET $2`,
      params,
    );
    const rows = result.rows.slice(0, limit);
    const hasMore = result.rows.length > limit;
    const last = rows[rows.length - 1];
    return {
      items: rows.map(reportFromRow),
      hasMore,
      ...(hasMore && last && { nextCursor: encodeRunCursor({ createdAt: new Date(last.created_at).toISOString(), id: last.run_id }) }),
    };
  }

  async update(id: string, update: Partial<RunReport>): Promise<RunReport> {
    // Capture the version observed by the caller's preceding `get()` before this
    // update's own `get()` refreshes the cache. The conditional UPDATE below
    // rejects the write if another writer changed the version in between.
    const expectedVersion = this.#versions.get(id) ?? 0;
    const current = await this.get(id);
    if (!current) throw new Error(`Run ${id} does not exist`);
    const updated = sanitizeRunReport({ ...current, ...structuredClone(update) });
    const result = await this.database.query(
      `UPDATE runs SET
        scenario_id = $3,
        scenario_version = $4,
        scenario_schema_version = $5,
        scenario_content_hash = $6,
        network = $7,
        status = $8,
        created_at = $9,
        completed_at = $10,
        duration_ms = $11,
        steps = $12::jsonb,
        assertions = $13::jsonb,
        summary = $14::jsonb,
        error = $15::jsonb,
        tags = $16::jsonb,
        version = version + 1
      WHERE run_id = $1
        AND version = $2
        AND (completed_at IS NULL OR completed_at > clock_timestamp() - ($17 * interval '1 millisecond'))`,
      [id, expectedVersion, ...runValues(updated).slice(1), this.retentionMs],
    );
    if (result.rowCount !== 1) {
      // Issue #252: distinguish a stale-writer version conflict from a missing
      // or expired run. On conflict we must NOT touch the cached version and
      // must NOT return the stale merged object, so the newest persisted
      // evidence is preserved. The caller can re-read via `get()` to observe it.
      const existing = await this.database.query<{ version: number }>(
        `SELECT version FROM runs
         WHERE run_id = $1
           AND scenario_id IS NOT NULL
           AND (completed_at IS NULL OR completed_at > clock_timestamp() - ($2 * interval '1 millisecond'))`,
        [id, this.retentionMs],
      );
      const row = existing.rows[0];
      if (!row) throw new Error(`Run ${id} does not exist`);
      if (row.version !== expectedVersion) {
        this.#versions.set(id, row.version);
        throw new OptimisticConcurrencyError(id);
      }
      throw new OptimisticConcurrencyError(id);
    }
    this.#versions.set(id, expectedVersion + 1);
    return structuredClone(updated);
  }

  async *exportRows(options: RunExportOptions = {}): AsyncGenerator<RunExportRow> {
    const pageSize = Math.max(1, Math.min(5_000, Math.trunc(options.batchSize ?? 500)));
    let last = options.after;
    for (;;) {
      const result = await this.database.query<PersistedRunRow>(
        `SELECT run_id, scenario_id, scenario_version, scenario_schema_version,
          scenario_content_hash, network, status, version, created_at, completed_at,
          duration_ms, steps, assertions, summary, error, tags,
          created_at::text AS created_at_cursor
        FROM runs
        WHERE scenario_id IS NOT NULL
          AND (completed_at IS NULL OR completed_at > clock_timestamp() - ($1 * interval '1 millisecond'))
          AND (($2::timestamptz IS NULL) OR (created_at, run_id) > ($2::timestamptz, $3::uuid))
          AND ($5::text IS NULL OR status = $5::text)
        ORDER BY created_at ASC, run_id ASC
        LIMIT $4`,
        [this.retentionMs, last?.createdAt ?? null, last?.runId ?? null, pageSize, options.status ?? null],
      );
      if (result.rows.length === 0) return;
      for (const row of result.rows) {
        const report = reportFromRow(row);
        const durationMs = Number(row.duration_ms ?? report.summary.totalDurationMs ?? 0);
        const position: RunExportPosition = { createdAt: row.created_at_cursor, runId: row.run_id };
        last = position;
        yield {
          runId: report.id,
          scenarioId: report.scenarioId,
          status: report.status,
          createdAt: report.createdAt,
          ...(report.completedAt && { completedAt: report.completedAt }),
          durationMs,
          report,
          position,
        };
      }
      if (result.rows.length < pageSize) return;
    }
  }

  /**
   * Physically deletes expired terminal runs in bounded batches (issue #160).
   *
   * Reads already hide reports past `retentionMs`; this operator-invoked method
   * removes the rows for real. Deletion goes through the database's audited
   * cleanup guard (`guard_run_cleanup`, migration 001): every batch runs in its
   * own transaction as the `sorolink_maintenance` role with transaction-local
   * `sorolink.cleanup_mode=on` and a fresh `sorolink.cleanup_id`, and writes a
   * `cleanup_audit` row per deleted run before the DELETE executes. The guard
   * additionally enforces a hard 30-day floor, so a run is deleted only when it
   * is terminal (`passed`/`failed`), beyond the configured retention cutoff,
   * AND older than that database-enforced floor; younger rows stay hidden by
   * reads until they age past it.
   *
   * Each batch commits atomically and the loop stops at the first failing
   * batch, so previously committed batches stay deleted and a partial failure
   * never loses auditability — rerunning the prune is idempotent and simply
   * finds fewer (or no) eligible rows. `dryRun` reports the eligible count
   * without deleting anything.
   */
  async pruneExpired(batchSize = 100, options: { dryRun?: boolean } = {}): Promise<number> {
    const limit = Math.max(1, Math.trunc(batchSize));
    if (options.dryRun) {
      const result = await this.database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM runs WHERE ${expiredRunPredicate}`,
        [this.retentionMs],
      );
      return Number(result.rows[0]?.count ?? 0);
    }

    let totalDeleted = 0;
    for (;;) {
      const deleted = await this.database.transaction(async (client) => {
        await client.query("SET LOCAL ROLE sorolink_maintenance");
        await client.query("SET LOCAL sorolink.cleanup_mode = 'on'");
        const cleanupId = randomUUID();
        await client.query("SELECT set_config('sorolink.cleanup_id', $1, true)", [cleanupId]);
        const runIds = await selectExpiredRunIds(client, expiredRunPredicate, this.retentionMs, limit);
        if (runIds.length === 0) return 0;
        await client.query(
          `INSERT INTO cleanup_audit(cleanup_id, action, target_table, target_id, reason)
           SELECT $1, 'delete_run', 'runs', run_id, 'expired run retention prune'
           FROM unnest($2::uuid[]) AS targets(run_id)`,
          [cleanupId, runIds],
        );
        const result = await client.query("DELETE FROM runs WHERE run_id = ANY($1::uuid[])", [runIds]);
        return result.rowCount ?? 0;
      });
      totalDeleted += deleted;
      if (deleted < limit) break;
    }
    return totalDeleted;
  }
}

/**
 * Eligibility predicate shared by the dry-run count and the batch selection:
 * terminal status, a known completion time, beyond the configured retention
 * cutoff, and past the `guard_run_cleanup` 30-day floor (migration 001), which
 * would otherwise reject the DELETE mid-transaction.
 */
const expiredRunPredicate = `status IN ('passed', 'failed', 'cancelled')
      AND completed_at IS NOT NULL
      AND completed_at <= clock_timestamp() - ($1 * interval '1 millisecond')
      AND completed_at < clock_timestamp() - interval '30 days'`;

async function selectExpiredRunIds(client: PoolClient, predicate: string, retentionMs: number, limit: number): Promise<string[]> {
  const result = await client.query<{ run_id: string }>(
    `SELECT run_id FROM runs WHERE ${predicate} ORDER BY completed_at LIMIT $2`,
    [retentionMs, limit],
  );
  return result.rows.map((row) => row.run_id);
}

function runValues(run: RunReport): unknown[] {
  return [
    run.id,
    run.scenarioId,
    run.scenarioVersion,
    run.scenarioSchemaVersion,
    run.scenarioContentHash,
    run.network,
    run.status,
    run.createdAt,
    run.completedAt ?? null,
    run.completedAt ? Math.max(0, Date.parse(run.completedAt) - Date.parse(run.createdAt)) : null,
    JSON.stringify(run.steps),
    JSON.stringify(run.assertions),
    JSON.stringify(run.summary),
    JSON.stringify(run.error ?? null),
    JSON.stringify(run.tags ?? []),
  ];
}

/**
 * Issue #253: reconstruct every public RunReport field from a persisted row,
 * tolerating legacy shapes (missing optional fields, null error, stringified
 * JSONB, or absent summary/assertions) so JSONB round trips never lose data.
 */
function reportFromRow(row: PersistedRunRow): RunReport {
  const steps = normalizeJsonArray<RunReport["steps"][number]>(row.steps);
  const assertions = normalizeJsonArray<RunReport["assertions"][number]>(row.assertions);
  const summary = normalizeJsonObject<RunReport["summary"]>(row.summary);
  const error = normalizeJsonObject<RunReport["error"]>(row.error);
  return sanitizeRunReport({
    id: row.run_id,
    scenarioId: row.scenario_id,
    scenarioVersion: row.scenario_version,
    scenarioSchemaVersion: row.scenario_schema_version,
    scenarioContentHash: row.scenario_content_hash,
    network: row.network,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.completed_at && { completedAt: new Date(row.completed_at).toISOString() }),
    steps,
    assertions,
    summary,
    ...(error && { error }),
    ...(row.tags && row.tags.length > 0 && { tags: row.tags }),
  });
}

function normalizeJsonArray<T>(value: unknown): T[] {
  const parsed = typeof value === "string" ? safeJsonParse(value) : value;
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

function normalizeJsonObject<T>(value: unknown): T | undefined {
  const parsed = typeof value === "string" ? safeJsonParse(value) : value;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as T;
  return undefined;
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function sanitizeRunReport(run: RunReport): RunReport {
  return {
    ...run,
    id: redactAccountMaterial(run.id),
    scenarioId: redactAccountMaterial(run.scenarioId),
    scenarioContentHash: redactAccountMaterial(run.scenarioContentHash),
    ...(run.tags && run.tags.length > 0 && { tags: run.tags.map(redactAccountMaterial) }),
    steps: run.steps.map((step) => ({
      id: redactAccountMaterial(step.id),
      type: redactAccountMaterial(step.type),
      status: step.status,
      ...(step.transactionHash && { transactionHash: redactAccountMaterial(step.transactionHash) }),
      ...(step.ledger !== undefined && { ledger: step.ledger }),
      ...(step.stellarTransactionCode && { stellarTransactionCode: redactAccountMaterial(step.stellarTransactionCode) }),
      ...(step.stellarOperationCodes && { stellarOperationCodes: step.stellarOperationCodes.map(redactAccountMaterial) }),
      message: redactAccountMaterial(step.message),
      // Issue #32: persisted reports must round-trip the non-secret evidence the
      // API already returns, including step timing and fee evidence.
      ...(step.feeCharged !== undefined && { feeCharged: redactAccountMaterial(step.feeCharged) }),
      ...(step.startedAt !== undefined && { startedAt: redactAccountMaterial(step.startedAt) }),
      ...(step.completedAt !== undefined && { completedAt: redactAccountMaterial(step.completedAt) }),
      ...(typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0 && { durationMs: step.durationMs }),
    })),
    assertions: run.assertions.map((assertion) => ({
      type: assertion.type,
      status: assertion.status,
      expected: sanitizeAssertionValue(assertion.expected),
      actual: sanitizeAssertionValue(assertion.actual),
      message: redactAccountMaterial(assertion.message),
    })),
    ...(run.error && {
      error: {
        code: redactAccountMaterial(run.error.code),
        message: redactAccountMaterial(run.error.message),
        category: run.error.category,
        retryable: run.error.retryable,
        ...(run.error.failedStepId && { failedStepId: redactAccountMaterial(run.error.failedStepId) }),
        ...(run.error.stellarTransactionCode && { stellarTransactionCode: redactAccountMaterial(run.error.stellarTransactionCode) }),
        ...(run.error.stellarOperationCodes && { stellarOperationCodes: run.error.stellarOperationCodes.map(redactAccountMaterial) }),
        ...(run.error.horizonStatus !== undefined && { horizonStatus: run.error.horizonStatus }),
      },
    }),
  };
}

function sanitizeAssertionValue(value: RunReport["assertions"][number]["expected"]): typeof value {
  if (typeof value === "string") return redactAccountMaterial(value);
  if (Array.isArray(value)) return value.map(sanitizeUnknownAssertionValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !isSensitiveReportKey(key))
      .map(([key, item]) => [redactAccountMaterial(key), sanitizeUnknownAssertionValue(item)]));
  }
  return value;
}

function sanitizeUnknownAssertionValue(value: unknown): unknown {
  if (typeof value === "string") return redactAccountMaterial(value);
  if (Array.isArray(value)) return value.map(sanitizeUnknownAssertionValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !isSensitiveReportKey(key))
      .map(([key, item]) => [redactAccountMaterial(key), sanitizeUnknownAssertionValue(item)]));
  }
  return value;
}

function isSensitiveReportKey(key: string): boolean {
  return /^(?:secret|secretseed|seed|secretkey|accountkey|publickey|privatekey|signedxdr|xdr|signedenvelope|envelope|signature|signingkey|mnemonic)$/.test(key.replace(/[_-]/g, "").toLowerCase());
}

function redactAccountMaterial(value: string): string {
  return value
    .replace(/[SG][A-Z2-7]{55}/g, "[REDACTED]")
    // Issue #253: signed transaction envelopes (base64 XDR) must never persist.
    .replace(/AAAAAg[A-Za-z0-9+/=]{20,}/g, "[REDACTED]");
}

function isTerminal(run: RunReport): boolean {
  return run.status === "passed" || run.status === "failed" || run.status === "cancelled";
}
