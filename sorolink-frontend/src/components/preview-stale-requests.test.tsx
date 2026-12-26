import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, cleanup, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dashboard } from "./dashboard";
import * as api from "@/lib/api";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(),
}));

const scenarios: api.ScenarioSummary[] = [
  { id: "xlm-payment", version: "1.0.0", name: "XLM payment", description: "Send XLM.", contentHash: "hash1" },
  { id: "missing-trustline", version: "1.0.0", name: "Missing trustline", description: "Fails without a trustline.", contentHash: "hash2" },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("#270 cancel stale scenario-preview requests", () => {
  it("keeps the preview for the currently selected scenario when an earlier request resolves out of order", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(scenarios);

    let resolveFirst!: (detail: api.ScenarioDetail) => void;
    const firstDeferred = new Promise<api.ScenarioDetail>((resolve) => { resolveFirst = resolve; });
    const getScenarioSpy = vi.spyOn(api, "getScenario").mockImplementation((id: string) => {
      if (id === "xlm-payment") return firstDeferred;
      return Promise.resolve({
        id: "missing-trustline",
        version: "1.0.0",
        schemaVersion: 1,
        name: "Missing trustline",
        description: "Fails without a trustline.",
        network: "testnet",
        accounts: [],
        assets: [],
        steps: [],
        assertions: [],
        contentHash: "hash2",
      } as api.ScenarioDetail);
    });

    const user = userEvent.setup();
    render(<Dashboard />);

    await screen.findByText("XLM payment");

    // Select the first scenario's preview (slow response, not yet resolved).
    await user.click(screen.getByLabelText("Preview definition for XLM payment"));
    expect(getScenarioSpy).toHaveBeenCalledWith("xlm-payment", expect.anything());

    // Immediately switch to the second scenario's preview (fast response).
    await user.click(screen.getByLabelText("Preview definition for Missing trustline"));
    const dialog = await screen.findByRole("dialog", { name: "Scenario definition preview" });
    await within(dialog).findByText("Missing trustline");

    // Now let the first (stale) request resolve -- it must not overwrite the
    // second (current) selection's preview.
    await act(async () => {
      resolveFirst({
        id: "xlm-payment",
        version: "1.0.0",
        schemaVersion: 1,
        name: "XLM payment",
        description: "Send XLM.",
        network: "testnet",
        accounts: [],
        assets: [],
        steps: [],
        assertions: [],
        contentHash: "hash1",
      } as api.ScenarioDetail);
      await Promise.resolve();
    });

    expect(within(dialog).getByText("Missing trustline")).toBeInTheDocument();
    expect(within(dialog).queryByText("xlm-payment")).not.toBeInTheDocument();
  });
});
