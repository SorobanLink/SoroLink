import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunReport } from "../src/domain.js";
import { InMemoryRunStore, PostgresRunStore } from "../src/run-store.js";

describe("InMemoryRunStore resource bounds", () => {
  it("expires terminal runs after the retention window", () => {
    let now = Date.parse("2026-08-09T00:00:00.000Z");
    const store = new InMemoryRunStore(10, 1_000, () => now);
    store.create(run("old", "passed", new Date(now).toISOString()));
    now += 1_001;
    expect(store.get("old")).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("evicts terminal runs but never active runs when bounded", () => {
    const store = new InMemoryRunStore(2, 60_000);
    store.create(run("active", "running"));
    store.create(run("finished", "passed", new Date().toISOString()));
    store.create(run("new", "requested"));
    expect(store.get("active")).toBeDefined();
    expect(store.get("finished")).toBeUndefined();
    expect(store.get("new")).toBeDefined();
  });

  it("evicts the earliest-completed terminal run rather than the earliest-created run", () => {
    const now = Date.parse("2026-08-09T00:01:00.000Z");
    const store = new InMemoryRunStore(2, 60_000, () => now);
    store.create(run("recently-finished", "passed", "2026-08-09T00:00:50.000Z"));
    store.create(run("first-finished", "failed", "2026-08-09T00:00:10.000Z"));
    store.create(run("new", "requested"));

    expect(store.get("first-finished")).toBeUndefined();
    expect(store.get("recently-finished")).toBeDefined();
    expect(store.get("new")).toBeDefined();
  });
});

describe("PostgresRunStore persisted report updates across restart", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function tempDatabasePath(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "sorolink-run-store-"));
    tempDirs.push(dir);
    return join(dir, "runs.db");
  }

  it("resumes reads and updates with a fresh store instance", async () => {
    const dbPath = await tempDatabasePath();
    const createdAt = "2026-08-09T00:00:00.000Z";
    const updatedAt = "2026-08-09T00:00:10.000Z";

    const first = new PostgresRunStore(dbPath);
    await first.create(run("persisted", "running"));
    const updated = await first.update("persisted", 1, {
      status: "passed",
      completedAt: updatedAt,
      summary: {
        stepsPassed: 1,
        stepsFailed: 0,
        assertionsPassed: 2,
        assertionsFailed: 0,
        totalDurationMs: 42,
      },
    });
    expect(updated?.version).toBe(2);
    await first.close();

    const second = new PostgresRunStore(dbPath);
    const reloaded = await second.get("persisted");
    expect(reloaded).toBeDefined();
    expect(reloaded?.status).toBe("passed");
    expect(reloaded?.createdAt).toBe(createdAt);
    expect(reloaded?.completedAt).toBe(updatedAt);
    expect(reloaded?.version).toBe(2);
    expect(reloaded?.summary).toEqual({
      stepsPassed: 1,
      stepsFailed: 0,
      assertionsPassed: 2,
      assertionsFailed: 0,
      totalDurationMs: 42,
    });

    // Optimistic concurrency: a stale version must be rejected after restart.
    const stale = await second.update("persisted", 1, { status: "failed" });
    expect(stale).toBeUndefined();
    const current = await second.update("persisted", 2, { status: "failed" });
    expect(current?.version).toBe(3);
    await second.close();
  });

  it("preserves retention filtering and sanitized optional fields across restart", async () => {
    const dbPath = await tempDatabasePath();
    const now = Date.parse("2026-08-09T00:05:00.000Z");

    const first = new PostgresRunStore(dbPath, { maxRuns: 10, retentionMs: 60_000, now: () => now });
    await first.create({
      ...run("sanitized", "passed", "2026-08-09T00:00:30.000Z"),
      error: "  boom  ",
      metadata: { note: "  keep  ", empty: "   " },
    });
    await first.create(run("expired", "passed", "2026-08-09T00:00:00.000Z"));
    await first.close();

    const second = new PostgresRunStore(dbPath, { maxRuns: 10, retentionMs: 60_000, now: () => now });
    const reloaded = await second.get("sanitized");
    expect(reloaded).toBeDefined();
    expect(reloaded?.error).toBe("boom");
    expect(reloaded?.metadata).toEqual({ note: "keep" });
    expect(await second.get("expired")).toBeUndefined();
    await second.close();
  });
});

function run(id: string, status: RunReport["status"], completedAt?: string): RunReport {
  return {
    id,
    scenarioId: "xlm-payment",
    scenarioVersion: "1.0.0",
    scenarioSchemaVersion: 1,
    scenarioContentHash: `sha256:${"a".repeat(64)}`,
    network: "testnet",
    status,
    createdAt: "2026-08-09T00:00:00.000Z",
    ...(completedAt && { completedAt }),
    steps: [],
    assertions: [],
    summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 0 },
  };
}
