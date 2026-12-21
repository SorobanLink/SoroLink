import { describe, expect, it } from "vitest";
import {
  previewReportImport,
  reduceHistoryRefresh,
  groupReportSections,
  type HistoryRefreshState,
  type RunReport,
  type StepResult,
  type AssertionResult,
} from "./api";
import { clearLocalPreferences, SOROLINK_PREFERENCE_PREFIX } from "./theme";

function run(overrides: Partial<RunReport> = {}): RunReport {
  return {
    id: "run-1",
    scenarioId: "xlm-payment",
    scenarioVersion: "1.0.0",
    scenarioSchemaVersion: 1,
    scenarioContentHash: "sha256:test",
    network: "testnet",
    status: "passed",
    createdAt: "2026-01-01T00:00:00.000Z",
    steps: [],
    assertions: [],
    summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0 },
    ...overrides,
  };
}

class FakeStorage implements Pick<Storage, "key" | "length" | "removeItem" | "setItem"> {
  private store = new Map<string, string>();
  get length() { return this.store.size; }
  key(index: number): string | null { return Array.from(this.store.keys())[index] ?? null; }
  removeItem(key: string): void { this.store.delete(key); }
  setItem(key: string, value: string): void { this.store.set(key, value); }
}

class ThrowingStorage implements Pick<Storage, "key" | "length" | "removeItem"> {
  get length(): number { throw new Error("storage unavailable"); }
  key(): string | null { throw new Error("storage unavailable"); }
  removeItem(): void { throw new Error("storage unavailable"); }
}

describe("#279 clearLocalPreferences", () => {
  it("removes only keys under the SoroLink preference prefix", () => {
    const storage = new FakeStorage();
    storage.setItem(`${SOROLINK_PREFERENCE_PREFIX}theme`, "dark");
    storage.setItem(`${SOROLINK_PREFERENCE_PREFIX}favorite-scenarios`, "[]");
    storage.setItem("some-other-app:setting", "keep-me");
    const result = clearLocalPreferences(storage as unknown as Storage);
    expect(result.unavailable).toBe(false);
    expect(result.cleared.sort()).toEqual([`${SOROLINK_PREFERENCE_PREFIX}favorite-scenarios`, `${SOROLINK_PREFERENCE_PREFIX}theme`]);
    expect(storage.key(0)).toBe("some-other-app:setting");
  });

  it("reports an empty, non-error result when there's nothing to clear", () => {
    const storage = new FakeStorage();
    storage.setItem("unrelated:key", "x");
    const result = clearLocalPreferences(storage as unknown as Storage);
    expect(result).toEqual({ cleared: [], unavailable: false });
  });

  it("reports storage as unavailable rather than throwing", () => {
    const result = clearLocalPreferences(new ThrowingStorage() as unknown as Storage);
    expect(result.unavailable).toBe(true);
    expect(result.cleared).toEqual([]);
  });

  it("treats a missing storage object as unavailable", () => {
    const result = clearLocalPreferences(null as unknown as Storage);
    expect(result.unavailable).toBe(true);
  });
});

describe("#277 previewReportImport", () => {
  it("returns a valid preview with a summary for a well-formed report", () => {
    const validReport = run({ steps: [{ id: "s1", type: "payment", status: "passed", message: "ok" }], assertions: [{ type: "accountExists", status: "passed", expected: true, actual: true, message: "ok" }] });
    const preview = previewReportImport("report.json", JSON.stringify(validReport));
    expect(preview.valid).toBe(true);
    expect(preview.summary).toMatchObject({ status: "passed", scenarioId: "xlm-payment", stepCount: 1, assertionCount: 1 });
    expect(preview.error).toBeUndefined();
  });

  it("returns a validation error for malformed JSON without exposing raw file content", () => {
    const preview = previewReportImport("bad.json", "{ not valid json");
    expect(preview.valid).toBe(false);
    expect(preview.error).toBeTruthy();
    expect(preview.error).not.toContain("not valid json");
  });

  it("returns a validation error for an oversized file", () => {
    const huge = JSON.stringify(run()) + "x".repeat(10 * 1024 * 1024);
    const preview = previewReportImport("huge.json", huge, 1024);
    expect(preview.valid).toBe(false);
    expect(preview.error).toMatch(/too large/i);
  });

  it("returns a validation error for a schema-invalid report", () => {
    const preview = previewReportImport("invalid.json", JSON.stringify({ not: "a report" }));
    expect(preview.valid).toBe(false);
    expect(preview.summary).toBeUndefined();
  });

  it("keeps the filename on both success and failure", () => {
    expect(previewReportImport("my-report.json", JSON.stringify(run())).filename).toBe("my-report.json");
    expect(previewReportImport("bad.json", "{").filename).toBe("bad.json");
  });
});

