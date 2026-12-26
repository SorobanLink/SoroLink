import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dashboard, QUICK_START_URL, SCENARIO_SKELETON_ROWS, compareVersions, filterScenario, formatStepDuration, getPollingDelay, truncateHash } from "./dashboard";
import * as api from "@/lib/api";
import { type RunReport } from "@/lib/api";

// --- URL Restoration Mocks ---
const mockPush = vi.fn();
const mockReplace = vi.fn();
let mockSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => "/dashboard",
  useSearchParams: () => mockSearchParams,
}));
// -----------------------------

const mockScenarios: api.ScenarioSummary[] = [
  {
    id: "xlm-payment",
    version: "1.0.0",
    name: "XLM payment",
    description: "Fund two Testnet accounts, send XLM, and verify the recipient balance.",
    contentHash: "hash1",
  },
  {
    id: "issued-asset-payment",
    version: "1.0.0",
    name: "Issued asset payment",
    description: "Issue TESTUSD and send it to a recipient through a trustline.",
    contentHash: "hash2",
  },
  {
    id: "missing-trustline",
    version: "1.0.0",
    name: "Missing trustline",
    description: "Verify that an asset payment fails when the recipient has no trustline.",
    contentHash: "hash3",
  },
];

const mockRun: RunReport = {
  id: "run-123",
  scenarioId: "test-scenario",
  scenarioVersion: "1.0.0",
  scenarioSchemaVersion: 1,
  scenarioContentHash: "hash",
  network: "testnet",
  status: "passed",
  createdAt: new Date().toISOString(),
  steps: [],
  assertions: [],
  summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0 },
};

const mixedOutcomeRun: RunReport = {
  ...mockRun,
  status: "failed",
  steps: [
    { id: "create-account", type: "create_account", status: "passed", message: "PASSING STEP MESSAGE" },
    { id: "send-payment", type: "payment", status: "failed", message: "FAILING STEP MESSAGE" },
  ],
  assertions: [
    { type: "balance", status: "passed", expected: "100", actual: "100", message: "PASSING ASSERTION MESSAGE" },
    { type: "payment", status: "failed", expected: "50", actual: "0", message: "FAILING ASSERTION MESSAGE" },
  ],
  summary: { stepsPassed: 1, stepsFailed: 1, assertionsPassed: 1, assertionsFailed: 1 },
};

const allPassRun: RunReport = {
  ...mockRun,
  steps: [{ id: "create-account", type: "create_account", status: "passed", message: "ALL PASS STEP MESSAGE" }],
  assertions: [{ type: "balance", status: "passed", expected: "100", actual: "100", message: "ALL PASS ASSERTION MESSAGE" }],
  summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 1, assertionsFailed: 0 },
};

const timedOutRun: RunReport = {
  ...allPassRun,
  status: "failed",
  error: {
    code: "RUN_TIMEOUT",
    message: "The run exceeded its time limit.",
    category: "timeout",
    retryable: false,
  },
};

function changeDocumentVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

function changeConnectionState(online: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: online });
  window.dispatchEvent(new Event(online ? "online" : "offline"));
}

describe("filterScenario helper", () => {
  it("includes all scenarios when filter is 'all'", () => {
    mockScenarios.forEach((scenario) => {
      expect(filterScenario(scenario, "all")).toBe(true);
    });
  });


  it("filters XLM scenarios correctly", () => {
    expect(filterScenario(mockScenarios[0], "xlm")).toBe(true);
    expect(filterScenario(mockScenarios[1], "xlm")).toBe(false);
    expect(filterScenario(mockScenarios[2], "xlm")).toBe(false);
  });

  it("filters Issued Asset scenarios correctly", () => {
    expect(filterScenario(mockScenarios[0], "issued-asset")).toBe(false);
    expect(filterScenario(mockScenarios[1], "issued-asset")).toBe(true);
    expect(filterScenario(mockScenarios[2], "issued-asset")).toBe(false);
  });

  it("filters Expected Failure scenarios correctly", () => {
    expect(filterScenario(mockScenarios[0], "expected-failure")).toBe(false);
    expect(filterScenario(mockScenarios[1], "expected-failure")).toBe(false);
    expect(filterScenario(mockScenarios[2], "expected-failure")).toBe(true);
  });
});

describe("Dashboard component scenario filtering", () => {
  beforeEach(() => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });


  it("renders all scenarios by default with 'All' filter active", async () => {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const allTab = screen.getByRole("tab", { name: "All" });
    expect(allTab.getAttribute("aria-selected")).toBe("true");
    expect(allTab.getAttribute("tabindex")).toBe("0");
    expect(screen.getByRole("tab", { name: "XLM" }).getAttribute("tabindex")).toBe("-1");

    const panel = screen.getByRole("tabpanel");
    expect(panel.id).toBe(allTab.getAttribute("aria-controls"));
    expect(panel.getAttribute("aria-labelledby")).toBe(allTab.id);

    expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Issued asset payment").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
  });

  it("moves focus between filters with arrows without activating until Enter", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const allTab = screen.getByRole("tab", { name: "All" });
    const xlmTab = screen.getByRole("tab", { name: "XLM" });
    const failureTab = screen.getByRole("tab", { name: "Expected Failure" });

    allTab.focus();
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(failureTab);
    expect(allTab.getAttribute("aria-selected")).toBe("true");

    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(allTab);
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(xlmTab);
    expect(allTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("03 AVAILABLE")).toBeDefined();

    await user.keyboard("{Enter}");
    expect(xlmTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
  });

  it("moves focus to the first and last filter with Home and End, then activates with Space", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const allTab = screen.getByRole("tab", { name: "All" });
    const failureTab = screen.getByRole("tab", { name: "Expected Failure" });

    allTab.focus();
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(failureTab);
    expect(allTab.getAttribute("aria-selected")).toBe("true");

    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(allTab);
    await user.keyboard("{End}");
    await user.keyboard("{Space}");

    expect(failureTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
  });

  it("enters the tab list on its active filter when tabbing backward from search", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const xlmTab = screen.getByRole("tab", { name: "XLM" });
    await user.click(xlmTab);
    screen.getByRole("searchbox", { name: "Search scenarios by name, ID, or description" }).focus();
    await user.tab({ shift: true });

    expect(document.activeElement).toBe(xlmTab);
    expect(xlmTab.getAttribute("tabindex")).toBe("0");
  });

  it("filters scenarios when clicking 'XLM'", async () => {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const xlmTab = screen.getByRole("tab", { name: "XLM" });
    fireEvent.click(xlmTab);

    expect(xlmTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    expect(screen.queryByText("Issued asset payment")).toBeNull();
    expect(screen.queryByText("Missing trustline")).toBeNull();
  });

  it("filters scenarios when clicking 'Issued Asset'", async () => {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const issuedTab = screen.getByRole("tab", { name: "Issued Asset" });
    fireEvent.click(issuedTab);

    expect(issuedTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.queryByText("XLM payment")).toBeNull();
    expect(screen.getAllByText("Issued asset payment").length).toBeGreaterThan(0);
    expect(screen.queryByText("Missing trustline")).toBeNull();
  });

  it("filters scenarios when clicking 'Expected Failure'", async () => {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const failureTab = screen.getByRole("tab", { name: "Expected Failure" });
    fireEvent.click(failureTab);

    expect(failureTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.queryByText("XLM payment")).toBeNull();
    expect(screen.queryByText("Issued asset payment")).toBeNull();
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
  });

  it("displays empty results message when no scenarios match filter", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue([mockScenarios[0]]); // Only XLM scenario

    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    });

    const failureTab = screen.getByRole("tab", { name: "Expected Failure" });
    fireEvent.click(failureTab);

    expect(screen.getByText("00 AVAILABLE")).toBeDefined();
    expect(screen.getByText("No scenarios found")).toBeDefined();
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
  });
});

