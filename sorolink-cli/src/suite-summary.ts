/**
 * Suite-level duration and outcome summary for CLI scenario runs.
 *
 * Uses a monotonic clock (performance.now by default) so elapsed suite time is
 * unaffected by wall-clock adjustments. Per-scenario durations are retained
 * when the runner reports them.
 */

export type TerminalStatus = "passed" | "failed" | "skipped" | "error";

export interface ScenarioOutcome {
  id: string;
  status: TerminalStatus;
  /** Per-scenario duration in milliseconds, when available. */
  durationMs?: number;
}

export interface SuiteSummary {
  /** Total elapsed suite time in milliseconds, measured with a monotonic clock. */
  elapsedMs: number;
  /** Counts of scenarios by terminal status. */
  counts: Record<TerminalStatus, number>;
  /** Total number of scenarios in the suite. */
  total: number;
  /** Per-scenario durations retained when available. */
  durations: Array<{ id: string; durationMs: number }>;
}

export type MonotonicClock = () => number;

export const defaultMonotonicClock: MonotonicClock = () => performance.now();

const TERMINAL_STATUSES: readonly TerminalStatus[] = ["passed", "failed", "skipped", "error"];

function emptyCounts(): Record<TerminalStatus, number> {
  return { passed: 0, failed: 0, skipped: 0, error: 0 };
}

/**
 * Summarize a suite of scenario outcomes.
 *
 * @param outcomes Scenario outcomes in completion order.
 * @param elapsedMs Total elapsed suite time in milliseconds (monotonic).
 */
export function summarizeSuite(
  outcomes: readonly ScenarioOutcome[],
  elapsedMs: number,
): SuiteSummary {
  const counts = emptyCounts();
  const durations: Array<{ id: string; durationMs: number }> = [];

  for (const outcome of outcomes) {
    if (TERMINAL_STATUSES.includes(outcome.status)) {
      counts[outcome.status] += 1;
    }
    if (typeof outcome.durationMs === "number" && Number.isFinite(outcome.durationMs)) {
      durations.push({ id: outcome.id, durationMs: outcome.durationMs });
    }
  }

  return {
    elapsedMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0,
    counts,
    total: outcomes.length,
    durations,
  };
}

/**
 * Run a suite while measuring total elapsed time with a monotonic clock.
 * Works for empty suites (elapsed time still measured, all counts zero).
 */
export async function runSuiteWithSummary<T extends ScenarioOutcome>(
  run: () => Promise<readonly T[]> | readonly T[],
  clock: MonotonicClock = defaultMonotonicClock,
): Promise<{ outcomes: readonly T[]; summary: SuiteSummary }> {
  const start = clock();
  const outcomes = await run();
  const end = clock();
  const elapsedMs = Math.max(0, end - start);
  return { outcomes, summary: summarizeSuite(outcomes, elapsedMs) };
}

/** Format a suite summary as a human-readable block for CLI output. */
export function formatSuiteSummary(summary: SuiteSummary): string {
  const lines = [
    `Suite duration: ${summary.elapsedMs.toFixed(2)}ms`,
    `Scenarios: ${summary.total} total (${summary.counts.passed} passed, ${summary.counts.failed} failed, ${summary.counts.skipped} skipped, ${summary.counts.error} error)`,
  ];
  if (summary.durations.length > 0) {
    lines.push("Per-scenario durations:");
    for (const entry of summary.durations) {
      lines.push(`  ${entry.id}: ${entry.durationMs.toFixed(2)}ms`);
    }
  }
  return lines.join("\n");
}