describe("#278 reduceHistoryRefresh", () => {
  const initial: HistoryRefreshState = { runs: [run({ id: "a" })], selectedRunId: "a", refreshError: null };

  it("replaces history and clears any prior error on a successful refresh", () => {
    const next = reduceHistoryRefresh(initial, { type: "refresh-success", runs: [run({ id: "b" })] });
    expect(next.runs.map((r) => r.id)).toEqual(["b"]);
    expect(next.refreshError).toBeNull();
  });

  it("keeps the existing history and selection when a refresh fails", () => {
    const next = reduceHistoryRefresh(initial, { type: "refresh-failure", message: "Network error" });
    expect(next.runs).toEqual(initial.runs);
    expect(next.selectedRunId).toBe("a");
    expect(next.refreshError).toBe("Network error");
  });

  it("dismisses the refresh error without touching history or selection", () => {
    const withError: HistoryRefreshState = { ...initial, refreshError: "Network error" };
    const next = reduceHistoryRefresh(withError, { type: "dismiss-error" });
    expect(next.refreshError).toBeNull();
    expect(next.runs).toEqual(initial.runs);
  });

  it("a subsequent successful retry updates history without resetting the selection", () => {
    const afterFailure = reduceHistoryRefresh(initial, { type: "refresh-failure", message: "Network error" });
    const afterRetry = reduceHistoryRefresh(afterFailure, { type: "refresh-success", runs: [run({ id: "a" }), run({ id: "c" })] });
    expect(afterRetry.selectedRunId).toBe("a");
    expect(afterRetry.refreshError).toBeNull();
    expect(afterRetry.runs.map((r) => r.id)).toEqual(["a", "c"]);
  });
});

describe("#276 groupReportSections", () => {
  function step(overrides: Partial<StepResult>): StepResult {
    return { id: "s", type: "payment", status: "passed", message: "", ...overrides };
  }
  function assertion(overrides: Partial<AssertionResult>): AssertionResult {
    return { type: "accountExists", status: "passed", expected: true, actual: true, message: "", ...overrides };
  }

  it("groups a changeTrust step under setup and a payment step under execution, preserving order", () => {
    const grouped = groupReportSections({
      steps: [step({ id: "trust", type: "changeTrust" }), step({ id: "pay1", type: "payment" }), step({ id: "pay2", type: "payment" })],
      assertions: [],
    });
    expect(grouped.setup.map((s) => s.id)).toEqual(["trust"]);
    expect(grouped.execution.map((s) => s.id)).toEqual(["pay1", "pay2"]);
  });

  it("puts all assertions under verification, preserving order", () => {
    const grouped = groupReportSections({
      steps: [],
      assertions: [assertion({ message: "first" }), assertion({ message: "second" })],
    });
    expect(grouped.verification.map((a) => a.message)).toEqual(["first", "second"]);
  });

  it("always returns all three groups, even when empty", () => {
    const grouped = groupReportSections({ steps: [], assertions: [] });
    expect(grouped).toEqual({ setup: [], execution: [], verification: [] });
  });

  it("never reorders items within a phase relative to the original report", () => {
    const steps = [step({ id: "a", type: "payment" }), step({ id: "b", type: "changeTrust" }), step({ id: "c", type: "payment" })];
    const grouped = groupReportSections({ steps, assertions: [] });
    expect(grouped.execution.map((s) => s.id)).toEqual(["a", "c"]);
    expect(grouped.setup.map((s) => s.id)).toEqual(["b"]);
  });
});