describe("Dashboard report filtering", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams("?runId=run-123");
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("filters mixed step and assertion outcomes without changing run totals", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(mixedOutcomeRun);

    render(<Dashboard />);
    await screen.findByText("PASSING STEP MESSAGE");
    const reportFilters = within(screen.getByRole("group", { name: "Report filter" }));

    fireEvent.click(reportFilters.getByRole("button", { name: "Failed" }));

    expect(reportFilters.getByRole("button", { name: "Failed" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("PASSING STEP MESSAGE").closest(".report-row")).toHaveAttribute("hidden");
    expect(screen.getByText("PASSING ASSERTION MESSAGE").closest(".report-row")).toHaveAttribute("hidden");
    expect(screen.getByText("FAILING STEP MESSAGE")).toBeDefined();
    expect(screen.getByText("FAILING ASSERTION MESSAGE")).toBeDefined();
    expect(screen.getByText("Steps passed").parentElement?.querySelector("dd")?.textContent).toBe("1");
    expect(screen.getByText("Steps failed").parentElement?.querySelector("dd")?.textContent).toBe("1");
    expect(screen.getByText("Assertions passed").parentElement?.querySelector("dd")?.textContent).toBe("1");
    expect(screen.getByText("Assertions failed").parentElement?.querySelector("dd")?.textContent).toBe("1");
  });

  it("shows a distinct empty state when an all-pass report has no failed checks", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(allPassRun);

    render(<Dashboard />);
    await screen.findByText("ALL PASS STEP MESSAGE");
    const reportFilters = within(screen.getByRole("group", { name: "Report filter" }));
    fireEvent.click(reportFilters.getByRole("button", { name: "Failed" }));

    expect(screen.getByText("No failed checks")).toBeDefined();
    expect(screen.getByText("No steps or assertions are currently marked as failed.")).toBeDefined();
    expect(screen.getByText("ALL PASS STEP MESSAGE").closest(".report-row")).toHaveAttribute("hidden");
    expect(screen.getByText("ALL PASS ASSERTION MESSAGE").closest(".report-row")).toHaveAttribute("hidden");
  });

  it("keeps run-level timeout errors visible with no failed rows", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(timedOutRun);

    render(<Dashboard />);
    await screen.findByText("RUN_TIMEOUT");
    expect(screen.getByText("ALL PASS STEP MESSAGE")).toBeDefined();
    const reportFilters = within(screen.getByRole("group", { name: "Report filter" }));
    fireEvent.click(reportFilters.getByRole("button", { name: "Failed" }));

    expect(screen.getByText("No failed checks")).toBeDefined();
    expect(screen.getByText("The run timed out before any step or assertion was marked as failed.")).toBeDefined();
    expect(screen.getByText("RUN_TIMEOUT")).toBeDefined();
    expect(screen.getByText("The run exceeded its time limit.")).toBeDefined();
    expect(screen.getByText("ALL PASS STEP MESSAGE").closest(".report-row")).toHaveAttribute("hidden");
  });

  it("opens the browser print flow for a terminal report", async () => {
    const printMock = vi.spyOn(window, "print").mockImplementation(() => undefined);
    vi.spyOn(api, "getRun").mockResolvedValue(mixedOutcomeRun);

    render(<Dashboard />);
    await screen.findByText("FAILING STEP MESSAGE");
    fireEvent.click(screen.getByRole("button", { name: "Print report" }));

    expect(printMock).toHaveBeenCalledOnce();
  });
});

describe("Dashboard step elapsed time (#28)", () => {
  const timedRun: RunReport = {
    ...mockRun,
    status: "passed",
    steps: [
      { id: "fund-accounts", type: "fundAccounts", status: "passed", message: "FUNDED MESSAGE", durationMs: 1_234 },
      { id: "send-payment", type: "payment", status: "passed", message: "PAYMENT MESSAGE", ledger: 42, durationMs: 50 },
      { id: "legacy-step", type: "payment", status: "passed", message: "LEGACY MESSAGE" },
    ],
    summary: { stepsPassed: 3, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0 },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams("?runId=run-123");
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("formats step durations in seconds with one decimal place", () => {
    expect(formatStepDuration(1_234)).toBe("1.2 s");
    expect(formatStepDuration(1_250)).toBe("1.3 s");
    expect(formatStepDuration(50)).toBe("0.1 s");
    expect(formatStepDuration(0)).toBe("0.0 s");
    expect(formatStepDuration(65_000)).toBe("65.0 s");
  });

  it("returns null for missing or malformed durations", () => {
    expect(formatStepDuration(undefined)).toBeNull();
    expect(formatStepDuration(-1)).toBeNull();
    expect(formatStepDuration(Number.NaN)).toBeNull();
    expect(formatStepDuration("1200")).toBeNull();
  });

  it("shows each step's elapsed time in its report row", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(timedRun);

    render(<Dashboard />);
    await screen.findByText("FUNDED MESSAGE");

    const fundRow = screen.getByText("FUNDED MESSAGE").closest(".report-row") as HTMLElement;
    const paymentRow = screen.getByText("PAYMENT MESSAGE").closest(".report-row") as HTMLElement;
    expect(within(fundRow).getByTestId("step-elapsed-fund-accounts")).toHaveTextContent("1.2 s");
    expect(within(paymentRow).getByTestId("step-elapsed-send-payment")).toHaveTextContent("0.1 s");
    expect(within(paymentRow).getByText("L#42")).toBeDefined();
  });

  it("omits elapsed time for steps from older reports without timing", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(timedRun);

    render(<Dashboard />);
    await screen.findByText("LEGACY MESSAGE");

    const legacyRow = screen.getByText("LEGACY MESSAGE").closest(".report-row") as HTMLElement;
    expect(within(legacyRow).queryByTestId("step-elapsed-legacy-step")).toBeNull();
  });
});

describe("Dashboard component catalogue loading and retry", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("handles initial failure and repeated failure", async () => {
    const listScenariosMock = vi.spyOn(api, "listScenarios").mockRejectedValue(new Error("Network Error"));

    render(<Dashboard />);
    
    // Wait for the failure to render
    await waitFor(() => {
      expect(screen.getByText("Couldn't load scenarios")).toBeDefined();
    });
    expect(screen.getByText("Network Error")).toBeDefined();
    
    const retryButton = screen.getByRole("button", { name: "Retry" });
    
    // Repeated failure
    listScenariosMock.mockRejectedValueOnce(new Error("Still Failed"));
    fireEvent.click(retryButton);
    
    await waitFor(() => {
      expect(screen.getByText("Still Failed")).toBeDefined();
    });
  });

  it("handles successful retry after failure", async () => {
    const listScenariosMock = vi.spyOn(api, "listScenarios").mockRejectedValueOnce(new Error("Network Error"));
    
    render(<Dashboard />);
    
    await waitFor(() => {
      expect(screen.getByText("Couldn't load scenarios")).toBeDefined();
    });
    
    // Setup for success
    listScenariosMock.mockResolvedValueOnce(mockScenarios);
    
    const retryButton = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryButton);
    
    // Should clear error and show scenarios
    await waitFor(() => {
      expect(screen.queryByText("Couldn't load scenarios")).toBeNull();
      expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    });
  });

  it("shows a descriptive error with a working Retry when the scenario fetch returns a non-2xx status", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: "DATABASE_UNAVAILABLE", message: "The persistent scenario catalogue is temporarily unavailable.", requestId: "req-1", details: [] } }),
        { status: 503, headers: { "content-type": "application/json" } },
      ),
    );

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText("Couldn't load scenarios")).toBeDefined();
    });
    expect(
      screen.getByText("The scenario service responded with HTTP 503: The persistent scenario catalogue is temporarily unavailable. (DATABASE_UNAVAILABLE)"),
    ).toBeDefined();
    expect(screen.getAllByRole("alert").some((element) => element.textContent?.includes("Couldn't load scenarios"))).toBe(true);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: mockScenarios }), { status: 200, headers: { "content-type": "application/json" } }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(screen.queryByText("Couldn't load scenarios")).toBeNull();
      expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows a descriptive error when the scenario fetch returns a non-2xx status without a JSON body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }));

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText("The scenario service responded with HTTP 502: The request failed. (UNKNOWN_ERROR)")).toBeDefined();
    });
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  it("shows a connectivity message when the scenario fetch throws a network error", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("Failed to fetch"));

    render(<Dashboard />);

    await waitFor(() => {
      expect(screen.getByText("Could not reach the scenario service. Check your connection or that the backend is running, then retry.")).toBeDefined();
    });
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  it("displays distinct empty success state", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue([]);
    
    render(<Dashboard />);
    
    await waitFor(() => {
      expect(screen.getByText("No scenarios available")).toBeDefined();
      expect(screen.queryByText("Couldn't load scenarios")).toBeNull();
    });
  });

  it("aborts requests on unmount", () => {
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");
    const { unmount } = render(<Dashboard />);
    unmount();
    expect(abortSpy).toHaveBeenCalled();
  });
});

