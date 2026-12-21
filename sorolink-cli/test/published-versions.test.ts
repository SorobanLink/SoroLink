import { describe, expect, it, vi } from "vitest";
import {
  normalizeScenarioPath,
  createRunReporter,
  listPublishedVersions,
  fetchPublishedVersion,
  PublishedVersionError,
} from "../src/cli.js";

function fakeFetch(status: number, body: unknown) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as typeof fetch;
}

describe("#300 normalizeScenarioPath", () => {
  it("normalizes Windows-style backslash paths", () => {
    expect(normalizeScenarioPath("scenarios\\xlm-payment.json")).toContain("xlm-payment.json");
  });

  it("normalizes POSIX-style paths", () => {
    expect(normalizeScenarioPath("scenarios/xlm-payment.json")).toContain("xlm-payment.json");
  });

  it("resolves mixed separators to the same segments", () => {
    const fromWindows = normalizeScenarioPath("a\\b\\c.json").split(/[\\/]/).join("/");
    const fromPosix = normalizeScenarioPath("a/b/c.json").split(/[\\/]/).join("/");
    expect(fromWindows).toBe(fromPosix);
  });

  it("does not reinterpret a URL as a local path", () => {
    expect(normalizeScenarioPath("https://example.com/scenario.json")).toBe("https://example.com/scenario.json");
  });

  it("does not mangle a Windows drive-letter path", () => {
    expect(normalizeScenarioPath("C:\\scenarios\\run.json")).toMatch(/run\.json$/);
  });
});

describe("#299 createRunReporter quiet mode", () => {
  it("suppresses step and assertion detail when quiet", () => {
    const lines: string[] = [];
    const reporter = createRunReporter(true, (l) => lines.push(l));
    reporter.onStep({ id: "step-1", message: "Payment confirmed." });
    reporter.onAssertion({ message: "Account exists." });
    reporter.onSummary("Result: PASSED");
    expect(lines).toEqual(["Result: PASSED"]);
  });

  it("prints step and assertion detail when not quiet", () => {
    const lines: string[] = [];
    const reporter = createRunReporter(false, (l) => lines.push(l));
    reporter.onStep({ id: "step-1", message: "Payment confirmed." });
    reporter.onAssertion({ message: "Account exists." });
    reporter.onSummary("Result: PASSED");
    expect(lines).toEqual(["step-1: Payment confirmed.", "Account exists.", "Result: PASSED"]);
  });

  it("never suppresses the final summary line, pass or fail", () => {
    const lines: string[] = [];
    const reporter = createRunReporter(true, (l) => lines.push(l));
    reporter.onSummary("Result: FAILED");
    expect(lines).toEqual(["Result: FAILED"]);
  });
});

describe("#297 listPublishedVersions", () => {
  it("fetches bounded version history", async () => {
    const fetchImpl = fakeFetch(200, { items: [{ version: 2, schemaVersion: 1, contentHash: "sha256:a", createdAt: "2026-01-01T00:00:00.000Z" }] });
    const result = await listPublishedVersions("xlm-payment", { fetchImpl });
    expect(result.items).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const calledUrl = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![0] as URL;
    expect(calledUrl.pathname).toBe("/api/v1/scenarios/xlm-payment/versions");
    expect(calledUrl.searchParams.get("limit")).toBe("20");
  });

  it("rejects an out-of-range limit before making a request", async () => {
    const fetchImpl = fakeFetch(200, { items: [] });
    await expect(listPublishedVersions("xlm-payment", { limit: 0, fetchImpl })).rejects.toThrow(PublishedVersionError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces unavailable persistence as a clear error", async () => {
    const fetchImpl = fakeFetch(503, {});
    await expect(listPublishedVersions("xlm-payment", { fetchImpl })).rejects.toThrow("published persistence mode");
  });

  it("surfaces an unknown scenario as a clear error", async () => {
    const fetchImpl = fakeFetch(404, {});
    await expect(listPublishedVersions("missing", { fetchImpl })).rejects.toThrow(/not available/);
  });
});

describe("#298 fetchPublishedVersion", () => {
  it("rejects invalid versions before any network access", async () => {
    const fetchImpl = fakeFetch(200, {});
    await expect(fetchPublishedVersion("xlm-payment", 0, { fetchImpl })).rejects.toThrow(PublishedVersionError);
    await expect(fetchPublishedVersion("xlm-payment", 1.5, { fetchImpl })).rejects.toThrow(PublishedVersionError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fetches the exact requested version", async () => {
    const definition = { id: "xlm-payment", version: "2.0.0" };
    const fetchImpl = fakeFetch(200, definition);
    const result = await fetchPublishedVersion("xlm-payment", 2, { fetchImpl });
    expect(result).toEqual(definition);
    const calledUrl = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![0] as URL;
    expect(calledUrl.pathname).toBe("/api/v1/scenarios/xlm-payment/versions/2");
  });

  it("distinguishes a missing version from a missing scenario", async () => {
    const fetchImpl = fakeFetch(404, {});
    await expect(fetchPublishedVersion("xlm-payment", 99, { fetchImpl })).rejects.toThrow(/version 99 was not found/);
  });

  it("surfaces unavailable persistence as a clear error", async () => {
    const fetchImpl = fakeFetch(503, {});
    await expect(fetchPublishedVersion("xlm-payment", 1, { fetchImpl })).rejects.toThrow("published persistence mode");
  });
});
