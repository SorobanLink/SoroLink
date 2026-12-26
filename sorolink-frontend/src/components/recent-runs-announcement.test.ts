import { describe, expect, it } from "vitest";
import { describeRecentRunsForAnnouncement } from "./dashboard";
import { type RunReport } from "@/lib/api";

function run(overrides: Partial<RunReport> = {}): RunReport {
  return {
    id: "run-1",
    scenarioId: "xlm-payment",
    scenarioVersion: "1.0.0",
    status: "passed",
    createdAt: "2026-01-01T00:00:00.000Z",
    steps: [],
    assertions: [],
    ...overrides,
  } as RunReport;
}

describe("#274 describeRecentRunsForAnnouncement", () => {
  it("announces an empty-session message with no runs", () => {
    expect(describeRecentRunsForAnnouncement([])).toBe("No completed runs yet.");
  });

  it("announces the count and most recent run for a single entry", () => {
    const message = describeRecentRunsForAnnouncement([run({ scenarioId: "xlm-payment", status: "passed" })]);
    expect(message).toBe("1 recent run. Most recent: xlm-payment, passed.");
  });

  it("uses plural 'runs' and reflects the newest entry first", () => {
    const message = describeRecentRunsForAnnouncement([
      run({ id: "run-2", scenarioId: "missing-trustline", status: "failed" }),
      run({ id: "run-1", scenarioId: "xlm-payment", status: "passed" }),
    ]);
    expect(message).toBe("2 recent runs. Most recent: missing-trustline, failed.");
  });

  it("produces a stable, identical message for an unchanged list (no duplicate announcement)", () => {
    const runs = [run({ id: "run-1" })];
    expect(describeRecentRunsForAnnouncement(runs)).toBe(describeRecentRunsForAnnouncement([...runs]));
  });

  it("produces a different message when the latest run's status changes", () => {
    const before = describeRecentRunsForAnnouncement([run({ id: "run-1", status: "running" as RunReport["status"] })]);
    const after = describeRecentRunsForAnnouncement([run({ id: "run-1", status: "passed" })]);
    expect(before).not.toBe(after);
  });
});