describe("Dashboard URL Restoration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue([mockScenarios[0]]);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("updates URL with runId without reloading when startRun is called", async () => {
    const startRunMock = vi.spyOn(api, "startRun").mockResolvedValue(mockRun);
    
    render(<Dashboard />);
    
    // Wait for scenarios to load
    const elements = await screen.findAllByText("XLM payment");
    
    // Click scenario to select it
    fireEvent.click(elements[0]);
    
    // Click run
    const runButton = screen.getByRole("button", { name: /Run on Testnet/i });
    fireEvent.click(runButton);
    
    await waitFor(() => {
      expect(startRunMock).toHaveBeenCalledWith("xlm-payment");
    });
    
    expect(mockReplace).toHaveBeenCalledWith("/dashboard?runId=run-123", { scroll: false });
  });

  it("restores run when runId is in URL", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-456");
    const getRunMock = vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, id: "run-456" });
    const startRunMock = vi.spyOn(api, "startRun");
    
    render(<Dashboard />);
    
    // Should show restoring state immediately
    expect(screen.getByText("Restoring run...")).toBeDefined();
    
    // Should call getRun
    expect(getRunMock).toHaveBeenCalledWith("run-456", expect.any(AbortSignal));
    
    // Should display the run ID eventually
    await screen.findByText("run-456");
    expect(startRunMock).not.toHaveBeenCalled(); // Absense of POST request on restore
  });

  it("cancels an in-progress run and disables the cancel action after cancellation", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-running");
    const runningRun = { ...mockRun, id: "run-running", status: "running" as const };
    const cancelledRun = { ...runningRun, status: "cancelled" as const };
    vi.spyOn(api, "getRun").mockResolvedValue(runningRun);
    vi.spyOn(api, "cancelRun").mockResolvedValue(cancelledRun);

    render(<Dashboard />);

    const cancelButton = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(cancelButton);

    await waitFor(() => {
      expect(api.cancelRun).toHaveBeenCalledWith("run-running");
    });
    expect(await screen.findByText("Cancelled")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("shows an error if cancelling a run fails", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-running");
    const runningRun = { ...mockRun, id: "run-running", status: "running" as const };
    vi.spyOn(api, "getRun").mockResolvedValue(runningRun);
    vi.spyOn(api, "cancelRun").mockRejectedValue(new Error("Cancellation failed"));

    render(<Dashboard />);

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(await screen.findByText("Could not cancel run")).toBeDefined();
    expect(screen.getByText("Cancellation failed")).toBeDefined();
  });

  it("shows unavailable state for missing run", async () => {
    mockSearchParams = new URLSearchParams("?runId=invalid-run");
    const getRunMock = vi.spyOn(api, "getRun").mockRejectedValue(new Error("Not found"));
    
    render(<Dashboard />);
    
    // Should show error state
    await screen.findByText("Run not found");
    
    // Clicking dismiss clears URL
    const dismissButton = screen.getByRole("button", { name: /Dismiss/i });
    fireEvent.click(dismissButton);
    
    expect(mockReplace).toHaveBeenCalledWith("/dashboard", { scroll: false });
  });
});

describe("Dashboard Sequential Polling and Recovery", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams("?runId=run-123");
    vi.spyOn(api, "listScenarios").mockResolvedValue([mockScenarios[0]]);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    cleanup();
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(navigator, "onLine");
    vi.restoreAllMocks();
  });

  it("polls sequentially with exponential backoff on transient failures", async () => {
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockRejectedValueOnce(new Error("Network glitch 1"))
      .mockRejectedValueOnce(new Error("Network glitch 2"))
      .mockResolvedValueOnce({ ...mockRun, status: "passed" });

    render(<Dashboard />);

    await act(async () => { await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText("run-123")).toBeDefined(); 

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2); 

    expect(screen.getByText("Monitoring paused")).toBeDefined();
    expect(screen.getByText("Network glitch 1")).toBeDefined();

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3); 

    expect(screen.getByText("Network glitch 2")).toBeDefined();

    await act(async () => { vi.advanceTimersByTime(2000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(4); 

    expect(screen.queryByText("Monitoring paused")).toBeNull();
  });

  it("retains the failed report filter when polling updates the run", async () => {
    const initialRun = { ...mixedOutcomeRun, status: "running" as const };
    const updatedRun = {
      ...initialRun,
      steps: [...initialRun.steps, { id: "verify-ledger", type: "ledger", status: "passed" as const, message: "POLLING UPDATE PASS MESSAGE" }],
    };
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce(initialRun)
      .mockResolvedValueOnce(updatedRun);

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText("PASSING STEP MESSAGE")).toBeDefined();

    const reportFilters = within(screen.getByRole("group", { name: "Report filter" }));
    fireEvent.click(reportFilters.getByRole("button", { name: "Failed" }));
    expect(screen.getByText("FAILING STEP MESSAGE")).toBeDefined();
    expect(screen.getByText("PASSING STEP MESSAGE").closest(".report-row")).toHaveAttribute("hidden");

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });

    expect(getRunMock).toHaveBeenCalledTimes(2);
    expect(reportFilters.getByRole("button", { name: "Failed" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("FAILING STEP MESSAGE")).toBeDefined();
    expect(screen.getByText("POLLING UPDATE PASS MESSAGE").closest(".report-row")).toHaveAttribute("hidden");
  });

  it("stops scheduling while hidden and refreshes immediately when visible", async () => {
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockResolvedValueOnce({ ...mockRun, status: "pending", createdAt: "2026-01-01T00:00:00.000Z" })
      .mockResolvedValueOnce({ ...mockRun, status: "pending", createdAt: "2026-01-02T00:00:00.000Z" });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);

    act(() => { changeDocumentVisibility("hidden"); });
    await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);

    await act(async () => { changeDocumentVisibility("visible"); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);

    await act(async () => { vi.advanceTimersByTime(999); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
  });

  it("pauses polling offline and performs one immediate refresh when reconnected", async () => {
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockResolvedValueOnce({ ...mockRun, status: "pending", createdAt: "2026-01-01T00:00:00.000Z" })
      .mockResolvedValueOnce({ ...mockRun, status: "pending", createdAt: "2026-01-02T00:00:00.000Z" });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);

    act(() => { changeConnectionState(false); });
    const offlineMessage = screen.getByText(/You are offline/);
    expect(offlineMessage.getAttribute("role")).toBe("status");

    await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText("run-123")).toBeDefined();

    await act(async () => { changeConnectionState(true); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/You are offline/)).toBeNull();

    await act(async () => { vi.advanceTimersByTime(999); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
  });

  it("aborts an in-flight poll when offline and does not apply its stale result", async () => {
    let resolveInFlight!: (value: RunReport) => void;
    let inFlightSignal: AbortSignal | undefined;
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockImplementationOnce((_runId, signal) => {
        inFlightSignal = signal;
        return new Promise((resolve) => { resolveInFlight = resolve; });
      })
      .mockResolvedValueOnce({ ...mockRun, status: "passed" });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);

    act(() => { changeConnectionState(false); });
    expect(inFlightSignal?.aborted).toBe(true);

    await act(async () => {
      resolveInFlight({ ...mockRun, id: "stale-run", status: "failed" });
      await Promise.resolve();
    });
    expect(screen.queryByText("stale-run")).toBeNull();
    expect(screen.getByText("run-123")).toBeDefined();

    await act(async () => { changeConnectionState(true); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText("Passed").length).toBeGreaterThan(0);
  });

  it("aborts an in-flight refresh on hide and ignores its stale result", async () => {
    let resolveInFlight!: (value: RunReport) => void;
    let inFlightSignal: AbortSignal | undefined;
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockImplementationOnce((_runId, signal) => {
        inFlightSignal = signal;
        return new Promise((resolve) => { resolveInFlight = resolve; });
      })
      .mockResolvedValueOnce({ ...mockRun, status: "passed" });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);

    act(() => { changeDocumentVisibility("hidden"); });
    expect(inFlightSignal?.aborted).toBe(true);

    await act(async () => {
      resolveInFlight({ ...mockRun, id: "stale-run", status: "failed" });
      await Promise.resolve();
    });
    expect(screen.getAllByText("Pending").length).toBeGreaterThan(0);
    expect(screen.queryByText("stale-run")).toBeNull();

    await act(async () => { changeDocumentVisibility("visible"); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText("Passed").length).toBeGreaterThan(0);

    act(() => { changeDocumentVisibility("hidden"); });
    act(() => { changeDocumentVisibility("visible"); });
    await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
  });

  it("removes the visibility listener and scheduled timer on unmount", async () => {
    const addListener = vi.spyOn(document, "addEventListener");
    const removeListener = vi.spyOn(document, "removeEventListener");
    const addWindowListener = vi.spyOn(window, "addEventListener");
    const removeWindowListener = vi.spyOn(window, "removeEventListener");
    const getRunMock = vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, status: "pending" });
    const { unmount } = render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const visibilityListener = addListener.mock.calls.find(([type]) => type === "visibilitychange")?.[1];
    expect(visibilityListener).toBeDefined();
    const offlineListener = addWindowListener.mock.calls.find(([type]) => type === "offline")?.[1];
    const onlineListener = addWindowListener.mock.calls.find(([type]) => type === "online")?.[1];
    expect(offlineListener).toBeDefined();
    expect(onlineListener).toBeDefined();
    const callsBeforeUnmount = getRunMock.mock.calls.length;

    unmount();
    expect(removeListener).toHaveBeenCalledWith("visibilitychange", visibilityListener);
    expect(removeWindowListener).toHaveBeenCalledWith("offline", offlineListener);
    expect(removeWindowListener).toHaveBeenCalledWith("online", onlineListener);
    await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(callsBeforeUnmount);
  });

  it("stops polling and clears run when RUN_NOT_FOUND occurs", async () => {
    const notFoundError = new api.ApiError("Not Found", "RUN_NOT_FOUND");
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockRejectedValueOnce(notFoundError);

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("run-123")).toBeDefined();

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });

    expect(screen.getByText("Couldn't complete the request")).toBeDefined();
    expect(screen.getByText("The requested run could not be found. It may have expired.")).toBeDefined();

    expect(mockReplace).toHaveBeenCalledWith("/dashboard", { scroll: false });

    const callCount = getRunMock.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(10000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(callCount);
  });

  it("exposes Resume Monitoring button when retries are exhausted", async () => {
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" });

    for (let i = 0; i < 5; i++) {
      getRunMock.mockRejectedValueOnce(new Error(`Fail ${i}`));
    }

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("run-123")).toBeDefined();

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(2000); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(4000); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(8000); await Promise.resolve(); });

    const resumeBtn = screen.getByRole("button", { name: "Resume Monitoring" });
    expect(resumeBtn).toBeDefined();
    
    const callCount = getRunMock.mock.calls.length;
    expect(callCount).toBe(6); 
    await act(async () => { vi.advanceTimersByTime(20000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(6); 

    getRunMock.mockResolvedValueOnce({ ...mockRun, status: "pending" });
    act(() => { fireEvent.click(resumeBtn); });

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(7);
  });

});
describe("Scenario definition preview, rate limiting, and ARIA announcements (#32, #39, #42)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders polite ARIA live region for screen readers (#42)", async () => {
    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    const liveRegion = document.getElementById("run-live-region");
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.getAttribute("role")).toBe("status");
    expect(liveRegion?.getAttribute("aria-live")).toBe("polite");
  });

  it("opens scenario preview panel and fetches detail when Details button is clicked (#32)", async () => {
    const mockDetail: api.ScenarioDetail = {
      id: "xlm-payment",
      version: "1.0.0",
      name: "XLM payment",
      description: "Detailed description of XLM payment.",
      contentHash: "hash-full-123456789",
      network: "testnet",
      schemaVersion: 1,
      accounts: [{ id: "acc1", label: "Sender" }],
      assets: [{ code: "XLM", issuer: "native" }],
      steps: [{ id: "step1", description: "Send payment" }],
      assertions: [{ id: "ast1", description: "Balance check" }],
    };
    vi.spyOn(api, "getScenario").mockResolvedValueOnce(mockDetail);

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    const detailsBtn = screen.getByLabelText("Preview definition for XLM payment");
    expect(detailsBtn).toBeDefined();

    await act(async () => {
      fireEvent.click(detailsBtn);
    });

    expect(screen.getByRole("dialog", { name: "Scenario definition preview" })).toBeDefined();
    await waitFor(() => {
      expect(screen.getByText("Detailed description of XLM payment.")).toBeDefined();
      expect(screen.getByText("hash-full-123456789")).toBeDefined();
    });
  });

  it("handles 429 RateLimitError with retry countdown (#39)", async () => {
    vi.spyOn(api, "startRun").mockRejectedValueOnce(
      new api.RateLimitError("Rate limit reached", 429, 15)
    );

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    // Click the scenario card by ID
    const card = document.getElementById("scenario-card-xlm-payment");
    expect(card).not.toBeNull();
    await act(async () => {
      fireEvent.click(card!);
    });

    const runBtn = screen.getByRole("button", { name: /Run on Testnet/i });
    await act(async () => {
      fireEvent.click(runBtn);
    });

    expect(screen.getByText(/Rate limited. Retry in 15s./i)).toBeDefined();
    expect(screen.getByRole("button", { name: /Retry in 15s/i })).toBeDefined();
  });
});

