import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ClearPreferencesButton } from "./dashboard";
import { SOROLINK_PREFERENCE_PREFIX } from "@/lib/theme";

afterEach(cleanup);

beforeEach(() => {
  localStorage.clear();
});

describe("#279 ClearPreferencesButton", () => {
  it("requires a second click to confirm before clearing", async () => {
    localStorage.setItem(`${SOROLINK_PREFERENCE_PREFIX}theme`, "dark");
    const user = userEvent.setup();
    render(<ClearPreferencesButton />);
    const button = screen.getByTestId("clear-preferences-button");

    await user.click(button);
    expect(localStorage.getItem(`${SOROLINK_PREFERENCE_PREFIX}theme`)).toBe("dark");
    expect(button).toHaveTextContent(/confirm/i);

    await user.click(button);
    expect(localStorage.getItem(`${SOROLINK_PREFERENCE_PREFIX}theme`)).toBeNull();
    expect(await screen.findByRole("status")).toHaveTextContent(/cleared 1 saved preference/i);
  });

  it("reports when there's nothing to clear", async () => {
    const user = userEvent.setup();
    render(<ClearPreferencesButton />);
    const button = screen.getByTestId("clear-preferences-button");
    await user.click(button);
    await user.click(button);
    expect(await screen.findByRole("status")).toHaveTextContent(/no saved preferences/i);
  });

  it("leaves non-SoroLink keys untouched", async () => {
    localStorage.setItem(`${SOROLINK_PREFERENCE_PREFIX}theme`, "dark");
    localStorage.setItem("unrelated-app:setting", "keep-me");
    const user = userEvent.setup();
    render(<ClearPreferencesButton />);
    const button = screen.getByTestId("clear-preferences-button");
    await user.click(button);
    await user.click(button);
    expect(localStorage.getItem("unrelated-app:setting")).toBe("keep-me");
  });
});
