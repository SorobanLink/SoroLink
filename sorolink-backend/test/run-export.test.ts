import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp, type AppInstance } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { Database } from "../src/database.js";
import type { RunReport, RunStatus } from "../src/domain.js";
import { PersistenceCoordinator } from "../src/persistence.js";
import { csvRunExport, ExportCursorCodec } from "../src/run-export.js";
import type { RunExportRow } from "../src/run-store.js";

const secret = "test-export-cursor-secret-0123456789";
const position = { createdAt: "2026-08-09 00:00:00.000001+00", runId: runId(1) };

describe("ExportCursorCodec", () => {
  it("round-trips a position without exposing it as plain text", () => {
    const codec = new ExportCursorCodec(1_000, secret, () => 0);
    const cursor = codec.encode(position, "passed");
    expect(cursor).not.toContain(position.runId);
    expect(codec.decode(cursor, "passed")).toEqual({ ok: true, position });
  });

  it("rejects malformed, tampered, and foreign cursors", () => {
    const codec = new ExportCursorCodec(1_000, secret, () => 0);
    const [body, signature] = codec.encode(position).split(".") as [string, string];
    const forged = Buffer.from(Buffer.from(body, "base64url").toString("utf8").replace(runId(1), runId(2))).toString("base64url");
    const foreign = new ExportCursorCodec(1_000, undefined, () => 0).encode(position);
    for (const cursor of ["garbage", ".", `${body}.`, `${body}.AAAA`, `${forged}.${signature}`, `${body}.${signature}.extra`, foreign]) {
      expect(codec.decode(cursor)).toEqual({ ok: false, reason: "invalid" });
    }
  });

  it("rejects expired cursors and a changed status filter", () => {
    let now = 0;
    const codec = new ExportCursorCodec(1_000, secret, () => now);
    const cursor = codec.encode(position, "passed");
    expect(codec.decode(cursor, "failed")).toEqual({ ok: false, reason: "status-mismatch" });
    expect(codec.decode(cursor)).toEqual({ ok: false, reason: "status-mismatch" });
    now = 999;
    expect(codec.decode(cursor, "passed").ok).toBe(true);
    now = 1_000;
    expect(codec.decode(cursor, "passed")).toEqual({ ok: false, reason: "expired" });
  });
});

describe("csvRunExport formula neutralization", () => {
  it.each([
    ["=1+1", "'=1+1"],
    ["+1", "'+1"],
    ["-1", "'-1"],
    ["@SUM(A1)", "'@SUM(A1)"],
    ["  =1+1", "'  =1+1"],
    ["\t=1+1", "'\t=1+1"],
    ["\ttext", "'\ttext"],
    ["\r=1", "\"'\r=1\""],
    ["=HYPERLINK(\"http://x\",\"y\")", "\"'=HYPERLINK(\"\"http://x\"\",\"\"y\"\")\""],
    ["=1,2", "\"'=1,2\""],
    ["a,b", "\"a,b\""],
    ["say \"hi\"", "\"say \"\"hi\"\"\""],
    ["xlm-payment", "xlm-payment"],
    [" plain", " plain"],
  ])("encodes %j", async (scenarioId, expected) => {
    expect(await csvBody({ scenarioId })).toBe(`${runId(1)},${expected},passed,2026-08-09T00:00:00.000Z,2026-08-09T00:00:01.000Z,1000\r\n`);
  });

  it("leaves numeric columns unprefixed", async () => {
    expect(await csvBody({ durationMs: -5 })).toMatch(/,-5\r\n$/);
  });
});