describe("Dashboard Live Elapsed Timer (#41)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    mockSearchParams = new URLSearchParams({ runId: "run-active" });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("displays live ticking elapsed timer for active run and freezes when terminal", async () => {
    const baseTime = new Date("2026-10-16T12:00:00.000Z").getTime();
    vi.setSystemTime(baseTime);

    const activeRun: RunReport = {
      ...mockRun,
      id: "run-active",
      status: "running",
      createdAt: new Date(baseTime).toISOString(),
      completedAt: undefined,
    };

    const terminalRun: RunReport = {
      ...mockRun,
      id: "run-active",
      status: "passed",
      createdAt: new Date(baseTime).toISOString(),
      completedAt: new Date(baseTime + 5000).toISOString(),
    };

    let currentRun: RunReport = activeRun;
    vi.spyOn(api, "getRun").mockImplementation(async () => ({ ...currentRun }));

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    const timer = screen.getByTestId("run-duration");
    expect(timer.textContent).toBe("0s");

    // Advance 3 seconds
    await act(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
    });
    expect(timer.textContent).toBe("3s");

    // Transition to terminal run
    currentRun = terminalRun;
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });

    // Terminal run duration should freeze at 5s
    expect(screen.getByTestId("run-duration").textContent).toBe("5s");

    // Advancing more time should keep it frozen at 5s
    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(screen.getByTestId("run-duration").textContent).toBe("5s");
  });

  it("safely clamps invalid or future timestamps to 0s", async () => {
    const baseTime = new Date("2026-10-16T12:00:00.000Z").getTime();
    vi.setSystemTime(baseTime);

    const futureRun: RunReport = {
      ...mockRun,
      id: "run-future",
      status: "running",
      createdAt: new Date(baseTime + 60000).toISOString(),
      completedAt: undefined,
    };

    vi.spyOn(api, "getRun").mockResolvedValue(futureRun);

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByTestId("run-duration").textContent).toBe("0s");
  });

  it("does not show an expiry hint when metadata is absent", async () => {
    vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
    vi.spyOn(api, "getRun").mockResolvedValue(mockRun);

    render(<Dashboard />);
    await screen.findByText("run-123");

    expect(screen.queryByText(/Best-effort report retention deadline/)).toBeNull();
    expect(screen.getByRole("heading", { name: "Execution report" })).toBeDefined();
  });

  it("shows a localized best-effort expiry hint for a future deadline", async () => {
    vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
    const expiresAt = "2026-10-16T13:00:00.000Z";
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, expiresAt });

    render(<Dashboard />);
    await screen.findByText("run-123");

    const hint = screen.getByText(/Best-effort report retention deadline/);
    expect(hint.textContent).toContain(
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(expiresAt)),
    );
    expect(hint.querySelector("time")?.getAttribute("dateTime")).toBe(expiresAt);
    expect(hint.textContent).toContain("local time");
    expect(hint.textContent).toContain("Retention is not guaranteed");
  });

  it("keeps the loaded report visible and shows the hint after its deadline", async () => {
    vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
    const expiresAt = "2026-10-16T11:00:00.000Z";
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, expiresAt });

    render(<Dashboard />);
    await screen.findByText("run-123");

    expect(screen.getByText(/Best-effort report retention deadline/)).toBeDefined();
    expect(screen.getByRole("heading", { name: "Execution report" })).toBeDefined();
  });

  it("ignores malformed expiry metadata without hiding the report", async () => {
    vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, expiresAt: "not-a-date" });

    render(<Dashboard />);
    await screen.findByText("run-123");

    expect(screen.queryByText(/Best-effort report retention deadline/)).toBeNull();
    expect(screen.getByRole("heading", { name: "Execution report" })).toBeDefined();
  });
});

describe("Dashboard Skip Link (#44)", () => {
  beforeEach(() => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    mockSearchParams = new URLSearchParams();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders a skip link pointing to #main-content and moves focus on activation", async () => {
    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    const skipLink = screen.getByRole("link", { name: "Skip to main content" });
    expect(skipLink).toBeDefined();
    expect(skipLink.getAttribute("href")).toBe("#main-content");

    const mainContent = document.getElementById("main-content");
    expect(mainContent).toBeDefined();
    expect(mainContent?.getAttribute("tabindex")).toBe("-1");

    const focusSpy = vi.spyOn(mainContent!, "focus");
    fireEvent.click(skipLink);
    expect(focusSpy).toHaveBeenCalled();
  });
});

