import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  IdempotencyConflictError,
  IdempotencyCapacityError,
  InMemoryIdempotencyStore,
  PostgresIdempotencyStore,
  pruneExpiredIdempotencyRecords,
  type IdempotencyRecord,
  type IdempotencyStore,
} from "../src/idempotency-store.js";
import { PersistenceCoordinator } from "../src/persistence.js";
import { PostgresRunStore } from "../src/run-store.js";
import { createScenarioRegistry } from "../src/scenarios.js";

// Issue #32: the in-memory run store stays the default; PostgreSQL run history
// is only wired in when RUN_PERSISTENCE_ENABLED=true is set explicitly.
describe("PersistenceCoordinator run store selection", () => {
  const coordinators: PersistenceCoordinator[] = [];
  const create = (env: NodeJS.ProcessEnv) => {
    const coordinator = new PersistenceCoordinator(loadConfig(env), createScenarioRegistry());
    coordinators.push(coordinator);
    return coordinator;
  };

  afterEach(async () => {
    await Promise.all(coordinators.splice(0).map((coordinator) => coordinator.close()));
  });

  it("does not create a PostgreSQL run store by default", () => {
    expect(create({}).runStore).toBeUndefined();
  });

  it("keeps run reports in memory when only scenario persistence is enabled", () => {
    expect(create({ PERSISTENCE_MODE: "published", DATABASE_URL: "postgres://localhost/sorolink" }).runStore).toBeUndefined();
  });

  it("uses PostgresRunStore when RUN_PERSISTENCE_ENABLED=true", () => {
    const coordinator = create({
      PERSISTENCE_MODE: "published",
      DATABASE_URL: "postgres://localhost/sorolink",
      RUN_PERSISTENCE_ENABLED: "true",
    });
    expect(coordinator.runStore).toBeInstanceOf(PostgresRunStore);
  });
});

// Issue #249: catalogue integrity failures must fail closed at startup instead
// of silently serving a partial scenario list.
describe("PersistenceCoordinator catalogue integrity failures", () => {
  const tempDirs: string[] = [];
  const coordinators: PersistenceCoordinator[] = [];

  const createTempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "sorolink-catalogue-"));
    tempDirs.push(dir);
    return dir;
  };

  const createCoordinator = (env: NodeJS.ProcessEnv, registry = createScenarioRegistry()) => {
    const coordinator = new PersistenceCoordinator(loadConfig(env), registry);
    coordinators.push(coordinator);
    return coordinator;
  };

  afterEach(async () => {
    await Promise.all(coordinators.splice(0).map((coordinator) => coordinator.close()));
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const assertFailsClosed = async (coordinator: PersistenceCoordinator) => {
    await expect(coordinator.initialize()).rejects.toThrow();
    expect(coordinator.isReady()).toBe(false);
    await expect(coordinator.startRun({ scenarioId: "any-scenario" })).rejects.toThrow();
  };

  it("fails closed on duplicate scenario identifiers", async () => {
    const dir = createTempDir();
    const registry = createScenarioRegistry();
    const scenario = registry.list()[0];
    expect(scenario).toBeDefined();
    registry.register({ ...scenario });
    const coordinator = createCoordinator({ PERSISTENCE_MODE: "published", CATALOGUE_DIR: dir }, registry);
    await assertFailsClosed(coordinator);
  });

  it("fails closed on invalid version history", async () => {
    const dir = createTempDir();
    const registry = createScenarioRegistry();
    const scenario = registry.list()[0];
    expect(scenario).toBeDefined();
    registry.register({ ...scenario, version: "not-a-valid-version" });
    const coordinator = createCoordinator({ PERSISTENCE_MODE: "published", CATALOGUE_DIR: dir }, registry);
    await assertFailsClosed(coordinator);
  });

  it("fails closed on content-hash mismatch", async () => {
    const dir = createTempDir();
    const registry = createScenarioRegistry();
    const scenario = registry.list()[0];
    expect(scenario).toBeDefined();
    registry.register({ ...scenario, contentHash: "0".repeat(64) });
    const coordinator = createCoordinator({ PERSISTENCE_MODE: "published", CATALOGUE_DIR: dir }, registry);
    await assertFailsClosed(coordinator);
  });
});

// Issue #234: durable idempotency records. These tests use a fake database
// harness and a fake clock so they are deterministic and never touch Testnet.
type FakeRow = {
  key: string;
  fingerprint: string;
  run_reference: string;
  created_at: Date;
  expires_at: Date;
};

class FakeIdempotencyDatabase {
  readonly rows = new Map<string, FakeRow>();
  readonly statements: string[] = [];
  private inTransaction = false;
  private pending: FakeRow[] = [];

