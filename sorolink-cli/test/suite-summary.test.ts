import { describe, expect, it } from "vitest";
import {
  formatSuiteSummary,
  runSuiteWithSummary,
  summarizeSuite,
  type ScenarioOutcome,
} from "../src/suite-summary.js";

function fakeClock(values: number[]): () => number {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)]!;
}

describe("suite summary", () => {
  it("reports zero counts and measured elapsed time for an empty suite", async () => {
    const clock = fakeClock([100, 145]);
    const { outcomes, summary } = await runSuiteWithSummary(() => [], clock);

    expect(outcomes).toEqual([]);
    expect(summary.elapsedMs).toBe(45);
    expect(summary.total).toBe(0);
    expect(summary.counts).toEqual({ passed: 0, failed: 0, skipped: 0, error: 0 });
    expect(summary.durations).toEqual([]);
  });

  it("counts mixed outcomes and retains per-scenario durations", async () => {
    const outcomes: ScenarioOutcome[] = [
      { id: "a", status: "passed", durationMs: 12.5 },
      { id: "b", status: "failed", durationMs: 30 },
      { id: "c", status: "passed" },
      { id: "d", status: "skipped" },
      { id: "e", status: "error", durationMs: 7 },
    ];
    const clock = fakeClock([1000, 1100]);
    const result = await runSuiteWithSummary(() => outcomes, clock);

    expect(result.summary.elapsedMs).toBe(100);
    expect(result.summary.total).toBe(5);
    expect(result.summary.counts).toEqual({ passed: 2, failed: 1, skipped: 1, error: 1 });
    expect(result.summary.durations).toEqual([
      { id: "a", durationMs: 12.5 },
      { id: "b", durationMs: 30 },
      { id: "e", durationMs: 7 },
    ]);
  });

  it("clamps negative elapsed time to zero", () => {
    const summary = summarizeSuite([], -5);
    expect(summary.elapsedMs).toBe(0);
  });

  it("formats a summary including per-scenario durations", () => {
    const summary = summarizeSuite(
      [
        { id: "a", status: "passed", durationMs: 10 },
        { id: "b", status: "failed" },
      ],
      25,
    );
    const text = formatSuiteSummary(summary);
    expect(text).toContain("Suite duration: 25.00ms");
    expect(text).toContain("2 total (1 passed, 1 failed, 0 skipped, 0 error)");
    expect(text).toContain("a: 10.00ms");
  });
});