describe("Dashboard Report Download Feedback (#45)", () => {
  beforeEach(() => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    mockSearchParams = new URLSearchParams({ runId: "run-123" });
    if (!window.URL.createObjectURL) {
      window.URL.createObjectURL = vi.fn();
    }
    if (!window.URL.revokeObjectURL) {
      window.URL.revokeObjectURL = vi.fn();
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("handles successful download and releases object URL", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(mockRun);
    const downloadMock = vi.spyOn(api, "downloadReport").mockResolvedValue(mockRun);

    const createUrlSpy = vi.spyOn(window.URL, "createObjectURL").mockReturnValue("blob:mock-url");
    const revokeUrlSpy = vi.spyOn(window.URL, "revokeObjectURL").mockImplementation(() => {});

    render(<Dashboard />);
    await screen.findByText("run-123");

    const downloadButton = screen.getByRole("button", { name: /download json report/i });
    expect(downloadButton).toBeDefined();

    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });

    expect(downloadMock).toHaveBeenCalledWith("run-123");
    expect(createUrlSpy).toHaveBeenCalled();
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:mock-url");
  });

  it("handles 404, 409, and 503 download errors with distinct feedback", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(mockRun);
    const downloadMock = vi.spyOn(api, "downloadReport");

    // 404 error
    downloadMock.mockRejectedValueOnce(new api.ApiError("Not found", "RUN_NOT_FOUND", 404));

    render(<Dashboard />);
    await screen.findByText("run-123");

    const downloadButton = screen.getByRole("button", { name: /download json report/i });

    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });

    expect(screen.getByText("Report expired or not found. Please run the scenario again.")).toBeDefined();

    // 409 error
    downloadMock.mockRejectedValueOnce(new api.ApiError("Incomplete", "RUN_NOT_COMPLETE", 409));
    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });
    expect(screen.getByText("Report is not complete yet. Please wait for the run to finish.")).toBeDefined();

    // 503 error
    downloadMock.mockRejectedValueOnce(new api.ApiError("Service unavailable", "DATABASE_UNAVAILABLE", 503));
    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });
    expect(screen.getByText("Backend service is temporarily unavailable. Please try again shortly.")).toBeDefined();
  });
});

describe("Issues #16, #21, #24, #25", () => {
  beforeEach(() => {
    mockSearchParams = new URLSearchParams();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("#16 — backs off polling interval exponentially (1s -> 2s -> 4s -> 8s cap) and stops on terminal state", async () => {
    expect(getPollingDelay(0, 0)).toBe(1000);
    expect(getPollingDelay(1, 0)).toBe(2000);
    expect(getPollingDelay(2, 0)).toBe(4000);
    expect(getPollingDelay(3, 0)).toBe(8000);
    expect(getPollingDelay(4, 0)).toBe(8000);

    vi.useFakeTimers();
    vi.spyOn(api, "listScenarios").mockResolvedValueOnce(mockScenarios);
    vi.spyOn(api, "startRun").mockResolvedValueOnce({
      ...mockRun,
      id: "run-backoff",
      scenarioId: "xlm-payment",
      status: "running",
    });
    const getRunMock = vi
      .spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, id: "run-backoff", scenarioId: "xlm-payment", status: "running" })
      .mockResolvedValueOnce({ ...mockRun, id: "run-backoff", scenarioId: "xlm-payment", status: "running" })
      .mockResolvedValueOnce({ ...mockRun, id: "run-backoff", scenarioId: "xlm-payment", status: "passed" });

    render(<Dashboard />);
    await act(async () => {
      await Promise.resolve();
    });

    const runBtn = screen.getByRole("button", { name: /run on testnet/i });
    await act(async () => {
      fireEvent.click(runBtn);
      await Promise.resolve();
    });

    // 1st poll after 1s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getRunMock).toHaveBeenCalledTimes(1);

    // 2nd poll after 2s (not at 1s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getRunMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getRunMock).toHaveBeenCalledTimes(2);

    // 3rd poll after 4s reaches terminal status and stops
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(getRunMock).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(getRunMock).toHaveBeenCalledTimes(3);
  });

  it("#21 — Print report button triggers window.print()", async () => {
    mockSearchParams = new URLSearchParams("runId=run-123");
    vi.spyOn(api, "listScenarios").mockResolvedValueOnce(mockScenarios);
    vi.spyOn(api, "getRun").mockResolvedValueOnce({ ...mockRun, status: "passed" });
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});

    render(<Dashboard />);
    const printBtn = await screen.findByRole("button", { name: /print report/i });
    fireEvent.click(printBtn);
    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it("#24 — renders accessible passed, failed, and skipped icons on assertion rows", async () => {
    mockSearchParams = new URLSearchParams("runId=run-icons");
    vi.spyOn(api, "listScenarios").mockResolvedValueOnce(mockScenarios);
    vi.spyOn(api, "getRun").mockResolvedValueOnce({
      ...mockRun,
      id: "run-icons",
      status: "failed",
      assertions: [
        { type: "balance", status: "passed", expected: 10, actual: 10, message: "Passed check" },
        { type: "balance", status: "failed", expected: 10, actual: 0, message: "Failed check" },
        { type: "balance", status: "skipped" as unknown as "passed", expected: 1, actual: 1, message: "Skipped check" },
      ],
    });

    render(<Dashboard />);
    await screen.findByText("Passed check");
    expect(screen.getByRole("img", { name: "Passed assertion" })).toBeDefined();
    expect(screen.getByRole("img", { name: "Failed assertion" })).toBeDefined();
    expect(screen.getByRole("img", { name: "Skipped assertion" })).toBeDefined();
  });

  it("#25 — updates browser tab title for running, passed, failed, and idle states", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValueOnce(mockScenarios);
    vi.spyOn(api, "startRun")
      .mockResolvedValueOnce({ ...mockRun, id: "r1", scenarioId: "xlm-payment", status: "running" })
      .mockResolvedValueOnce({ ...mockRun, id: "r2", scenarioId: "xlm-payment", status: "failed" });
    vi.spyOn(api, "getRun").mockResolvedValueOnce({
      ...mockRun,
      id: "r1",
      scenarioId: "xlm-payment",
      status: "passed",
    });

    vi.useFakeTimers();
    render(<Dashboard />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.title).toBe("SoroLink – Stellar Testing Dashboard");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /run on testnet/i }));
      await Promise.resolve();
    });
    expect(document.title).toBe("⏳ Running xlm-payment – SoroLink");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.title).toBe("✅ xlm-payment passed – SoroLink");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /run on testnet/i }));
      await Promise.resolve();
    });
    expect(document.title).toBe("❌ xlm-payment failed – SoroLink");
  });
});

describe("Scenario Trustline Filtering, Copy-to-Clipboard, and Run Timestamps (#1, #2, #3)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("filters Trustline scenarios and persists filter while a run is in progress (#1)", async () => {
    expect(filterScenario(mockScenarios[0], "trustline")).toBe(false);
    expect(filterScenario(mockScenarios[1], "trustline")).toBe(true);
    expect(filterScenario(mockScenarios[2], "trustline")).toBe(true);

    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const trustlinesTab = screen.getByRole("tab", { name: "Trustlines" });
    fireEvent.click(trustlinesTab);

    expect(trustlinesTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("02 AVAILABLE")).toBeDefined();
    expect(screen.queryByText("XLM payment")).toBeNull();
    expect(screen.getAllByText("Issued asset payment").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
  });

  it("copies run ID and step transaction hashes with 2-second Copied! reset and error handling (#2)", async () => {
    vi.useFakeTimers();
    mockSearchParams = new URLSearchParams("?runId=run-copy-test");

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const runWithTx: RunReport = {
      ...mockRun,
      id: "run-copy-test",
      status: "passed",
      createdAt: "2026-10-16T12:00:00.000Z",
      completedAt: "2026-10-16T12:00:04.000Z",
      steps: [
        {
          id: "send-payment",
          type: "payment",
          status: "passed",
          message: "Payment submitted",
          transactionHash: "tx-hash-abcdef123456",
        },
      ],
    };
    vi.spyOn(api, "getRun").mockResolvedValue(runWithTx);

    render(<Dashboard />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const copyRunBtn = screen.getByRole("button", { name: "Copy run ID" });
    // Passing steps start collapsed (#14); expand to reach the transaction actions.
    fireEvent.click(screen.getByRole("button", { name: "Send Payment" }));
    const copyTxBtn = screen.getByRole("button", { name: "Copy transaction tx-hash-abcdef123456" });

    await act(async () => {
      fireEvent.click(copyRunBtn);
      await Promise.resolve();
    });

    expect(writeTextMock).toHaveBeenCalledWith("run-copy-test");
    expect(copyRunBtn.textContent).toBe("Copied!");

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(copyRunBtn.textContent).toBe("Copy");

    writeTextMock.mockRejectedValueOnce(new Error("Clipboard denied"));
    await act(async () => {
      fireEvent.click(copyTxBtn);
      await Promise.resolve();
    });
    expect(writeTextMock).toHaveBeenCalledWith("tx-hash-abcdef123456");
    expect(copyTxBtn.textContent).toBe("Failed to copy");

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(copyTxBtn.textContent).toBe("Copy");
  });

  it("displays Created, Completed, and Duration with ISO 8601 titles for terminal runs and omits Completed for active runs (#3)", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-timestamps");
    const createdIso = "2026-10-16T12:00:00.000Z";
    const completedIso = "2026-10-16T12:01:34.000Z";

    const terminalReport: RunReport = {
      ...mockRun,
      id: "run-timestamps",
      status: "passed",
      createdAt: createdIso,
      completedAt: completedIso,
    };
    vi.spyOn(api, "getRun").mockResolvedValueOnce(terminalReport);

    const { unmount } = render(<Dashboard />);
    const createdEl = await screen.findByTestId("run-created");
    const completedEl = await screen.findByTestId("run-completed");
    const durationEl = await screen.findByTestId("run-duration");

    expect(createdEl.getAttribute("title")).toBe(createdIso);
    expect(completedEl.getAttribute("title")).toBe(completedIso);
    expect(durationEl.textContent).toBe("1m 34s");

    unmount();

    const inProgressReport: RunReport = {
      ...mockRun,
      id: "run-timestamps",
      status: "running",
      createdAt: createdIso,
      completedAt: undefined,
    };
    vi.spyOn(api, "getRun").mockResolvedValue(inProgressReport);

    render(<Dashboard />);
    const activeCreatedEl = await screen.findByTestId("run-created");
    expect(activeCreatedEl.getAttribute("title")).toBe(createdIso);
    expect(screen.queryByTestId("run-completed")).toBeNull();
  });
});

