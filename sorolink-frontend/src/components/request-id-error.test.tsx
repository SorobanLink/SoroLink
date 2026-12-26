import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Dashboard } from "./dashboard";
import * as api from "@/lib/api";
import { ApiError } from "@/lib/api";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(),
}));

const scenarios: api.ScenarioSummary[] = [
  { id: "xlm-payment", version: "1.0.0", name: "XLM payment", description: "Send XLM.", contentHash: "hash1" },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("#269 expose the request ID on API error states", () => {
  it("shows a copyable request ID when the backend error includes one", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(scenarios);
    vi.spyOn(api, "startRun").mockRejectedValue(new ApiError("The run could not be started.", "INTERNAL_ERROR", 500, "req-abc-123"));

    render(<Dashboard />);
    await screen.findByText("XLM payment");
    fireEvent.click(document.getElementById("scenario-card-xlm-payment")!);
    fireEvent.click(await screen.findByRole("button", { name: /run on testnet/i }));

    await screen.findByText("req-abc-123");
    expect(screen.getByRole("button", { name: /copy request id req-abc-123/i })).toBeInTheDocument();
  });

  it("does not render a request ID section when the backend error has none", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(scenarios);
    vi.spyOn(api, "startRun").mockRejectedValue(new ApiError("The run could not be started.", "INTERNAL_ERROR", 500));

    render(<Dashboard />);
    await screen.findByText("XLM payment");
    fireEvent.click(document.getElementById("scenario-card-xlm-payment")!);
    fireEvent.click(await screen.findByRole("button", { name: /run on testnet/i }));

    await screen.findByText(/The run could not be started\./);
    expect(screen.queryByText(/request id/i)).not.toBeInTheDocument();
  });

  it("never renders a stack trace or raw error object", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(scenarios);
    const error = new ApiError("The run could not be started.", "INTERNAL_ERROR", 500, "req-xyz-789");
    vi.spyOn(api, "startRun").mockRejectedValue(error);

    render(<Dashboard />);
    await screen.findByText("XLM payment");
    fireEvent.click(document.getElementById("scenario-card-xlm-payment")!);
    fireEvent.click(await screen.findByRole("button", { name: /run on testnet/i }));

    await screen.findByText("req-xyz-789");
    expect(document.body.textContent).not.toContain(error.stack ?? "__no-stack__");
  });
});
