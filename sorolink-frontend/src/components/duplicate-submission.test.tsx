import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Dashboard } from "./dashboard";
import * as api from "@/lib/api";
import { type RunReport } from "@/lib/api";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(),
}));

const scenarios: api.ScenarioSummary[] = [
  { id: "xlm-payment", version: "1.0.0", name: "XLM payment", description: "Send XLM.", contentHash: "hash1" },
];

function run(overrides: Partial<RunReport> = {}): RunReport {
  return {
    id: "run-1",
    scenarioId: "xlm-payment",
    scenarioVersion: "1.0.0",
    scenarioSchemaVersion: 1,
    scenarioContentHash: "hash1",
    network: "testnet",
    status: "running",
    createdAt: new Date().toISOString(),
    steps: [],
    assertions: [],
    summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0 },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("#271 prevent duplicate submissions from rapid run clicks", () => {
  it("starts only one run when the run button is activated twice before the first request resolves", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(scenarios);
    let resolveStart!: (value: RunReport) => void;
    const deferred = new Promise<RunReport>((resolve) => { resolveStart = resolve; });
    const startRunSpy = vi.spyOn(api, "startRun").mockReturnValue(deferred);

    render(<Dashboard />);
    await screen.findByText("XLM payment");
    fireEvent.click(document.getElementById("scenario-card-xlm-payment")!);

    const runButton = await screen.findByRole("button", { name: /run on testnet/i });

    // Two rapid activations in the same tick, before any re-render can
    // apply the `disabled` attribute.
    fireEvent.click(runButton);
    fireEvent.click(runButton);

    expect(startRunSpy).toHaveBeenCalledTimes(1);

    resolveStart(run());
    await screen.findAllByText(/running/i);
  });

  it("reuses the same idempotency key for a retry of the same request after a failure", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(scenarios);
    const startRunSpy = vi.spyOn(api, "startRun")
      .mockRejectedValueOnce(new Error("network error"))
      .mockResolvedValueOnce(run());

    render(<Dashboard />);
    await screen.findByText("XLM payment");
    fireEvent.click(document.getElementById("scenario-card-xlm-payment")!);

    const runButton = await screen.findByRole("button", { name: /run on testnet/i });
    fireEvent.click(runButton);
    await screen.findByText(/network error/i);

    fireEvent.click(await screen.findByRole("button", { name: /run on testnet/i }));
    await screen.findAllByText(/running/i);

    expect(startRunSpy).toHaveBeenCalledTimes(2);
    const firstKey = startRunSpy.mock.calls[0]![1];
    const secondKey = startRunSpy.mock.calls[1]![1];
    expect(secondKey).toBe(firstKey);
  });
});