describe("Scenario search by keyword (#7)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  async function renderLoaded() {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });
    return screen.getByRole("searchbox", { name: "Search scenarios by name, ID, or description" });
  }

  it("renders an accessible, labelled search input above the scenario list", async () => {
    const input = await renderLoaded();
    expect(input.getAttribute("type")).toBe("search");
    expect(screen.getByLabelText("Search scenarios by name, ID, or description")).toBe(input);
    const grid = screen.getByRole("tabpanel");
    expect(input.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("filters in real time by case-insensitive substring of the scenario ID", async () => {
    const input = await renderLoaded();
    fireEvent.change(input, { target: { value: "MISSING-TRUST" } });

    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
    expect(screen.queryByText("XLM payment")).toBeNull();
    expect(screen.queryByText("Issued asset payment")).toBeNull();
  });

  it("filters by case-insensitive substring of the description and updates the count", async () => {
    const input = await renderLoaded();
    fireEvent.change(input, { target: { value: "testusd" } });

    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.getAllByText("Issued asset payment").length).toBeGreaterThan(0);
    expect(screen.queryByText("Missing trustline")).toBeNull();

    fireEvent.change(input, { target: { value: "RECIPIENT" } });
    expect(screen.getByText("03 AVAILABLE")).toBeDefined();
  });

  it("restores the full list when the input is cleared", async () => {
    const input = await renderLoaded();
    fireEvent.change(input, { target: { value: "xlm-payment" } });
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();

    fireEvent.change(input, { target: { value: "" } });
    expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Issued asset payment").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
  });

  it("restores the full list via the Clear search button", async () => {
    const input = await renderLoaded();
    fireEvent.change(input, { target: { value: "trustline" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));

    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.getByText("03 AVAILABLE")).toBeDefined();
  });

  it("shows a helpful message when nothing matches", async () => {
    const input = await renderLoaded();
    fireEvent.change(input, { target: { value: "no-such-scenario" } });

    expect(screen.getByText("00 AVAILABLE")).toBeDefined();
    expect(screen.getByText("No scenarios found")).toBeDefined();
    expect(screen.getByText(/No scenarios match "no-such-scenario"/)).toBeDefined();
  });
});

describe("Collapsible step sections in run report (#14)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams("?runId=run-123");
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("renders a toggle per step with passing steps collapsed and failing steps expanded", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(mixedOutcomeRun);

    render(<Dashboard />);
    await screen.findByText("PASSING STEP MESSAGE");

    const passingToggle = screen.getByRole("button", { name: "Create Account" });
    const failingToggle = screen.getByRole("button", { name: "Send Payment" });

    expect(passingToggle).toHaveAttribute("aria-expanded", "false");
    expect(failingToggle).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(passingToggle.getAttribute("aria-controls")!)).toHaveAttribute("hidden");
    expect(document.getElementById(failingToggle.getAttribute("aria-controls")!)).not.toHaveAttribute("hidden");
  });

  it("toggles a step on click", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(mixedOutcomeRun);

    render(<Dashboard />);
    await screen.findByText("PASSING STEP MESSAGE");

    const passingToggle = screen.getByRole("button", { name: "Create Account" });
    const body = document.getElementById(passingToggle.getAttribute("aria-controls")!)!;

    fireEvent.click(passingToggle);
    expect(passingToggle).toHaveAttribute("aria-expanded", "true");
    expect(body).not.toHaveAttribute("hidden");

    fireEvent.click(passingToggle);
    expect(passingToggle).toHaveAttribute("aria-expanded", "false");
    expect(body).toHaveAttribute("hidden");
  });

  it("toggles a step with Enter and Space from the keyboard", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "getRun").mockResolvedValue(mixedOutcomeRun);

    render(<Dashboard />);
    await screen.findByText("PASSING STEP MESSAGE");

    const passingToggle = screen.getByRole("button", { name: "Create Account" });
    passingToggle.focus();

    await user.keyboard("{Enter}");
    expect(passingToggle).toHaveAttribute("aria-expanded", "true");

    await user.keyboard(" ");
    expect(passingToggle).toHaveAttribute("aria-expanded", "false");
  });

  it("does not persist collapse state across page navigations", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(mixedOutcomeRun);

    const { unmount } = render(<Dashboard />);
    await screen.findByText("PASSING STEP MESSAGE");
    fireEvent.click(screen.getByRole("button", { name: "Create Account" }));
    expect(screen.getByRole("button", { name: "Create Account" })).toHaveAttribute("aria-expanded", "true");
    unmount();

    render(<Dashboard />);
    await screen.findByText("PASSING STEP MESSAGE");
    expect(screen.getByRole("button", { name: "Create Account" })).toHaveAttribute("aria-expanded", "false");
  });
});

describe("Stellar Expert transaction links (#15)", () => {
  const txHash = "a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00";

  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams("?runId=run-123");
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("truncates hashes to the first and last 8 characters", () => {
    expect(truncateHash(txHash)).toBe("a1b2c3d4…ddeeff00");
    expect(truncateHash("short-hash")).toBe("short-hash");
  });

  it("renders each step transaction hash as a new-tab Stellar Expert Testnet link", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue({
      ...mockRun,
      status: "failed",
      steps: [
        { id: "send-payment", type: "payment", status: "failed", message: "TX STEP MESSAGE", transactionHash: txHash },
      ],
    });

    render(<Dashboard />);
    await screen.findByText("TX STEP MESSAGE");

    const link = screen.getByRole("link", { name: /a1b2c3d4…ddeeff00/ });
    expect(link).toHaveAttribute("href", `https://stellar.expert/explorer/testnet/tx/${txHash}`);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAttribute("title", txHash);
    expect(link.textContent).toContain("a1b2c3d4…ddeeff00");
    expect(link.textContent).not.toContain(txHash);
  });
});

describe("Empty scenario catalogue state (#17)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("explains the empty catalogue, links to the quick-start guide, and shows an illustration", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue([]);

    render(<Dashboard />);

    const emptyState = await screen.findByTestId("no-scenarios-empty-state");
    expect(within(emptyState).getByText("No scenarios available")).toBeDefined();
    expect(emptyState.textContent).toMatch(/backend/i);
    const guideLink = within(emptyState).getByRole("link", { name: "Read the quick-start guide" });
    expect(guideLink).toHaveAttribute("href", QUICK_START_URL);
    expect(emptyState.querySelector("svg")).not.toBeNull();
  });

  it("keeps the filter-specific message when scenarios exist but none match", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue([mockScenarios[0]]);

    render(<Dashboard />);
    await screen.findAllByText("XLM payment");
    fireEvent.click(screen.getByRole("tab", { name: "Trustlines" }));

    expect(screen.getByText("No scenarios found")).toBeDefined();
    expect(screen.queryByTestId("no-scenarios-empty-state")).toBeNull();
  });
});

