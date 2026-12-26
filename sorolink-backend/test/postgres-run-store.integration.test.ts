import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import EmbeddedPostgres from "embedded-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunReport } from "../src/domain.js";
import { Database, runMigrations } from "../src/database.js";
import type { AppConfig } from "../src/config.js";
import { PostgresRunStore, type RunExportPosition, type RunExportRow } from "../src/run-store.js";
import { PublishedScenarioRepository } from "../src/published-scenarios.js";
import { createScenarioRegistry } from "../src/scenarios.js";
import { buildApp } from "../src/app.js";

const port = 55_433;
const postgresAvailable = process.platform !== "win32" || existsSync("C:/Windows/System32/VCRUNTIME140.dll") ||
  existsSync("node_modules/@embedded-postgres/windows-x64/native/bin/VCRUNTIME140.dll");

(postgresAvailable ? describe.sequential : describe.skip)("PostgresRunStore", () => {
  let postgres: EmbeddedPostgres;
  let database: Database;
  let directory: string;
  let store: PostgresRunStore;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "sorolink-run-history-"));
    postgres = new EmbeddedPostgres({ databaseDir: directory, user: "postgres", password: "test-password", port, persistent: true, onLog: () => undefined, onError: () => undefined });
    await postgres.initialise();
    await postgres.start();
    database = new Database(databaseConfig(`postgres://postgres:test-password@127.0.0.1:${port}/postgres`));
    const roles = await readFile(resolve("database/bootstrap-roles.sql"), "utf8");
    await database.query(roles);
    await runMigrations(database);
    await new PublishedScenarioRepository(database).reconcile(createScenarioRegistry());
    store = new PostgresRunStore(database, 60_000);
  }, 60_000);

  afterAll(async () => {
    await database?.close();
    await postgres?.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }, 30_000);

  it("persists, reloads, and updates API-compatible reports", async () => {
    const run = report();
    await store.create(run);
    expect(await store.get(run.id)).toEqual(run);
    expect(await new PostgresRunStore(database, 60_000).get(run.id)).toEqual(run);

    const updated = await store.update(run.id, {
      status: "passed",
      completedAt: new Date().toISOString(),
      steps: [{ id: "pay", type: "payment", status: "passed", message: "Confirmed." }],
      summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 0 },
    });
    expect(updated).toMatchObject({ id: run.id, status: "passed", steps: [{ id: "pay", status: "passed" }] });
    expect(await store.get(run.id)).toEqual(updated);
  });

  it("redacts account keys and secret seeds before writing reports", async () => {
    const seed = `S${"A".repeat(55)}`;
    const accountKey = `G${"B".repeat(55)}`;
    const run = report({
      steps: [Object.assign(
        { id: "unsafe-step", type: "payment", status: "failed" as const, message: `seed=${seed} account=${accountKey}` },
        { secretSeed: seed, account_key: accountKey },
      )],
      assertions: [{
        type: "accountExists",
        status: "failed",
        expected: true,
        actual: { secretKey: seed, accountKey },
        message: `reported ${accountKey}`,
      }],
    });
    await store.create(run);

    const stored = await database.query<{ steps: string; assertions: string }>(
      "SELECT steps::text, assertions::text FROM runs WHERE run_id = $1",
      [run.id],
    );
    const serialized = `${stored.rows[0]?.steps}${stored.rows[0]?.assertions}`;
    expect(serialized).not.toContain(seed);
    expect(serialized).not.toContain(accountKey);
    expect((await store.get(run.id))?.steps[0]?.message).toContain("[REDACTED]");
  });

  it("round-trips step timing and fee evidence through PostgreSQL", async () => {
    const run = report({
      status: "passed",
      completedAt: new Date().toISOString(),
      steps: [{
        id: "pay",
        type: "payment",
        status: "passed",
        message: "Confirmed.",
        feeCharged: "100",
        startedAt: "2026-11-20T10:00:00.000Z",
        completedAt: "2026-11-20T10:00:01.234Z",
        durationMs: 1_234,
      }],
      summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 1_234 },
    });
    await store.create(run);

    const reloaded = await new PostgresRunStore(database, 60_000).get(run.id);
    expect(reloaded?.steps[0]).toEqual(run.steps[0]);
  });

  it("hides completed runs after their retention period", async () => {
    const completedAt = new Date(Date.now() - 120_000).toISOString();
    const run = report({
      status: "passed",
      createdAt: new Date(Date.now() - 180_000).toISOString(),
      completedAt,
    });
    await store.create(run);
    expect(await store.get(run.id)).toBeUndefined();
  });

  it("streams retained reports as JSON and CSV exports", async () => {
    const now = Date.now();
    const fresh = report({
      scenarioId: "export-retained",
      status: "passed",
      createdAt: new Date(now - 1_000).toISOString(),
      completedAt: new Date(now).toISOString(),
      summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 1_000 },
    });
    const expired = report({
      scenarioId: "export-expired",
      status: "passed",
      createdAt: new Date(now - 180_000).toISOString(),
      completedAt: new Date(now - 120_000).toISOString(),
    });
    await store.create(fresh);
    await store.create(expired);

    const app = buildApp({
      config: databaseConfig(`postgres://postgres:test-password@127.0.0.1:${port}/postgres`),
      ledger: { execute: async () => ({ steps: [], assertions: [] }) },
    });
    try {
      await app.ready();
      const jsonResponse = await app.inject({ method: "GET", url: "/api/v1/runs/export?format=json" });
      expect(jsonResponse.statusCode).toBe(200);
      expect(jsonResponse.headers["content-type"]).toContain("application/json");
      const jsonRuns = jsonResponse.json() as RunReport[];
      expect(jsonRuns.some((run) => run.id === fresh.id)).toBe(true);
      expect(jsonRuns.some((run) => run.id === expired.id)).toBe(false);

      const csvResponse = await app.inject({ method: "GET", url: "/api/v1/runs/export?format=csv" });
      expect(csvResponse.statusCode).toBe(200);
      expect(csvResponse.headers["content-type"]).toContain("text/csv");
      expect(csvResponse.body.split("\r\n")[0]).toBe("runId,scenarioId,status,createdAt,completedAt,durationMs");
      expect(csvResponse.body).toContain(`${fresh.id},export-retained,passed,`);
      expect(csvResponse.body).not.toContain(expired.id);
    } finally {
      await app.close();
    }
  });

  it("filters exports by status and resumes them without duplicates or omissions", async () => {
    const createdAt = new Date().toISOString();
    const scenarioId = "export-resume";
    // Identical timestamps exercise the run_id tiebreaker.
    const passed = Array.from({ length: 5 }, () => report({ scenarioId, status: "passed", createdAt, completedAt: createdAt }));
    const failed = report({ scenarioId, status: "failed", createdAt, completedAt: createdAt });
    for (const run of [...passed, failed]) await store.create(run);

    const collect = async (after?: RunExportPosition) => {
      const rows: RunExportRow[] = [];
      for await (const row of store.exportRows({ batchSize: 2, status: "passed", ...(after && { after }) })) rows.push(row);
      return rows;
    };
    const all = await collect();
    expect(all.every((row) => row.status === "passed")).toBe(true);
    const ours = all.filter((row) => row.scenarioId === scenarioId);
    expect(ours.map((row) => row.runId)).toEqual(passed.map((run) => run.id).sort());

    const resumed = await collect(ours[1]!.position);
    expect(resumed.filter((row) => row.scenarioId === scenarioId).map((row) => row.runId)).toEqual(ours.slice(2).map((row) => row.runId));
  });

  it("serves persisted run history after rebuilding the API app", async () => {
    const app = buildApp({
      config: databaseConfig(`postgres://postgres:test-password@127.0.0.1:${port}/postgres`),
      ledger: { execute: async () => ({ steps: [], assertions: [] }) },
    });
    let runId: string;
    try {
      await app.ready();
      const created = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      expect(created.statusCode).toBe(202);
      runId = created.json().id;
      let status = created.json().status;
      for (let attempt = 0; attempt < 20 && status !== "passed" && status !== "failed"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        status = (await app.inject({ method: "GET", url: `/api/v1/runs/${runId!}` })).json().status;
      }
      expect(status).toBe("passed");
    } finally {
      await app.close();
    }

    const restartedApp = buildApp({
      config: databaseConfig(`postgres://postgres:test-password@127.0.0.1:${port}/postgres`),
      ledger: { execute: async () => ({ steps: [], assertions: [] }) },
    });
    try {
      await restartedApp.ready();
      const response = await restartedApp.inject({ method: "GET", url: `/api/v1/runs/${runId!}` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id: runId!, scenarioId: "xlm-payment" });
    } finally {
      await restartedApp.close();
    }
  });

  it("applies and reverses the run history migration", async () => {
    const down = await readFile(resolve("migrations/003_persistent_run_history.down.sql"), "utf8");
    await database.query(down);
    const columns = await database.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'runs' AND column_name = 'run_id'`);
    expect(columns.rowCount).toBe(0);
    await runMigrations(database);
    const restored = await database.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'runs' AND column_name = 'run_id'`);
    expect(restored.rowCount).toBe(1);
  });
  it("rejects updates whose version no longer matches (optimistic concurrency)", async () => {
    const run = report();
    await store.create(run);
    await store.get(run.id); // observe version 0
    // A concurrent writer bumps the stored version out from under this store.
    await database.query(`UPDATE runs SET version = version + 1 WHERE run_id = $1`, [run.id]);
    await expect(store.update(run.id, { status: "passed" })).rejects.toThrow(
      /was modified by another writer/,
    );
    // The rejected update must not have changed the report.
    expect((await store.get(run.id))?.status).toBe("running");
  });

  it("surfaces a conflict between two competing finalization updates and keeps the newest evidence readable", async () => {
    const run = report();
    await store.create(run);

    // Two independent store instances observe the same starting version.
    const writerA = new PostgresRunStore(database, 60_000);
    const writerB = new PostgresRunStore(database, 60_000);
    await writerA.get(run.id);
    await writerB.get(run.id);

    const completedAt = new Date().toISOString();
    const first = await writerA.update(run.id, {
      status: "passed",
      completedAt,
      steps: [{ id: "pay", type: "payment", status: "passed", message: "First writer confirmed." }],
      summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 0 },
    });
    expect(first.status).toBe("passed");

    // The second writer still holds the stale version and must be rejected.
    await expect(writerB.update(run.id, {
      status: "failed",
      completedAt,
      steps: [{ id: "pay", type: "payment", status: "failed", message: "Stale writer." }],
      summary: { stepsPassed: 0, stepsFailed: 1, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 0 },
    })).rejects.toThrow(/was modified by another writer/);

    // The newest persisted evidence survives and remains readable through a fresh store.
    const reloaded = await new PostgresRunStore(database, 60_000).get(run.id);
    expect(reloaded).toMatchObject({ id: run.id, status: "passed", completedAt });
    expect(reloaded?.steps).toEqual([
      { id: "pay", type: "payment", status: "passed", message: "First writer confirmed." },
    ]);
    expect(reloaded?.summary).toEqual({
      stepsPassed: 1, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 0,
    });
  });

  it("round-trips representative reports with optional fields and error details through JSONB", async () => {
    const run = report({
      status: "failed",
      completedAt: new Date().toISOString(),
      error: { code: "RUN_FAILED", message: "Step pay failed: insufficient balance", details: { stepId: "pay", balance: "0" } },
      steps: [
        {
          id: "pay",
          type: "payment",
          status: "failed",
          message: "Insufficient balance.",
          error: { code: "PAYMENT_FAILED", message: "Insufficient balance", details: { required: "100", available: "0" } },
          feeCharged: "100",
          startedAt: "2026-11-20T10:00:00.000Z",
          completedAt: "2026-11-20T10:00:01.234Z",
          durationMs: 1_234,
        },
        { id: "verify", type: "assertion", status: "skipped", message: "Skipped after failure." },
      ],
      assertions: [
        { type: "accountExists", status: "failed", expected: true, actual: false, message: "Account missing." },
        { type: "balanceAtLeast", status: "skipped", expected: "100", actual: "0", message: "Skipped." },
      ],
      summary: { stepsPassed: 0, stepsFailed: 1, assertionsPassed: 0, assertionsFailed: 1, totalDurationMs: 1_234 },
    });
    await store.create(run);

    const reloaded = await new PostgresRunStore(database, 60_000).get(run.id);
    expect(reloaded).toEqual(run);
  });

  it("round-trips legacy report shapes that omit newer optional fields", async () => {
    const legacy = {
      id: randomUUID(),
      scenarioId: "legacy-scenario",
      scenarioVersion: "0.9.0",
      scenarioSchemaVersion: 1,
      scenarioContentHash: "sha256:legacy",
      network: "testnet",
      status: "passed",
      createdAt: new Date().toISOString(),
      steps: [{ id: "pay", type: "payment", status: "passed", message: "Confirmed." }],
      assertions: [],
      summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 0 },
    } as unknown as RunReport;
    await store.create(legacy);

    const reloaded = await new PostgresRunStore(database, 60_000).get(legacy.id);
    expect(reloaded).toMatchObject({
      id: legacy.id,
      scenarioId: "legacy-scenario",
      scenarioVersion: "0.9.0",
      status: "passed",
      steps: [{ id: "pay", type: "payment", status: "passed", message: "Confirmed." }],
    });
    expect(reloaded?.completedAt).toBeUndefined();
    expect(reloaded?.error).toBeUndefined();
  });

  it("never persists secret seeds, private keys, or signed envelopes in JSONB rows", async () => {
    const seed = `S${"C".repeat(55)}`;
    const privateKey = `S${"D".repeat(55)}`;
    const signedEnvelope = "AAAAAgAAAABzZW5kZXIAAAAAAAAAAQAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const run = report({
      status: "failed",
      completedAt: new Date().toISOString(),
      error: {
        code: "RUN_FAILED",
        message: `seed=${seed} key=${privateKey}`,
        details: { signedEnvelope, secretSeed: seed, privateKey },
      },
      steps: [Object.assign(
        { id: "pay", type: "payment", status: "failed" as const, message: `envelope=${signedEnvelope}` },
        { secretSeed: seed, privateKey, signedEnvelope },
      )],
      assertions: [{
        type: "accountExists",
        status: "failed",
        expected: true,
        actual: { secretSeed: seed, privateKey, signedEnvelope },
        message: `reported ${privateKey}`,
      }],
    });
    await store.create(run);

    const stored = await database.query<{ steps: string; assertions: string; error: string | null }>(
      "SELECT steps::text, assertions::text, error::text FROM runs WHERE run_id = $1",
      [run.id],
    );
    const serialized = `${stored.rows[0]?.steps}${stored.rows[0]?.assertions}${stored.rows[0]?.error ?? ""}`;
    expect(serialized).not.toContain(seed);
    expect(serialized).not.toContain(privateKey);
    expect(serialized).not.toContain(signedEnvelope);

    const reloaded = await new PostgresRunStore(database, 60_000).get(run.id);
    expect(reloaded?.steps[0]?.message).toContain("[REDACTED]");
    expect(reloaded?.error?.message).toContain("[REDACTED]");
  });

  it("pruneExpired deletes expired terminal runs through the audited cleanup path", async () => {
    const expired = report({ status: "passed", completedAt: new Date(0).toISOString() });
    const active = report({ status: "running" });
    await store.create(expired);
    await store.create(active);
    await database.query(
      `INSERT INTO run_steps(run_id, step_index, step_id, step_type, status) VALUES ($1, 0, 'pay', 'payment', 'passed')`,
      [expired.id],
    );

    const deleted = await store.pruneExpired(10);
    expect(deleted).toBe(1);
    expect(await store.get(expired.id)).toBeUndefined();
    expect(await store.get(active.id)).toEqual(active);

    // One cleanup_audit entry was written for the deleted run.
    const audit = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM cleanup_audit WHERE action = 'delete_run' AND target_table = 'runs' AND target_id = $1`,
      [expired.id],
    );
    expect(audit.rows[0]!.count).toBe("1");

    // Dependent records were removed with the run (ON DELETE CASCADE).
    const steps = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM run_steps WHERE run_id = $1`,
      [expired.id],
    );
    expect(steps.rows[0]!.count).toBe("0");
  });

  it("pruneExpired keeps terminal runs inside the 30-day cleanup floor even past retention", async () => {
    const recent = report({ status: "passed", completedAt: new Date(Date.now() - 120_000).toISOString() });
    await store.create(recent);

    expect(await store.pruneExpired(10)).toBe(0);
    // Reads still hide it via the retention filter, but the row survives.
    expect(await store.get(recent.id)).toBeUndefined();
    const rows = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM runs WHERE run_id = $1`,
      [recent.id],
    );
    expect(rows.rows[0]!.count).toBe("1");
  });

  it("pruneExpired dry-run reports the eligible count without deleting", async () => {
    const expired = report({ status: "failed", completedAt: new Date(0).toISOString() });
    await store.create(expired);

    expect(await store.pruneExpired(10, { dryRun: true })).toBe(1);
    const rows = await database.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM runs WHERE run_id = $1`,
      [expired.id],
    );
    expect(rows.rows[0]!.count).toBe("1");

    // A real prune afterwards removes it, and repeating the prune is a no-op.
    expect(await store.pruneExpired(10)).toBe(1);
    expect(await store.pruneExpired(10)).toBe(0);
  });

  it("pruneExpired deletes nothing when no runs are expired", async () => {
    const active = report({ status: "running" });
    await store.create(active);
    expect(await store.pruneExpired(10)).toBe(0);
    expect(await store.get(active.id)).toEqual(active);
  });
});

