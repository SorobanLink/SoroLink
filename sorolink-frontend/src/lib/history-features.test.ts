import { describe, expect, it, vi, afterEach } from "vitest";
import {
  startRun,
  listScenarioVersions,
  validateTimeRange,
  filterRunsByTimeRange,
  exportRunHistoryCsv,
  ApiError,
  type RunReport,
} from "./api";

function run(overrides: Partial<RunReport> = {}): RunReport {
  return {
    id: "run-1",
    scenarioId: "xlm-payment",
    scenarioVersion: "1.0.0",
    scenarioSchemaVersion: 1,
    scenarioContentHash: "sha256:test",
    network: "testnet",
    status: "passed",
    createdAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    steps: [],
    assertions: [],
    summary: { stepsPassed: 1, stepsFailed: 0, assertionsPassed: 1, assertionsFailed: 0 },
    ...overrides,
  };
}

function mockFetchOnce(response: Partial<Response> & { ok: boolean }) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("#265 startRun with an explicit scenario version", () => {
  it("omits scenarioVersion from the request body when not provided", async () => {
    const fetchMock = mockFetchOnce({ ok: true, json: async () => run() } as Response);
    await startRun("xlm-payment");
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body).not.toHaveProperty("scenarioVersion");
  });

  it("includes the selected scenarioVersion in the request body", async () => {
    const fetchMock = mockFetchOnce({ ok: true, json: async () => run({ scenarioVersion: "2.0.0" }) } as Response);
    await startRun("xlm-payment", undefined, "2.0.0");
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.scenarioVersion).toBe("2.0.0");
  });
});

describe("#265 listScenarioVersions", () => {
  it("returns the parsed version list", async () => {
    mockFetchOnce({
      ok: true,
      json: async () => ({ items: [{ version: 2, schemaVersion: 1, contentHash: "sha256:a", createdAt: "2026-01-01T00:00:00.000Z" }] }),
    } as Response);
    const versions = await listScenarioVersions("xlm-payment");
    expect(versions).toHaveLength(1);
    expect(versions[0]!.version).toBe(2);
  });

  it("surfaces an unavailable-persistence error rather than an empty list", async () => {
    mockFetchOnce({ ok: false, status: 503, json: async () => ({ error: { message: "Exact scenario versions require published persistence mode.", code: "PERSISTENCE_REQUIRED" } }) } as Response);
    await expect(listScenarioVersions("xlm-payment")).rejects.toThrow(ApiError);
  });
});

describe("#264 validateTimeRange", () => {
  it("accepts a range with no bounds set", () => {
    expect(validateTimeRange({})).toBeNull();
  });

  it("accepts a valid start-before-end range", () => {
    expect(validateTimeRange({ startUtc: "2026-01-01T00:00:00.000Z", endUtc: "2026-01-02T00:00:00.000Z" })).toBeNull();
  });

  it("rejects an end-before-start range with an actionable message", () => {
    const error = validateTimeRange({ startUtc: "2026-01-02T00:00:00.000Z", endUtc: "2026-01-01T00:00:00.000Z" });
    expect(error).toMatch(/end.*must not be before.*start/i);
  });

  it("rejects an unparseable date", () => {
    expect(validateTimeRange({ startUtc: "not-a-date", endUtc: "2026-01-01T00:00:00.000Z" })).not.toBeNull();
  });
});

describe("#264 filterRunsByTimeRange", () => {
  const runs = [
    run({ id: "early", completedAt: "2026-01-01T00:00:00.000Z" }),
    run({ id: "middle", completedAt: "2026-01-05T00:00:00.000Z" }),
    run({ id: "late", completedAt: "2026-01-10T00:00:00.000Z" }),
  ];

  it("returns all runs when no range is set", () => {
    expect(filterRunsByTimeRange(runs, {})).toHaveLength(3);
  });

  it("keeps only runs within the UTC window, inclusive of boundaries", () => {
    const filtered = filterRunsByTimeRange(runs, { startUtc: "2026-01-01T00:00:00.000Z", endUtc: "2026-01-05T00:00:00.000Z" });
    expect(filtered.map((r) => r.id)).toEqual(["early", "middle"]);
  });

  it("returns an empty array for a window matching no runs", () => {
    const filtered = filterRunsByTimeRange(runs, { startUtc: "2027-01-01T00:00:00.000Z", endUtc: "2027-01-02T00:00:00.000Z" });
    expect(filtered).toEqual([]);
  });

  it("falls back to createdAt for a run with no completedAt", () => {
    const inProgress = run({ id: "in-progress", completedAt: undefined, createdAt: "2026-01-05T00:00:00.000Z" });
    const filtered = filterRunsByTimeRange([inProgress], { startUtc: "2026-01-04T00:00:00.000Z", endUtc: "2026-01-06T00:00:00.000Z" });
    expect(filtered.map((r) => r.id)).toEqual(["in-progress"]);
  });

  it("does not apply an invalid (end-before-start) range", () => {
    const filtered = filterRunsByTimeRange(runs, { startUtc: "2026-01-10T00:00:00.000Z", endUtc: "2026-01-01T00:00:00.000Z" });
    expect(filtered).toHaveLength(3);
  });
});

describe("#266 exportRunHistoryCsv", () => {
  it("returns parsed CSV content and a derived row count", async () => {
    mockFetchOnce({
      ok: true,
      headers: new Headers({ "content-disposition": 'attachment; filename="runs.csv"' }),
      text: async () => "id,status\nrun-1,passed\nrun-2,failed\n",
    } as unknown as Response);
    const result = await exportRunHistoryCsv();
    expect(result.filename).toBe("runs.csv");
    expect(result.rowCount).toBe(2);
  });

  it("falls back to a default filename when no content-disposition header is present", async () => {
    mockFetchOnce({ ok: true, headers: new Headers(), text: async () => "id,status\n" } as unknown as Response);
    const result = await exportRunHistoryCsv();
    expect(result.filename).toMatch(/^sorolink-run-history-\d{4}-\d{2}-\d{2}\.csv$/);
  });

  it("reports zero rows for a header-only (empty) export without throwing", async () => {
    mockFetchOnce({ ok: true, headers: new Headers(), text: async () => "id,status\n" } as unknown as Response);
    const result = await exportRunHistoryCsv();
    expect(result.rowCount).toBe(0);
  });

  it("throws an ApiError on a failed request instead of returning a success-shaped empty result", async () => {
    mockFetchOnce({ ok: false, status: 503, json: async () => ({ error: { message: "Bulk run export requires persistent run history.", code: "PERSISTENCE_REQUIRED" } }) } as Response);
    await expect(exportRunHistoryCsv()).rejects.toThrow(ApiError);
  });
});