describe("Scenario list loading skeleton (#18)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows pulsing skeleton rows and no real content while the fetch is pending", async () => {
    let resolveScenarios: (items: api.ScenarioSummary[]) => void = () => {};
    vi.spyOn(api, "listScenarios").mockReturnValue(
      new Promise((resolve) => {
        resolveScenarios = resolve;
      }),
    );

    render(<Dashboard />);

    const skeletons = screen.getAllByTestId("scenario-skeleton");
    expect(skeletons).toHaveLength(SCENARIO_SKELETON_ROWS);
    expect(SCENARIO_SKELETON_ROWS).toBe(5);
    skeletons.forEach((row) => expect(row).toHaveClass("skeleton"));
    expect(document.getElementById("scenario-grid")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("XLM payment")).toBeNull();
    expect(screen.queryByText("No scenarios available")).toBeNull();
    expect(screen.queryByText("No scenarios found")).toBeNull();

    await act(async () => {
      resolveScenarios(mockScenarios);
    });

    expect(screen.queryAllByTestId("scenario-skeleton")).toHaveLength(0);
    expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
  });
});

describe("Run history loading, pagination, and filters (#260, #261, #262, #263)", () => {
  const historyRun = (overrides: Partial<RunReport> & { id: string }): RunReport => ({
    ...mockRun,
    scenarioId: "xlm-payment",
    ...overrides,
  });

  const firstPageRuns: RunReport[] = [
    historyRun({ id: "run-h1", status: "passed", createdAt: "2026-10-16T12:00:00.000Z" }),
    historyRun({ id: "run-h2", status: "failed", createdAt: "2026-10-16T11:00:00.000Z" }),
  ];

  const finalPageRuns: RunReport[] = [
    historyRun({ id: "run-h3", status: "cancelled", createdAt: "2026-10-16T10:00:00.000Z" }),
  ];

  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("loads a bounded page of persisted history when persistence is enabled", async () => {
    const listRunHistory = vi.spyOn(api, "listRunHistory").mockResolvedValue({
      items: firstPageRuns,
      nextCursor: "cursor-page-2",
      hasMore: true,
    });

    render(<Dashboard />);

    await waitFor(() => {
      expect(listRunHistory).toHaveBeenCalled();
    });
    const [params] = listRunHistory.mock.calls[0];
    expect(params?.limit).toBeGreaterThan(0);
    expect(params?.limit).toBeLessThanOrEqual(50);
    expect(await screen.findByText("run-h1")).toBeDefined();
    expect(screen.getByText("run-h2")).toBeDefined();
  });

  it("shows an explicit empty state when persisted history has no runs", async () => {
    vi.spyOn(api, "listRunHistory").mockResolvedValue({ items: [], nextCursor: null, hasMore: false });

    render(<Dashboard />);

    expect(await screen.findByText(/No run history/i)).toBeDefined();
  });

  it("shows an explicit unavailable state when history is disabled", async () => {
    vi.spyOn(api, "listRunHistory").mockRejectedValue(
      new api.ApiError("History disabled", "HISTORY_DISABLED", 404),
    );

    render(<Dashboard />);

    expect(await screen.findByText(/history.*unavailable|unavailable.*history/i)).toBeDefined();
  });

  it("shows an explicit unavailable state when the history request fails", async () => {
    vi.spyOn(api, "listRunHistory").mockRejectedValue(new Error("Network Error"));

    render(<Dashboard />);

    expect(await screen.findByText(/history.*unavailable|unavailable.*history/i)).toBeDefined();
  });

  it("keeps in-memory recent runs available in default mode", async () => {
    vi.spyOn(api, "listRunHistory").mockResolvedValue({ items: [], nextCursor: null, hasMore: false });
    vi.spyOn(api, "startRun").mockResolvedValue({ ...mockRun, id: "run-memory", scenarioId: "xlm-payment", status: "passed" });

    render(<Dashboard />);
    await screen.findAllByText("XLM payment");
    fireEvent.click(screen.getAllByText("XLM payment")[0]);
    fireEvent.click(screen.getByRole("button", { name: /Run on Testnet/i }));

    expect(await screen.findByText("run-memory")).toBeDefined();
  });

  it("paginates forward and backward using the backend cursor contract", async () => {
    const listRunHistory = vi
      .spyOn(api, "listRunHistory")
      .mockResolvedValueOnce({ items: firstPageRuns, nextCursor: "cursor-page-2", hasMore: true })
      .mockResolvedValueOnce({ items: finalPageRuns, nextCursor: null, hasMore: false })
      .mockResolvedValueOnce({ items: firstPageRuns, nextCursor: "cursor-page-2", hasMore: true });

    render(<Dashboard />);
    await screen.findByText("run-h1");

    const nextButton = screen.getByRole("button", { name: /next/i });
    const prevButton = screen.getByRole("button", { name: /previous/i });
    expect(prevButton).toBeDisabled();

    fireEvent.click(nextButton);
    expect(await screen.findByText("run-h3")).toBeDefined();
    expect(listRunHistory.mock.calls[1][0]?.cursor).toBe("cursor-page-2");
    expect(screen.getByRole("button", { name: /next/i })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /previous/i }));
    expect(await screen.findByText("run-h1")).toBeDefined();
    expect(listRunHistory.mock.calls[2][0]?.cursor).toBeUndefined();
  });

  it("shows a loading state while a history page is being fetched", async () => {
    let resolvePage: (value: api.RunHistoryPage) => void = () => {};
    vi.spyOn(api, "listRunHistory")
      .mockResolvedValueOnce({ items: firstPageRuns, nextCursor: "cursor-page-2", hasMore: true })
      .mockReturnValueOnce(new Promise((resolve) => { resolvePage = resolve; }));

    render(<Dashboard />);
    await screen.findByText("run-h1");

    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(await screen.findByText(/Loading/i)).toBeDefined();

    await act(async () => {
      resolvePage({ items: finalPageRuns, nextCursor: null, hasMore: false });
    });
    expect(await screen.findByText("run-h3")).toBeDefined();
  });

  it("shows a request failure state when loading a history page fails", async () => {
    vi.spyOn(api, "listRunHistory")
      .mockResolvedValueOnce({ items: firstPageRuns, nextCursor: "cursor-page-2", hasMore: true })
      .mockRejectedValueOnce(new Error("Page failed"));

    render(<Dashboard />);
    await screen.findByText("run-h1");

    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(await screen.findByText(/Page failed|Couldn't load/i)).toBeDefined();
  });

  it("preserves sort order and filters when moving between pages", async () => {
    const listRunHistory = vi
      .spyOn(api, "listRunHistory")
      .mockResolvedValueOnce({ items: firstPageRuns, nextCursor: "cursor-page-2", hasMore: true })
      .mockResolvedValueOnce({ items: finalPageRuns, nextCursor: null, hasMore: false });

    render(<Dashboard />);
    await screen.findByText("run-h1");

    fireEvent.click(screen.getByRole("button", { name: "Failed" }));
    await waitFor(() => {
      expect(listRunHistory.mock.calls.at(-1)?.[0]?.status).toBe("failed");
    });

    const sortBefore = listRunHistory.mock.calls.at(-1)?.[0]?.sort;
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("run-h3");

    const lastParams = listRunHistory.mock.calls.at(-1)?.[0];
    expect(lastParams?.status).toBe("failed");
    expect(lastParams?.sort).toBe(sortBefore);
  });

  it("applies status filters to server history and renders an empty state", async () => {
    const listRunHistory = vi
      .spyOn(api, "listRunHistory")
      .mockResolvedValueOnce({ items: firstPageRuns, nextCursor: null, hasMore: false })
      .mockResolvedValueOnce({ items: [], nextCursor: null, hasMore: false });

    render(<Dashboard />);
    await screen.findByText("run-h1");

    fireEvent.click(screen.getByRole("button", { name: "Cancelled" }));

    await waitFor(() => {
      expect(listRunHistory.mock.calls.at(-1)?.[0]?.status).toBe("cancelled");
    });
    expect(await screen.findByText(/No run history/i)).toBeDefined();
  });

  it("applies status filters to local history when persistence is unavailable", async () => {
    vi.spyOn(api, "listRunHistory").mockRejectedValue(
      new api.ApiError("History disabled", "HISTORY_DISABLED", 404),
    );
    vi.spyOn(api, "startRun")
      .mockResolvedValueOnce({ ...mockRun, id: "run-local-pass", scenarioId: "xlm-payment", status: "passed" })
      .mockResolvedValueOnce({ ...mockRun, id: "run-local-fail", scenarioId: "xlm-payment", status: "failed" });

    render(<Dashboard />);
    await screen.findAllByText("XLM payment");
    fireEvent.click(screen.getAllByText("XLM payment")[0]);
    fireEvent.click(screen.getByRole("button", { name: /Run on Testnet/i }));
    await screen.findByText("run-local-pass");
    fireEvent.click(screen.getByRole("button", { name: /Run on Testnet/i }));
    await screen.findByText("run-local-fail");

    fireEvent.click(screen.getByRole("button", { name: "Failed" }));
    expect(screen.getByText("run-local-fail")).toBeDefined();
    expect(screen.queryByText("run-local-pass")).toBeNull();
  });

  it("populates the scenario selector from the catalogue and history", async () => {
    vi.spyOn(api, "listRunHistory").mockResolvedValue({
      items: [historyRun({ id: "run-other", scenarioId: "missing-trustline" })],
      nextCursor: null,
      hasMore: false,
    });

    render(<Dashboard />);
    await screen.findByText("run-other");

    const selector = screen.getByRole("combobox", { name: /scenario/i });
    const options = within(selector).getAllByRole("option").map((option) => option.textContent ?? "");
    expect(options.some((label) => /XLM payment/i.test(label))).toBe(true);
    expect(options.some((label) => /Missing trustline/i.test(label))).toBe(true);
  });

  it("shows a no-match state when the scenario filter matches nothing", async () => {
    const listRunHistory = vi
      .spyOn(api, "listRunHistory")
      .mockResolvedValueOnce({ items: firstPageRuns, nextCursor: null, hasMore: false })
      .mockResolvedValueOnce({ items: [], nextCursor: null, hasMore: false });

    render(<Dashboard />);
    await screen.findByText("run-h1");

    const selector = screen.getByRole("combobox", { name: /scenario/i });
    fireEvent.change(selector, { target: { value: "missing-trustline" } });

    await waitFor(() => {
      expect(listRunHistory.mock.calls.at(-1)?.[0]?.scenarioId).toBe("missing-trustline");
    });
    expect(await screen.findByText(/No run history/i)).toBeDefined();
  });

  it("restores the scenario filter from the URL without losing the selected run", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-h1&scenarioId=missing-trustline");
    const listRunHistory = vi.spyOn(api, "listRunHistory").mockResolvedValue({
      items: firstPageRuns,
      nextCursor: null,
      hasMore: false,
    });
    vi.spyOn(api, "getRun").mockResolvedValue(firstPageRuns[0]);

    render(<Dashboard />);

    await waitFor(() => {
      expect(listRunHistory).toHaveBeenCalledWith(
        expect.objectContaining({ scenarioId: "missing-trustline" }),
        expect.anything(),
      );
    });
    expect(screen.getByRole("combobox", { name: /scenario/i })).toHaveValue("missing-trustline");
    expect(await screen.findByText("run-h1")).toBeDefined();
  });

  it("syncs the scenario filter into the URL while keeping the selected run", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-h1");
    vi.spyOn(api, "listRunHistory").mockResolvedValue({
      items: firstPageRuns,
      nextCursor: null,
      hasMore: false,
    });
    vi.spyOn(api, "getRun").mockResolvedValue(firstPageRuns[0]);

    render(<Dashboard />);
    await screen.findByText("run-h1");

    fireEvent.change(screen.getByRole("combobox", { name: /scenario/i }), {
      target: { value: "xlm-payment" },
    });

    await waitFor(() => {
      expect(mockReplace).toHaveBeenCalledWith(
        expect.stringContaining("runId=run-h1"),
        { scroll: false },
      );
    });
    expect(mockReplace.mock.calls.at(-1)?.[0]).toContain("scenarioId=xlm-payment");
  });
});

