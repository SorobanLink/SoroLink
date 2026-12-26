import { describe, expect, it, vi } from "vitest";
import { checkBackendConnectivity, formatConnectivityReport, runConnectivityCommand } from "../src/cli.js";

function mockFetch(responses: Record<string, { ok: boolean; status: number } | "timeout" | "network-error">) {
  return vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
    const path = new URL(url).pathname;
    const outcome = responses[path];
    if (outcome === "timeout") {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }
    if (outcome === "network-error") {
      throw new Error("getaddrinfo ENOTFOUND backend");
    }
    return { ok: outcome.ok, status: outcome.status } as Response;
  }) as unknown as typeof fetch;
}

describe("checkBackendConnectivity", () => {
  it("reports success when both /health and /ready return 2xx", async () => {
    const fetchImpl = mockFetch({ "/health": { ok: true, status: 200 }, "/ready": { ok: true, status: 200 } });
    const report = await checkBackendConnectivity({ baseUrl: "http://example.test", fetchImpl });
    expect(report.ok).toBe(true);
    expect(report.health.ok).toBe(true);
    expect(report.ready.ok).toBe(true);
  });

  it("reports failure independently when /ready returns a non-2xx response", async () => {
    const fetchImpl = mockFetch({ "/health": { ok: true, status: 200 }, "/ready": { ok: false, status: 503 } });
    const report = await checkBackendConnectivity({ baseUrl: "http://example.test", fetchImpl });
    expect(report.health.ok).toBe(true);
    expect(report.ready.ok).toBe(false);
    expect(report.ready.status).toBe(503);
    expect(report.ok).toBe(false);
  });

  it("treats a timeout as a bounded failure instead of hanging", async () => {
    const fetchImpl = mockFetch({ "/health": "timeout", "/ready": { ok: true, status: 200 } });
    const report = await checkBackendConnectivity({ baseUrl: "http://example.test", fetchImpl, timeoutMs: 20 });
    expect(report.health.ok).toBe(false);
    expect(report.health.detail).toMatch(/timed out/);
  });

  it("reports a network error without throwing", async () => {
    const fetchImpl = mockFetch({ "/health": "network-error", "/ready": { ok: true, status: 200 } });
    const report = await checkBackendConnectivity({ baseUrl: "http://example.test", fetchImpl });
    expect(report.health.ok).toBe(false);
    expect(report.health.detail).toMatch(/ENOTFOUND/);
  });

  it("formats a readable report", () => {
    const report = {
      baseUrl: "http://example.test",
      health: { name: "health" as const, ok: true, status: 200, detail: "reachable (HTTP 200)" },
      ready: { name: "ready" as const, ok: true, status: 200, detail: "ready (HTTP 200)" },
      ok: true,
    };
    expect(formatConnectivityReport(report)).toContain("PASS  health");
    expect(formatConnectivityReport(report)).toContain("PASS  ready");
  });
});

describe("runConnectivityCommand", () => {
  it("returns exit code 0 when everything is healthy", async () => {
    const fetchImpl = mockFetch({ "/health": { ok: true, status: 200 }, "/ready": { ok: true, status: 200 } });
    const log = vi.fn();
    const code = await runConnectivityCommand({ baseUrl: "http://example.test", fetchImpl }, log);
    expect(code).toBe(0);
    expect(log).toHaveBeenCalled();
  });

  it("returns exit code 1 when a probe fails", async () => {
    const fetchImpl = mockFetch({ "/health": { ok: false, status: 500 }, "/ready": { ok: true, status: 200 } });
    const code = await runConnectivityCommand({ baseUrl: "http://example.test", fetchImpl }, vi.fn());
    expect(code).toBe(1);
  });
});