function report(overrides: Partial<RunReport> = {}): RunReport {
  return {
    id: randomUUID(),
    scenarioId: "integration-scenario",
    scenarioVersion: "1.0.0",
    scenarioSchemaVersion: 1,
    scenarioContentHash: "sha256:integration",
    network: "testnet",
    status: "running",
    createdAt: new Date().toISOString(),
    steps: [],
    assertions: [],
    summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 0 },
    ...overrides,
  };
}

function databaseConfig(databaseUrl: string): AppConfig {
  return {
    host: "127.0.0.1", port: 3001, logLevel: "silent", horizonUrl: "https://horizon-testnet.stellar.org", friendbotUrl: "https://friendbot.stellar.org",
    runTimeoutMs: 5_000, stepTimeoutMs: 1_000, maxConcurrentRuns: 2, metricsEnabled: false, maxConcurrentFriendbotRequests: 5, maxStoredRuns: 100, runRetentionMs: 60_000,
    rateLimitMax: 100, runRateLimitMax: 50, rateLimitWindowMs: 60_000, bodyLimitBytes: 16_384,
    persistenceMode: "published", runPersistenceEnabled: true, databaseUrl, databasePoolMax: 5, databaseConnectionTimeoutMs: 5_000, databaseQueryTimeoutMs: 5_000, databaseIdleTimeoutMs: 10_000,
  };
}