describe("Scenario version filter (#146)", () => {
  const versionedScenarios: api.ScenarioSummary[] = [
    { ...mockScenarios[0], version: "1.9.0", contentHash: "hash-1-9" },
    { ...mockScenarios[0], version: "1.10.0", contentHash: "hash-1-10" },
    mockScenarios[1],
  ];

  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue(versionedScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("compares versions numerically", () => {
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.9.9", "2.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });

  it("shows only the latest version of each scenario by default", async () => {
    render(<Dashboard />);
    await screen.findByText("02 AVAILABLE");

    expect(screen.getByText("V1.10.0")).toBeDefined();
    expect(screen.queryByText("V1.9.0")).toBeNull();
    expect(screen.getByRole("button", { name: "Show all versions" })).toHaveAttribute("aria-pressed", "false");
  });

  it("reveals older versions with the toggle and hides them again", async () => {
    render(<Dashboard />);
    await screen.findByText("02 AVAILABLE");

    const toggle = screen.getByRole("button", { name: "Show all versions" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    const latest = screen.getByText("V1.10.0");
    const older = screen.getByText("V1.9.0");
    expect(latest.compareDocumentPosition(older) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(older);
    expect(older.closest(".scenario-card")).toHaveClass("selected");
    expect(latest.closest(".scenario-card")).not.toHaveClass("selected");

    fireEvent.click(toggle);
    expect(screen.getByText("02 AVAILABLE")).toBeDefined();
    expect(screen.queryByText("V1.9.0")).toBeNull();
    expect(screen.getByText("V1.10.0").closest(".scenario-card")).toHaveClass("selected");
  });

  it("requests the exact version when an older one is run", async () => {
    const startRunMock = vi.spyOn(api, "startRun").mockResolvedValue({
      ...mockRun,
      scenarioId: "xlm-payment",
      scenarioVersion: "1.9.0",
    });

    render(<Dashboard />);
    await screen.findByText("02 AVAILABLE");
    fireEvent.click(screen.getByRole("button", { name: "Show all versions" }));
    fireEvent.click(screen.getByText("V1.9.0"));
    fireEvent.click(screen.getByRole("button", { name: /run on testnet/i }));

    await waitFor(() => {
      expect(startRunMock).toHaveBeenCalledWith("xlm-payment", expect.any(String), "1.9.0");
    });
  });
});

describe("Running elapsed time counter (#148)", () => {
  const baseTime = new Date("2026-10-16T12:00:00.000Z").getTime();

  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    mockSearchParams = new URLSearchParams();
  });

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it("ticks every second while running, stops at a terminal state, and resets for a new run", async () => {
    let current: RunReport = mockRun;
    let runCount = 0;
    vi.spyOn(api, "startRun").mockImplementation(async () => {
      runCount += 1;
      current = {
        ...mockRun,
        id: `run-${runCount}`,
        scenarioId: "xlm-payment",
        status: "running",
        createdAt: new Date().toISOString(),
      };
      return current;
    });
    vi.spyOn(api, "getRun").mockImplementation(async () => ({ ...current }));

    render(<Dashboard />);
    await advance(0);
    fireEvent.click(screen.getByRole("button", { name: /run on testnet/i }));
    await advance(0);
    expect(screen.getByTestId("run-progress")).toHaveTextContent("Running… 0s");

    await advance(1000);
    expect(screen.getByTestId("run-progress")).toHaveTextContent("Running… 1s");
    await advance(1000);
    expect(screen.getByTestId("run-progress")).toHaveTextContent("Running… 2s");

    // The next poll observes the terminal state
    current = { ...current, status: "passed", completedAt: new Date(baseTime + 2000).toISOString() };
    await advance(8000);
    expect(screen.queryByTestId("run-progress")).toBeNull();
    expect(screen.getByTestId("run-duration").textContent).toBe("2s");
    await advance(10_000);
    expect(screen.getByTestId("run-duration").textContent).toBe("2s");

    fireEvent.click(screen.getByRole("button", { name: "Run again" }));
    await advance(0);
    expect(screen.getByTestId("run-progress")).toHaveTextContent("Running… 0s");
    await advance(1000);
    expect(screen.getByTestId("run-progress")).toHaveTextContent("Running… 1s");
  });

  it("shows no counter before the run reaches the running state", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-123");
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, status: "validating" });

    render(<Dashboard />);
    await advance(0);

    expect(screen.getByTestId("run-progress").textContent).toBe("Validating");
  });

  it("clears its interval on unmount", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-123");
    vi.spyOn(api, "getRun").mockResolvedValue({
      ...mockRun,
      status: "running",
      createdAt: new Date(baseTime).toISOString(),
    });
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const { unmount } = render(<Dashboard />);
    await advance(0);
    expect(screen.getByTestId("run-progress")).toHaveTextContent("Running… 0s");

    const tick = setIntervalSpy.mock.calls.findIndex(([, delay]) => delay === 1000);
    expect(tick).toBeGreaterThanOrEqual(0);
    const intervalId = setIntervalSpy.mock.results[tick].value;
    expect(clearIntervalSpy).not.toHaveBeenCalledWith(intervalId);

    unmount();
    expect(clearIntervalSpy).toHaveBeenCalledWith(intervalId);
  });
});