  async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> {
    this.statements.push(sql);
    const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();

    if (normalized.startsWith("begin")) {
      this.inTransaction = true;
      this.pending = [];
      return { rows: [] };
    }
    if (normalized.startsWith("commit")) {
      for (const row of this.pending) {
        this.rows.set(row.key, row);
      }
      this.pending = [];
      this.inTransaction = false;
      return { rows: [] };
    }
    if (normalized.startsWith("rollback")) {
      this.pending = [];
      this.inTransaction = false;
      return { rows: [] };
    }
    if (normalized.startsWith("insert into idempotency_records")) {
      const [key, fingerprint, runReference, createdAt, expiresAt] = params as [
        string,
        string,
        string,
        Date,
        Date,
      ];
      const existing = this.rows.get(key);
      if (existing) {
        return { rows: [] };
      }
      const row: FakeRow = {
        key,
        fingerprint,
        run_reference: runReference,
        created_at: createdAt,
        expires_at: expiresAt,
      };
      if (this.inTransaction) {
        this.pending.push(row);
      } else {
        this.rows.set(key, row);
      }
      return { rows: [row] };
    }
    if (normalized.startsWith("select") && normalized.includes("from idempotency_records")) {
      const [key] = params as [string];
      const row = this.rows.get(key);
      return { rows: row ? [row] : [] };
    }
    if (normalized.startsWith("delete from idempotency_records")) {
      const [now, limit] = params as [Date, number];
      const expired = [...this.rows.values()]
        .filter((row) => row.expires_at.getTime() <= now.getTime())
        .sort((a, b) => a.expires_at.getTime() - b.expires_at.getTime())
        .slice(0, limit);
      for (const row of expired) {
        this.rows.delete(row.key);
      }
      return { rows: expired.map((row) => ({ key: row.key })) };
    }
    if (normalized.startsWith("select count")) {
      const [now] = params as [Date];
      const count = [...this.rows.values()].filter((row) => row.expires_at.getTime() > now.getTime()).length;
      return { rows: [{ count }] };
    }
    return { rows: [] };
  }
}

const fixedClock = (start: Date) => {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
  };
};