describe("GET /api/v1/runs/export", () => {
  const runs = Array.from({ length: 1_205 }, (_, index) => databaseRow(index));
  const batches: number[] = [];
  const apps: AppInstance[] = [];
  let now: number;

  beforeEach(() => {
    now = Date.parse("2026-08-09T01:00:00.000Z");
    batches.length = 0;
    // Stand in for PostgreSQL: apply the export query's parameters to fixed rows.
    vi.spyOn(PersistenceCoordinator.prototype, "initialize").mockResolvedValue();
    vi.spyOn(Database.prototype, "query").mockImplementation((async (_text: string, values: unknown[]) => {
      const [, afterCreatedAt, afterRunId, limit, status] = values as [number, string | null, string | null, number, RunStatus | null];
      batches.push(limit);
      const rows = runs
        .filter((row) => status === null || row.status === status)
        .filter((row) => afterCreatedAt === null || `${row.created_at_cursor}|${row.run_id}` > `${afterCreatedAt}|${afterRunId}`)
        .slice(0, limit);
      return { rows, rowCount: rows.length };
    }) as unknown as Database["query"]);
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
    vi.restoreAllMocks();
  });

  function createApp(exportCursorSecret = secret) {
    const app = buildApp({
      config: loadConfig({
        PERSISTENCE_MODE: "published",
        RUN_PERSISTENCE_ENABLED: "true",
        DATABASE_URL: "postgres://localhost/unused",
        RUN_RETENTION_MS: "60000",
        EXPORT_CURSOR_SECRET: exportCursorSecret,
      }),
      ledger: { execute: async () => ({ steps: [], assertions: [] }) },
      clock: () => now,
    });
    apps.push(app);
    return app;
  }

  const exportRuns = (app: AppInstance, query: Record<string, string>) =>
    app.inject({ method: "GET", url: "/api/v1/runs/export", query });

  it("filters both formats by status with bounded reads", async () => {
    const app = createApp();
    const expected = runs.filter((row) => row.status === "failed").map((row) => row.run_id);

    const json = await exportRuns(app, { status: "failed" });
    expect(json.statusCode).toBe(200);
    expect((json.json() as RunReport[]).map((run) => run.id)).toEqual(expected);

    const csv = await exportRuns(app, { format: "csv", status: "failed" });
    expect(csv.statusCode).toBe(200);
    expect(csvRows(csv.body).map((row) => row[0])).toEqual(expected);
    expect(Math.max(...batches)).toBe(500);
  });

  it("exports every status unchanged when no new option is used", async () => {
    const app = createApp();
    const json = (await exportRuns(app, {})).json() as Array<RunReport & { exportCursor?: string }>;
    expect(json).toHaveLength(runs.length);
    expect(json[0]).not.toHaveProperty("exportCursor");
    expect(batches).toEqual([500, 500, 500]);
    const csv = await exportRuns(app, { format: "csv" });
    expect(csv.body.split("\r\n")[0]).toBe("runId,scenarioId,status,createdAt,completedAt,durationMs");
  });

  it.each(["json", "csv"])("rejects an unknown status in %s format", async (format) => {
    const response = await exportRuns(createApp(), { format, status: "unknown" });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("INVALID_REQUEST");
    expect(batches).toEqual([]);
  });

  // Rows 0-2 share a timestamp, 499 ends a batch, and 1204 is the final row.
  it.each([0, 1, 499, 700, 1_204])("resumes JSON after row %i without duplicates or omissions", async (index) => {
    const full = (await exportRuns(createApp(), { includeCursor: "true" })).json() as Array<RunReport & { exportCursor: string }>;
    // A second app with the same secret stands in for a restarted server.
    const resumed = await exportRuns(createApp(), { cursor: full[index]!.exportCursor });
    expect(resumed.statusCode).toBe(200);
    expect((resumed.json() as RunReport[]).map((run) => run.id)).toEqual(runs.slice(index + 1).map((row) => row.run_id));
  });

  it("resumes a filtered CSV export", async () => {
    const app = createApp();
    const full = csvRows((await exportRuns(app, { format: "csv", status: "passed", includeCursor: "true" })).body);
    const resumed = await exportRuns(app, { format: "csv", status: "passed", cursor: full[9]![6]! });
    expect(csvRows(resumed.body).map((row) => row[0])).toEqual(full.slice(10).map((row) => row[0]));
  });

  it("rejects invalid, mismatched, and expired cursors before reading rows", async () => {
    const app = createApp();
    const [first] = (await exportRuns(app, { status: "passed", includeCursor: "true" })).json() as [{ exportCursor: string }];
    const cursor = first.exportCursor;
    batches.length = 0;

    const invalid = await exportRuns(app, { cursor: "garbage" });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe("INVALID_EXPORT_CURSOR");
    const mismatched = await exportRuns(app, { status: "failed", cursor });
    expect(mismatched.statusCode).toBe(400);
    expect(mismatched.json().error.code).toBe("INVALID_EXPORT_CURSOR");
    const foreign = await exportRuns(createApp("another-export-cursor-secret-987654"), { status: "passed", cursor });
    expect(foreign.statusCode).toBe(400);

    now += 60_000;
    const expired = await exportRuns(app, { status: "passed", cursor });
    expect(expired.statusCode).toBe(410);
    expect(expired.json().error.code).toBe("EXPORT_CURSOR_EXPIRED");
    expect(batches).toEqual([]);
  });

  it("documents the export query in OpenAPI", async () => {
    const document = (await createApp().inject({ method: "GET", url: "/openapi.json" })).json();
    const operation = document.paths["/api/v1/runs/export"].get;
    const parameters = operation.parameters as Array<{ name: string; schema: { enum?: string[] } }>;
    expect(parameters.map((parameter) => parameter.name)).toEqual(["format", "status", "includeCursor", "cursor"]);
    expect(parameters[1]!.schema.enum).toEqual(["requested", "validating", "running", "passed", "failed", "cancelled"]);
    expect(operation.responses).toHaveProperty("410");
  });
});

function runId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function databaseRow(index: number) {
  const microseconds = String(Math.floor(index / 3)).padStart(6, "0");
  return {
    run_id: runId(index),
    scenario_id: "xlm-payment",
    scenario_version: "1.0.0",
    scenario_schema_version: 1,
    scenario_content_hash: "sha256:test",
    network: "testnet",
    status: index % 2 === 0 ? "passed" : "failed",
    version: 0,
    created_at: "2026-08-09T00:00:00.000Z",
    completed_at: "2026-08-09T00:00:01.000Z",
    steps: [],
    assertions: [],
    summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0, totalDurationMs: 1_000 },
    error: null,
    duration_ms: "1000",
    created_at_cursor: `2026-08-09 00:00:00.${microseconds}+00`,
  };
}

async function csvBody(overrides: Partial<RunExportRow>): Promise<string> {
  const row: RunExportRow = {
    runId: runId(1),
    scenarioId: "xlm-payment",
    status: "passed",
    createdAt: "2026-08-09T00:00:00.000Z",
    completedAt: "2026-08-09T00:00:01.000Z",
    durationMs: 1_000,
    report: {} as RunReport,
    position,
    ...overrides,
  };
  async function* rows() { yield row; }
  const chunks: string[] = [];
  for await (const chunk of csvRunExport(rows())) chunks.push(chunk);
  return chunks.slice(1).join("");
}

function csvRows(body: string): string[][] {
  return body.trimEnd().split("\r\n").slice(1).map((line) => line.split(","));
}
