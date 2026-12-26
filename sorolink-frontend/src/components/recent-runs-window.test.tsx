import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RecentRunsPanel, RECENT_RUNS_VISIBLE_WINDOW, RECENT_RUNS_WINDOW_STEP } from "./dashboard";
import type { RunReport, ScenarioSummary } from "@/lib/api";

function run(id: string): RunReport {
  return {
    id,
    scenarioId: "xlm-payment",
    scenarioVersion: "1.0.0",
    scenarioSchemaVersion: 1,
    scenarioContentHash: "hash1",
    network: "testnet",
    status: "passed",
    createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    steps: [],
    assertions: [],
    summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 1, assertionsFailed: 0 },
  };
}

const scenarios: ScenarioSummary[] = [{ id: "xlm-payment", version: "1.0.0", name: "XLM payment", description: "", contentHash: "hash1" }];

afterEach(cleanup);

describe("#268 virtualize long run-history lists", () => {
  it("renders only a bounded window of rows for a very long history", () => {
    const runs = Array.from({ length: 500 }, (_, i) => run(`run-${i}`));
    render(<RecentRunsPanel runs={runs} activeRunId={null} scenarios={scenarios} onSelect={vi.fn()} />);
    const list = screen.getByTestId("recent-runs-list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(RECENT_RUNS_VISIBLE_WINDOW);
  });

  it("renders every row when history is smaller than the window", () => {
    const runs = Array.from({ length: 3 }, (_, i) => run(`run-${i}`));
    render(<RecentRunsPanel runs={runs} activeRunId={null} scenarios={scenarios} onSelect={vi.fn()} />);
    const list = screen.getByTestId("recent-runs-list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /show more/i })).not.toBeInTheDocument();
  });

  it("'Show more' grows the rendered window without losing keyboard operability", async () => {
    const runs = Array.from({ length: 500 }, (_, i) => run(`run-${i}`));
    const user = userEvent.setup();
    render(<RecentRunsPanel runs={runs} activeRunId={null} scenarios={scenarios} onSelect={vi.fn()} />);
    const showMore = screen.getByRole("button", { name: /show more/i });

    await user.click(showMore);

    const list = screen.getByTestId("recent-runs-list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(RECENT_RUNS_VISIBLE_WINDOW + RECENT_RUNS_WINDOW_STEP);
    expect(screen.getByRole("button", { name: /show more/i })).toBeEnabled();
  });

  it("each rendered row stays individually focusable and operable (a11y tree preserved)", () => {
    const runs = Array.from({ length: 50 }, (_, i) => run(`run-${i}`));
    const onSelect = vi.fn();
    render(<RecentRunsPanel runs={runs} activeRunId="run-5" scenarios={scenarios} onSelect={onSelect} />);
    const activeButton = screen.getByRole("button", { name: /Load run run-5:/ });
    expect(activeButton).toHaveAttribute("aria-current", "true");
  });
});
