import { describe, expect, it } from "vitest";
import type { RunReport } from "../src/domain.js";
import { InMemoryRunStore, OptimisticConcurrencyError } from "../src/run-store.js";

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

describe("InMemoryRunStore optimistic concurrency", () => {
  it("rejects a stale update and preserves the newest persisted evidence", () => {
    const store = new InMemoryRunStore();
    const initial = run("competing", "running");
    store.create(initial);

    // Two competing writers both read the same version.
    const firstRead = store.get("competing");
    const secondRead = store.get("competing");
    expect(firstRead).toBeDefined();
    expect(secondRead).toBeDefined();

    // Writer A finalizes first with its evidence.
    const winner: RunReport = {
      ...firstRead!,
      status: "passed",
      completedAt: "2026-08-09T00:00:05.000Z",
      steps: [{ id: "step-1", name: "payment", status: "passed", durationMs: 5 }],
      summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 5 },
    };
    const afterWinner = store.update("competing", winner, firstRead!.version);
    expect(afterWinner.version).toBe(firstRead!.version + 1);

    // Writer B attempts to finalize using its stale read.
    const loser: RunReport = {
      ...secondRead!,
      status: "failed",
      completedAt: "2026-08-09T00:00:06.000Z",
      steps: [{ id: "step-1", name: "payment", status: "failed", durationMs: 6 }],
      summary: { stepsPassed: 0, stepsFailed: 1, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 6 },
    };
    expect(() => store.update("competing", loser, secondRead!.version)).toThrow(OptimisticConcurrencyError);

    // The newest persisted evidence is preserved and remains readable.
    const persisted = store.get("competing");
    expect(persisted).toBeDefined();
    expect(persisted!.status).toBe("passed");
    expect(persisted!.completedAt).toBe("2026-08-09T00:00:05.000Z");
    expect(persisted!.steps).toEqual(winner.steps);
    expect(persisted!.summary).toEqual(winner.summary);
    expect(persisted!.version).toBe(afterWinner.version);
  });

  it("rejects a stale update when the version is bumped between get and update", () => {
    const store = new InMemoryRunStore();
    store.create(run("bumped", "running"));

    const staleRead = store.get("bumped")!;
    // Another writer bumps the version in between.
    const fresh = store.get("bumped")!;
    store.update("bumped", { ...fresh, status: "passed", completedAt: "2026-08-09T00:00:10.000Z" }, fresh.version);

    expect(() =>
      store.update("bumped", { ...staleRead, status: "failed", completedAt: "2026-08-09T00:00:11.000Z" }, staleRead.version),
    ).toThrow(OptimisticConcurrencyError);

    const persisted = store.get("bumped");
    expect(persisted).toBeDefined();
    expect(persisted!.status).toBe("passed");
    expect(persisted!.completedAt).toBe("2026-08-09T00:00:10.000Z");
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