describe("PostgresIdempotencyStore", () => {
  const baseTime = new Date("2024-01-01T00:00:00.000Z");

  it("stores key, fingerprint and run reference transactionally", async () => {
    const db = new FakeIdempotencyDatabase();
    const clock = fixedClock(baseTime);
    const store = new PostgresIdempotencyStore(db as never, {
      now: clock.now,
      retentionMs: 60_000,
    });

    const result = await store.reserve({
      key: "req-1",
      fingerprint: "fp-1",
      runReference: "run-1",
    });

    expect(result).toEqual({ status: "acquired", runReference: "run-1" });
    expect(db.statements[0]?.toLowerCase()).toContain("begin");
    expect(db.statements.some((s) => s.toLowerCase().includes("insert into idempotency_records"))).toBe(true);
    expect(db.statements.at(-1)?.toLowerCase()).toContain("commit");

    const row = db.rows.get("req-1");
    expect(row).toMatchObject({
      key: "req-1",
      fingerprint: "fp-1",
      run_reference: "run-1",
    });
    expect(row?.expires_at.getTime()).toBe(baseTime.getTime() + 60_000);
  });

  it("deduplicates a retry with the same fingerprint and returns the original run reference", async () => {
    const db = new FakeIdempotencyDatabase();
    const clock = fixedClock(baseTime);
    const store = new PostgresIdempotencyStore(db as never, {
      now: clock.now,
      retentionMs: 60_000,
    });

    await store.reserve({ key: "req-1", fingerprint: "fp-1", runReference: "run-1" });
    const retry = await store.reserve({ key: "req-1", fingerprint: "fp-1", runReference: "run-2" });

    expect(retry).toEqual({ status: "duplicate", runReference: "run-1" });
    expect(db.rows.get("req-1")?.run_reference).toBe("run-1");
  });

  it("raises the same conflict error as the in-memory store for a mismatched fingerprint", async () => {
    const db = new FakeIdempotencyDatabase();
    const clock = fixedClock(baseTime);
    const store = new PostgresIdempotencyStore(db as never, {
      now: clock.now,
      retentionMs: 60_000,
    });
    const memory = new InMemoryIdempotencyStore({ now: clock.now, retentionMs: 60_000 });

    await store.reserve({ key: "req-1", fingerprint: "fp-1", runReference: "run-1" });
    await memory.reserve({ key: "req-1", fingerprint: "fp-1", runReference: "run-1" });

    await expect(
      store.reserve({ key: "req-1", fingerprint: "fp-2", runReference: "run-2" }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(
      memory.reserve({ key: "req-1", fingerprint: "fp-2", runReference: "run-2" }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it("raises the same capacity error as the in-memory store when the store is full", async () => {
    const db = new FakeIdempotencyDatabase();
    const clock = fixedClock(baseTime);
    const store = new PostgresIdempotencyStore(db as never, {
      now: clock.now,
      retentionMs: 60_000,
      maxRecords: 1,
    });
    const memory = new InMemoryIdempotencyStore({ now: clock.now, retentionMs: 60_000, maxRecords: 1 });

    await store.reserve({ key: "req-1", fingerprint: "fp-1", runReference: "run-1" });
    await memory.reserve({ key: "req-1", fingerprint: "fp-1", runReference: "run-1" });

    await expect(
      store.reserve({ key: "req-2", fingerprint: "fp-2", runReference: "run-2" }),
    ).rejects.toBeInstanceOf(IdempotencyCapacityError);
    await expect(
      memory.reserve({ key: "req-2", fingerprint: "fp-2", runReference: "run-2" }),
    ).rejects.toBeInstanceOf(IdempotencyCapacityError);
  });

  it("keeps in-memory behavior unchanged when persistence is disabled", async () => {
    const clock = fixedClock(baseTime);
    const store: IdempotencyStore = new InMemoryIdempotencyStore({ now: clock.now, retentionMs: 60_000 });

    const first = await store.reserve({ key: "req-1", fingerprint: "fp-1", runReference: "run-1" });
    const second = await store.reserve({ key: "req-1", fingerprint: "fp-1", runReference: "run-2" });

    expect(first).toEqual({ status: "acquired", runReference: "run-1" });
    expect(second).toEqual({ status: "duplicate", runReference: "run-1" });
  });
});

// Issue #235: bounded retention for persisted idempotency records.
describe("persisted idempotency record retention", () => {
  const baseTime = new Date("2024-01-01T00:00:00.000Z");

  it("keeps active records deduplicating while pruning expired ones in bounded batches", async () => {
    const db = new FakeIdempotencyDatabase();
    const clock = fixedClock(baseTime);
    const store = new PostgresIdempotencyStore(db as never, {
      now: clock.now,
      retentionMs: 60_000,
    });

    await store.reserve({ key: "active", fingerprint: "fp-active", runReference: "run-active" });
    clock.advance(30_000);
    await store.reserve({ key: "expiring", fingerprint: "fp-expiring", runReference: "run-expiring" });
    clock.advance(40_000); // active still valid (70s < 60s? no: 70s > 60s) -> adjust below

    // Re-seed with a deterministic timeline: "active" expires at +60s from base,
    // "expiring" expires at +90s from base. Advance to +70s so only "active" is expired.
    db.rows.clear();
    const clock2 = fixedClock(baseTime);
    const store2 = new PostgresIdempotencyStore(db as never, {
      now: clock2.now,
      retentionMs: 60_000,
    });
    await store2.reserve({ key: "active", fingerprint: "fp-active", runReference: "run-active" });
    clock2.advance(30_000);
    await store2.reserve({ key: "expiring", fingerprint: "fp-expiring", runReference: "run-expiring" });
    clock2.advance(40_000); // now +70s: "active" expired, "expiring" still valid

    const pruned = await pruneExpiredIdempotencyRecords(db as never, {
      now: clock2.now,
      batchSize: 1,
    });
    expect(pruned).toBe(1);
    expect(db.rows.has("active")).toBe(false);
    expect(db.rows.has("expiring")).toBe(true);

    // Expired record no longer deduplicates requests.
    const reacquired = await store2.reserve({
      key: "active",
      fingerprint: "fp-active",
      runReference: "run-active-2",
    });
    expect(reacquired).toEqual({ status: "acquired", runReference: "run-active-2" });

    // Active record still deduplicates.
    const duplicate = await store2.reserve({
      key: "expiring",
      fingerprint: "fp-expiring",
      runReference: "run-expiring-2",
    });
    expect(duplicate).toEqual({ status: "duplicate", runReference: "run-expiring" });
  });

  it("prunes in idempotent bounded batches", async () => {
    const db = new FakeIdempotencyDatabase();
    const clock = fixedClock(baseTime);
    const store = new PostgresIdempotencyStore(db as never, {
      now: clock.now,
      retentionMs: 60_000,
    });

    for (let i = 0; i < 5; i += 1) {
      await store.reserve({ key: `k-${i}`, fingerprint: `fp-${i}`, runReference: `run-${i}` });
    }
    clock.advance(120_000);

    const first = await pruneExpiredIdempotencyRecords(db as never, { now: clock.now, batchSize: 2 });
    expect(first).toBe(2);
    expect(db.rows.size).toBe(3);

    const second = await pruneExpiredIdempotencyRecords(db as never, { now: clock.now, batchSize: 2 });
    expect(second).toBe(2);
    expect(db.rows.size).toBe(1);

    const third = await pruneExpiredIdempotencyRecords(db as never, { now: clock.now, batchSize: 2 });
    expect(third).toBe(1);
    expect(db.rows.size).toBe(0);

    // Re-running the prune is a no-op.
    const fourth = await pruneExpiredIdempotencyRecords(db as never, { now: clock.now, batchSize: 2 });
    expect(fourth).toBe(0);
  });
});
