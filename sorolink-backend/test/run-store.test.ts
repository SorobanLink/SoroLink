import { describe, expect, it } from "vitest";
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

describe("PostgresRunStore bounded history filters", () => {
  it("issues an indexed, bounded query for status and retention filters", async () => {
    const adapter = new RecordingAdapter();
    const store = new PostgresRunStore(adapter, { retentionMs: 60_000 });
    const now = Date.parse("2026-08-09T00:01:00.000Z");

    const results = await store.list({
      status: "passed",
      since: new Date(now - 30_000).toISOString(),
      limit: 25,
      now,
    });

    expect(results).toHaveLength(1);
    expect(adapter.calls).toHaveLength(1);
    const { sql, params } = adapter.calls[0]!;
    expect(sql).toContain("WHERE");
    expect(sql).toContain("status = $1");
    expect(sql).toContain("completed_at >= $2");
    expect(sql).toContain("ORDER BY completed_at DESC");
    expect(sql).toContain("LIMIT $3");
    expect(params).toEqual(["passed", new Date(now - 30_000).toISOString(), 25]);
  });

  it("caps list results at the configured maximum", async () => {
    const adapter = new RecordingAdapter();
    const store = new PostgresRunStore(adapter, { retentionMs: 60_000, maxListLimit: 50 });

    await store.list({ limit: 10_000, now: Date.parse("2026-08-09T00:01:00.000Z") });

    expect(adapter.calls).toHaveLength(1);
    expect(adapter.calls[0]!.params.at(-1)).toBe(50);
  });

  it("excludes runs older than the retention window", async () => {
    const adapter = new RecordingAdapter();
    const store = new PostgresRunStore(adapter, { retentionMs: 60_000 });
    const now = Date.parse("2026-08-09T00:01:00.000Z");

    await store.list({ now });

    expect(adapter.calls).toHaveLength(1);
    const { sql, params } = adapter.calls[0]!;
    expect(sql).toContain("completed_at >= $1");
    expect(params[0]).toBe(new Date(now - 60_000).toISOString());
  });
});

interface RecordedCall {
  sql: string;
  params: unknown[];
}

class RecordingAdapter {
  readonly calls: RecordedCall[] = [];

  async query<T>(sql: string, params: unknown[]): Promise<T[]> {
    this.calls.push({ sql, params });
    return [
      {
        id: "run-1",
        scenario_id: "xlm-payment",
        scenario_version: "1.0.0",
        scenario_schema_version: 1,
        scenario_content_hash: `sha256:${"a".repeat(64)}`,
        network: "testnet",
        status: "passed",
        created_at: "2026-08-09T00:00:00.000Z",
        completed_at: "2026-08-09T00:00:30.000Z",
        steps: [],
        assertions: [],
        summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 0 },
      },
    ] as unknown as T[];
  }
}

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
