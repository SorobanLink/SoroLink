import { test, expect } from "@playwright/test";

// Issue #275: a completed run report must retain status, expected/actual
// values, and transaction links on a 320 CSS pixel viewport without
// introducing horizontal overflow (no scenario details hidden on mobile).
test.describe("Narrow-screen run report (#275)", () => {
  test.use({ viewport: { width: 320, height: 720 } });

  test("renders a completed run report without horizontal overflow at 320px", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    const report = page.locator("[data-testid=report-passed], [data-testid=report-failed], [data-testid=report]").first();
    if (!(await report.isVisible({ timeout: 5000 }).catch(() => false))) {
      test.skip(true, "No completed run report reachable without live backend/Testnet state in this environment.");
      return;
    }

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    const clientWidth = await page.evaluate(() => document.documentElement.clientWidth);
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);

    await expect(report).toBeVisible();
  });
});
