import { scenarioSchemaV1, semverVersion } from "./scenario-schema.js";
import { runReportSchemaV1 } from "./report-schema.js";
import { PUBLIC_ERROR_CODES } from "./errors.js";
import { RUN_STATUSES } from "./domain.js";
import { EXPORT_CURSOR_MAX_LENGTH } from "./run-export.js";

const runRequestSchema = {
  type: "object",
  additionalProperties: false,
  required: ["scenarioId"],
  properties: {
    scenarioId: { type: "string" },
    /**
     * Optional exact semantic version selector (issues #71, #42), e.g. "1.0.0".
     *
     * - Published mode: resolves the exact requested version from the active
     *   catalogue source. Returns 404 if that version does not exist.
     * - Disabled (bundled) mode: the bundled registry holds exactly one
     *   version per scenario. If scenarioVersion is supplied and does not
     *   match the bundled version number the request is rejected with 409
     *   SCENARIO_VERSION_MISMATCH so the caller can detect the discrepancy
     *   explicitly rather than silently executing a different definition.
     * - Omitting scenarioVersion always executes the latest definition from
     *   the active catalogue source.
     */
    scenarioVersion: semverVersion,
    inputs: { type: "object", additionalProperties: false },
    /** Issue #145: optional tags for grouping related runs (max 10, 32 chars each). */
    tags: { type: "array", maxItems: 10, items: { type: "string", minLength: 1, maxLength: 32, pattern: "^[a-z0-9][a-z0-9._-]*$" } },
  },
} as const;

/** Issue #243: bounded status and elapsed time for each readiness check. */
const readinessChecksSchema = {
  type: "object",
  required: ["horizon", "database"],
  properties: {
    horizon: { type: "object", required: ["status", "elapsedMs"], properties: { status: { enum: ["ready", "timeout", "unavailable"] }, elapsedMs: { type: "integer", minimum: 0 } } },
    database: { type: "object", required: ["status", "elapsedMs"], properties: { status: { enum: ["disabled", "ready", "timeout", "unavailable"] }, elapsedMs: { type: "integer", minimum: 0 } } },
  },
} as const;

const readinessSchema = {
  type: "object",
  required: ["status", "network", "database", "services", "checks", "capacity"],
  properties: {
    status: { enum: ["ready", "unavailable"] },
    network: { const: "testnet" },
    database: { enum: ["disabled", "ready", "unavailable"] },
    services: {
      type: "object",
      required: ["horizon", "database"],
      properties: {
        horizon: { enum: ["ready", "unavailable"] },
        database: { enum: ["disabled", "ready", "unavailable"] },
      },
    },
    checks: readinessChecksSchema,
    /**
     * Effective run-capacity limits (issue #255). Exposes only the configured
     * concurrency limit and the number of currently active runs so operators
     * can tell whether configured concurrency is constraining accepted work.
     * No internal configuration keys, credentials, or other sensitive values
     * are included.
     */
    capacity: {
      type: "object",
      required: ["configuredMaxActiveRuns", "activeRuns"],
      properties: {
        configuredMaxActiveRuns: {
          type: "integer",
          minimum: 1,
          description: "Configured maximum number of concurrently active runs.",
        },
        activeRuns: {
          type: "integer",
          minimum: 0,
          description: "Number of runs currently active (requested, validating, or running).",
        },
      },
    },
  },
} as const;

const catalogueFingerprintSchema = {
  type: "object",
  additionalProperties: false,
  required: ["fingerprint", "catalogueVersion", "scenarioCount"],
  properties: {
    fingerprint: {
      type: "string",
      description: "Deterministic fingerprint of the active published catalogue, computed with the same canonicalization used for scenario ETags and content hashes. Changes whenever any published definition changes.",
    },
    catalogueVersion: {
      type: "string",
      description: "Opaque catalogue version metadata identifying the active published catalogue snapshot.",
    },
    scenarioCount: {
      type: "integer",
      minimum: 0,
      description: "Number of published scenarios included in the fingerprint.",
    },
  },
} as const;

export function openApiDocument() {
  return {
    openapi: "3.1.0",
    info: { title: "SoroLink API", version: "1.0.0", description: "Bounded declarative Stellar Testnet scenario execution." },
    servers: [{ url: "/" }],
    paths: {
      "/health": { get: { operationId: "getHealth", responses: { "200": { description: "Healthy", content: { "application/json": { schema: { type: "object", required: ["status", "network"], properties: { status: { const: "ok" }, network: { const: "testnet" } } } } } } } } },
      "/metrics": { get: { operationId: "getMetrics", description: "Optional Prometheus text-format process metrics, available only when METRICS_ENABLED=true.", responses: { "200": { description: "Prometheus metrics", content: { "text/plain": { schema: { type: "string" } } } }, "404": { description: "Metrics are disabled" } } } },
      "/ready": {
        get: {
          operationId: "getReadiness",
          description: [
            "Readiness probe. Performs GET /fee_stats against Horizon and, in persistence mode, SELECT 1 against the database. Use /health for liveness.",
            "checks reports the status and elapsed milliseconds of each probe.",
            "The `capacity` detail exposes the configured maximum number of concurrently active runs and the current active-run count (issue #255).",
            "It contains no internal configuration keys or sensitive values, and remains available when metrics are disabled.",
          ].join(" "),
          responses: {
            "200": { description: "Ready", content: { "application/json": { schema: readinessSchema } } },
            "503": { description: "Horizon or database unavailable", content: { "application/json": { schema: readinessSchema } } },
          },
        },
      },
      "/api/v1/scenarios": {
        get: {
          operationId: "listScenarios",
          description: "Returns the current scenario catalogue. Supports conditional GET: provide the ETag from a previous response in If-None-Match to receive 304 when the catalogue has not changed.",
          responses: {
            "200": {
              description: "Scenario catalogue",
              content: { "application/json": { schema: { type: "object", required: ["items"], properties: { items: { type: "array", items: { $ref: "#/components/schemas/ScenarioSummary" } } } } } },
              headers: {
                "ETag": { schema: { type: "string" }, description: "Deterministic fingerprint of the catalogue contents. Changes whenever a version number or content hash changes." },
                "Cache-Control": { schema: { type: "string" }, description: "Cache revalidation directive." },
              },
            },
            "304": { description: "Catalogue unchanged — client's cached copy is still current." },
          },
        },
      },
      "/api/v1/scenarios/fingerprint": {
        get: {
          operationId: "getCatalogueFingerprint",
          summary: "Published catalogue fingerprint",
          description: [
            "Returns a lightweight deterministic fingerprint and catalogue version metadata for the active published catalogue (issue #254).",
            "The fingerprint uses the same canonicalization as scenario ETags and content hashes, so ordering of catalogue entries is stable and any definition change changes the fingerprint.",
            "No scenario definitions are returned; use GET /api/v1/scenarios or GET /api/v1/scenarios/{scenarioId} for definitions.",
          ].join(" "),
          responses: {
            "200": {
              description: "Catalogue fingerprint and version metadata",
              content: { "application/json": { schema: catalogueFingerprintSchema } },
            },
          },
        },
      },
      "/api/v1/scenarios/{scenarioId}": { get: { operationId: "getScenario", parameters: [{ name: "scenarioId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Scenario definition", content: { "application/json": { schema: { $ref: "#/components/schemas/ScenarioV1" } } } }, "404": { description: "Not found", ...apiErrorContent } } } },
      "/api/v1/schemas/scenario-v1.json": {
        get: {
          operationId: "getScenarioSchemaV1",
          summary: "Canonical scenario JSON Schema (v1)",
          description: [
            "Returns the machine-readable JSON Schema for scenario definitions at schema version 1.",
            "The schema is served directly from the authoritative TypeScript source — there is no secondary copy.",
            "Note: JSON Schema alone cannot express all semantic constraints. The following additional rules",
            "are enforced by the server at validation time but are not representable in JSON Schema:",
            "- Exactly one native asset must be present in `assets`.",
            "- All `id` references in `steps` and `assertions` must resolve to a declared account, asset, or step.",
            "- No duplicate `id` values are allowed within each of `accounts`, `assets`, or `steps`.",
            "- `changeTrust` may not target a native asset.",
            "- `trustlineExists`/`trustlineMissing` assertions may not target a native asset.",
            "- Amount values (decimal strings) must not exceed Stellar's signed 64-bit stroops limit.",
            "- Payment memo and transactionMemoEquals memo must contain valid Unicode and at most 28 UTF-8 bytes, not characters. Empty text is permitted; an omitted memo means no memo.",
            "- transactionMemoEquals must reference a payment step and compares the successful Horizon transaction's text memo, not the input definition.",
            "- Secret seeds and URLs are forbidden in all string fields.",
            "- The total serialized definition must not exceed 16 384 bytes.",
          ].join(" "),
          responses: {
            "200": {
              description: "Canonical v1 scenario schema",
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
      },
      "/api/v1/scenarios/validate": { post: { operationId: "validateScenario", description: "Without dryRun, validates the JSON Schema only. With ?dryRun=true, also validates account/asset/step/assertion references and operation feasibility without making Testnet calls.", parameters: [{ name: "dryRun", in: "query", required: false, schema: { type: "string", enum: ["true", "false"], default: "false" } }], requestBody: definitionBody(), responses: { "200": { description: "Validated scenario and content hash", content: { "application/json": { schema: { type: "object", required: ["valid", "scenarioId", "scenarioVersion", "schemaVersion", "contentHash"], properties: { valid: { const: true }, scenarioId: { type: "string" }, scenarioVersion: semverVersion, schemaVersion: { const: 1 }, contentHash: { type: "string" }, dryRun: { type: "boolean", const: true } } } } } }, "400": { description: "Invalid scenario with structured validation errors in dry-run mode", ...apiErrorContent }, "415": { description: "UNSUPPORTED_MEDIA_TYPE — Content-Type is not application/json, application/yaml, application/x-yaml, or text/yaml (issue #77), or UNSUPPORTED_CONTENT_ENCODING — Content-Encoding is not identity, gzip, or deflate", ...apiErrorContent } } } },
      "/api/v1/scenarios/validate/bulk": {
        post: {
          operationId: "validateScenariosBulk",
          summary: "Bulk validate bounded scenario definitions",
          description: [
            "Validates multiple JSON/YAML scenario definitions without executing them or making any ledger/Horizon calls.",
            "Accepts a JSON body of the form { definitions: [...] } where each entry is a scenario definition object or a JSON/YAML string.",
            "At most 20 definitions may be submitted per request; larger batches are rejected with 400 INVALID_REQUEST.",
            "Returns exactly one result per input, in input order, each carrying its zero-based index and structured validation issues.",
            "Definitions are never persisted and no runs are created.",
          ].join(" "),
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["definitions"],
                  properties: {
                    definitions: {
                      type: "array",
                      minItems: 1,
                      maxItems: 20,
                      items: { oneOf: [{ $ref: "#/components/schemas/ScenarioV1" }, { type: "string" }] },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "One validation result per submitted definition",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["results", "total", "validCount", "invalidCount"],
                    properties: {
                      results: { type: "array", items: { $ref: "#/components/schemas/BulkValidationResult" } },
                      total: { type: "integer", minimum: 1, maximum: 20 },
                      validCount: { type: "integer", minimum: 0, maximum: 20 },
                      invalidCount: { type: "integer", minimum: 0, maximum: 20 },
                    },
                  },
                },
              },
            },
            "400": { description: "INVALID_REQUEST — malformed body, empty definitions array, or more than 20 definitions", ...apiErrorContent },
            "415": { description: "UNSUPPORTED_MEDIA_TYPE — Content-Type is not application/json, or UNSUPPORTED_CONTENT_ENCODING — Content-Encoding is not identity, gzip, or deflate", ...apiErrorContent },
          },
        },
      },
      "/api/v1/scenarios/{scenarioId}/versions": { get: { operationId: "listScenarioVersions", description: "Rejects unknown query parameters, duplicate query keys, and non-integer-text limit/cursor values (decimals, scientific notation, empty strings) with 400 INVALID_REQUEST (issue #78).", parameters: [scenarioIdParameter, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } }, { name: "cursor", in: "query", schema: { type: "integer", minimum: 1 } }], responses: { "200": { description: "Bounded immutable version history", content: { "application/json": { schema: { type: "object", required: ["items"], properties: { items: { type: "array", items: { $ref: "#/components/schemas/ScenarioSummary" } }, nextCursor: { type: "integer" } } } } } }, "400": { description: "INVALID_REQUEST — malformed scenarioId, limit, or cursor, or unknown query parameter", ...apiErrorContent }, "503": { description: "Persistence not enabled or unavailable", ...apiErrorContent } } } },
      "/api/v1/scenarios/{scenarioId}/versions/{version}": { get: { operationId: "getScenarioVersion", description: "Rejects a non-integer-text version path segment with 400 INVALID_REQUEST (issue #78).", parameters: [scenarioIdParameter, versionParameter], responses: { "200": { description: "Exact immutable scenario version", content: { "application/json": { schema: { $ref: "#/components/schemas/ScenarioV1" } } } }, "400": { description: "INVALID_REQUEST — malformed scenarioId or version", ...apiErrorContent }, "404": { description: "Not found", ...apiErrorContent } } } },
      "/api/v1/scenarios/{scenarioId}/versions/{version}/export": { get: { operationId: "exportScenarioVersion", description: "Rejects unknown query parameters, a non-integer-text version, or an unrecognised format with 400 INVALID_REQUEST (issue #78).", parameters: [scenarioIdParameter, versionParameter, { name: "format", in: "query", schema: { type: "string", enum: ["json", "yaml"], default: "json" } }], responses: { "200": { description: "Canonical version export", content: { "application/json": { schema: { $ref: "#/components/schemas/ScenarioV1" } }, "application/yaml": { schema: { type: "string" } } } }, "400": { description: "INVALID_REQUEST — malformed scenarioId, version, or format, or unknown query parameter", ...apiErrorContent }, "404": { description: "Not found", ...apiErrorContent } } } },
      "/api/v1/runs/export": {
        get: {
          operationId: "exportRuns",
          description: [
            "Streams retained persistent run reports, oldest first. JSON returns the full reports; CSV returns runId, scenarioId, status, createdAt, completedAt, and durationMs.",
            "CSV text cells that spreadsheet software could evaluate as formulas are prefixed with an apostrophe.",
            "With includeCursor=true, every JSON item and CSV row also carries an opaque exportCursor.",
            "To resume an interrupted export, pass the exportCursor of the last complete row as cursor with the same status filter.",
            "Cursors expire RUN_RETENTION_MS after they are issued and, unless EXPORT_CURSOR_SECRET is configured, when the server restarts.",
          ].join(" "),
          parameters: [
            { name: "format", in: "query", required: false, schema: { type: "string", enum: ["json", "csv"], default: "json" } },
            { name: "status", in: "query", required: false, description: "Export only runs with this status. Omit to export every status.", schema: { type: "string", enum: RUN_STATUSES } },
            { name: "includeCursor", in: "query", required: false, description: "Add an exportCursor to every JSON item or CSV row.", schema: { type: "string", enum: ["true", "false"], default: "false" } },
            { name: "cursor", in: "query", required: false, description: "Resume after the row that carried this exportCursor.", schema: { type: "string", minLength: 1, maxLength: EXPORT_CURSOR_MAX_LENGTH } },
          ],
          responses: {
            "200": { description: "Streamed run export", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/RunExportItem" } } }, "text/csv": { schema: { type: "string" } } } },
            "400": { description: "INVALID_REQUEST — invalid format, status, or includeCursor, or unknown query parameter; or INVALID_EXPORT_CURSOR — malformed or tampered cursor, or one issued for a different status filter", ...apiErrorContent },
            "410": { description: "EXPORT_CURSOR_EXPIRED — restart the export without a cursor", ...apiErrorContent },
            "501": { description: "Persistent run history is not enabled", ...apiErrorContent },
          },
        },
      },
      "/api/v1/runs": {
        post: {
          operationId: "startCataloguedRun",
          summary: "Start a run from the catalogue",
          description: [
            "Starts a run using a published or bundled scenario. Run reports are retained for the configured TTL and terminal reports may be evicted early when the bounded store reaches capacity.",
            "Run creation uses a fixed-window per-client-IP limit configured by RUN_RATE_LIMIT_MAX and RATE_LIMIT_WINDOW_MS; requests over quota receive 429 RATE_LIMITED.",
            "Supports idempotency via the",
            "Idempotency-Key header (issue #72): sending the same key with the same canonical",
            "request body within the retention window returns the original run without re-executing.",
            "Sending the same key with a different body returns 409 IDEMPOTENCY_CONFLICT.",
            "When the idempotency store is full the request is rejected with 503 IDEMPOTENCY_CAPACITY.",
          ].join(" "),
          parameters: [idempotencyKeyHeader],
          requestBody: { required: true, content: { "application/json": { schema: runRequestSchema } } },
          responses: {
            "202": { description: "Run accepted", content: { "application/json": { schema: { $ref: "#/components/schemas/RunReport" } } }, headers: rateLimitHeaders },
            "400": { description: "Invalid request", ...apiErrorContent },
            "404": { description: "Scenario not found", ...apiErrorContent },
            "409": { description: "SCENARIO_VERSION_MISMATCH — bundled version differs from requested, or IDEMPOTENCY_CONFLICT — same key, different body", ...apiErrorContent },
            "429": { description: "RATE_LIMITED — per-IP run creation quota exceeded", ...apiErrorContent, headers: rateLimitedHeaders },
            "503": { description: "IDEMPOTENCY_CAPACITY, RUNNER_AT_CAPACITY, or DATABASE_POOL_EXHAUSTED", ...apiErrorContent },
          },
        },
        get: {
          operationId: "listRuns",
          summary: "List retained runs",
          description: [
            "Issue #41: list of retained runs, newest first, with deterministic ordering.",
            "Supports offset pagination (`offset`, `nextOffset`) and opaque cursor pagination (`cursor`, `nextCursor`); `nextOffset` and `nextCursor` are present only when more runs exist.",
            "Optional filters are applied before pagination: `status` (terminal status), `scenarioId`, `tag`, and inclusive/exclusive UTC creation-time bounds (`createdAfter`, `createdBefore`).",
            "Out-of-range or non-integer `limit`/`offset` values, unsupported `status` values, malformed `scenarioId`, malformed or reversed time ranges, malformed cursors, and unknown query parameters return 400 INVALID_REQUEST.",
          ].join(" "),
          parameters: [
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
            { name: "offset", in: "query", schema: { type: "integer", minimum: 0, default: 0 } },
            { name: "cursor", in: "query", required: false, schema: { type: "string" }, description: "Opaque cursor returned as `nextCursor` by a previous page. Malformed cursors return 400 INVALID_REQUEST." },
            { name: "status", in: "query", required: false, schema: { type: "string", enum: ["passed", "failed", "cancelled"] }, description: "Filter by terminal run status. Unsupported values return 400 INVALID_REQUEST." },
            { name: "scenarioId", in: "query", required: false, schema: { type: "string", pattern: "^[a-z0-9-]+$" }, description: "Filter by scenario ID. Malformed values return 400 INVALID_REQUEST." },
            { name: "createdAfter", in: "query", required: false, schema: { type: "string", format: "date-time" }, description: "Exclusive lower bound on run creation time (UTC ISO-8601). Malformed values, or a range where the lower bound is not before the upper bound, return 400 INVALID_REQUEST." },
            { name: "createdBefore", in: "query", required: false, schema: { type: "string", format: "date-time" }, description: "Inclusive upper bound on run creation time (UTC ISO-8601). Malformed values, or a reversed range, return 400 INVALID_REQUEST." },
            { name: "tag", in: "query", required: false, schema: { type: "string", minLength: 1, maxLength: 32, pattern: "^[a-z0-9][a-z0-9._-]*$" }, description: "Issue #145: filter by exact tag match." },
          ],
          responses: {
            "200": {
              description: "Page of run reports",
              content: { "application/json": { schema: { type: "object", required: ["items", "limit", "offset"], properties: { items: { type: "array", items: { $ref: "#/components/schemas/RunReport" } }, limit: { type: "integer" }, offset: { type: "integer" }, nextOffset: { type: "integer" }, nextCursor: { type: "string" }, hasMore: { type: "boolean" } } } } },
            },
            "400": { description: "INVALID_REQUEST — limit outside 1–100, negative or non-integer offset, unsupported status, malformed scenarioId, malformed or reversed time range, malformed cursor, or unknown query parameter", ...apiErrorContent },
          },
        },
      },
      "/api/v1/runs/definitions": {
        post: {
          operationId: "startDefinitionRun",
          description: [
            "Starts a run from an inline scenario definition. Supports idempotency via the",
            "Idempotency-Key header (issue #72): same semantics as POST /api/v1/runs.",
          ].join(" "),
          parameters: [idempotencyKeyHeader],
          requestBody: definitionBody(),
          responses: {
            "202": { description: "Declarative run accepted", content: { "application/json": { schema: { $ref: "#/components/schemas/RunReport" } } }, headers: rateLimitHeaders },
            "400": { description: "Invalid scenario", ...apiErrorContent },
            "409": { description: "IDEMPOTENCY_CONFLICT — same key, different body", ...apiErrorContent },
            "415": { description: "UNSUPPORTED_MEDIA_TYPE — Content-Type is not application/json, application/yaml, application/x-yaml, or text/yaml (issue #77), or UNSUPPORTED_CONTENT_ENCODING — Content-Encoding is not identity, gzip, or deflate", ...apiErrorContent },
            "429": { description: "RATE_LIMITED — per-IP run creation quota exceeded", ...apiErrorContent, headers: rateLimitedHeaders },
            "503": { description: "IDEMPOTENCY_CAPACITY, RUNNER_AT_CAPACITY, or DATABASE_POOL_EXHAUSTED", ...apiErrorContent },
          },
        },
      },
      "/api/v1/runs/{runId}": {
        get: {
          operationId: "getRun",
          description: [
            "Returns the current run report. Terminal reports (status passed/failed) include an `expiresAt`",
            "hint (issue #76): the configured retention window measured from when the run became terminal.",
            "Active reports never include `expiresAt` — a running run has no terminal expiry to claim.",
            "`expiresAt` is a best-effort upper bound, not a guarantee: the in-memory run store may evict a",
            "terminal run earlier under capacity pressure, and no run state survives a process restart.",
            "Supports conditional GET with `If-None-Match`; a matching report returns 304 without a body.",
            "Responses include an ETag for the complete representation and `Cache-Control: no-cache`,",
            "so active reports are revalidated rather than treated as immutable.",
          ].join(" "),
          parameters: [{ name: "runId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": {
              description: "Run report",
              content: { "application/json": { schema: { $ref: "#/components/schemas/RunReport" } } },
              headers: {
                "ETag": { schema: { type: "string" }, description: "Fingerprint of the complete run representation; changes when any report field changes." },
                "Cache-Control": { schema: { type: "string" }, description: "no-cache requires revalidation before reuse, including for active reports." },
              },
            },
            "304": { description: "Run report unchanged; no response body." },
            "404": { description: "Not found", ...apiErrorContent },
          },
        },
        delete: {
          operationId: "cancelRun",
          summary: "Cancel an active run",
          description: [
            "Transitions an active run (requested, validating, or running) to the cancelled terminal state.",
            "Returns 409 RUN_ALREADY_TERMINAL when the run is already in a terminal state (passed, failed, or cancelled).",
            "Returns 404 when the run does not exist.",
            "Cancellation signals the runner to stop after the current step completes; mid-step interruption is out of scope.",
          ].join(" "),
          parameters: [{ name: "runId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": { description: "Run successfully cancelled; returns the final run report with status=cancelled." },
            "404": { description: "RUN_NOT_FOUND — run does not exist" },
            "409": { description: "RUN_ALREADY_TERMINAL — run is already in a terminal state" },
          },
        },
      },
      "/api/v1/runs/{runId}/report": {
        get: {
          operationId: "downloadRunReport",
          description: "Final JSON report for a terminal run, including the same best-effort `expiresAt` retention hint and ETag revalidation behavior as GET /api/v1/runs/{runId}.",
          parameters: [{ name: "runId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": {
              description: "Final JSON report",
              content: { "application/json": { schema: { $ref: "#/components/schemas/RunReport" } } },
              headers: {
                "ETag": { schema: { type: "string" }, description: "Fingerprint of the complete report representation." },
                "Cache-Control": { schema: { type: "string" }, description: "no-cache requires revalidation before reuse." },
              },
            },
            "304": { description: "Report unchanged; no response body." },
            "409": { description: "Run incomplete", ...apiErrorContent },
            "404": { description: "Not found", ...apiErrorContent },
          },
        },
      },
      "/api/v1/runs/{runId}/finalize": {
        post: {
          operationId: "finalizeRun",
          summary: "Finalize a run report",
          description: [
            "Persists a terminal run report using optimistic concurrency control (issue #252).",
            "When a concurrent writer has already advanced the run's persisted version, the stale write is rejected with 409 RUN_FINALIZATION_CONFLICT.",
            "The newest persisted evidence is preserved and is never overwritten with stale state; the response body carries the current persisted RunReport so the caller can reconcile and read the authoritative report.",
            "Optimistic concurrency checks are never bypassed.",
          ].join(" "),
          parameters: [{ name: "runId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/RunReport" } } } },
          responses: {
            "200": { description: "Run report finalized and persisted", content: { "application/json": { schema: { $ref: "#/components/schemas/RunReport" } } } },
            "404": { description: "RUN_NOT_FOUND — run does not exist", ...apiErrorContent },
            "409": {
              description: "RUN_FINALIZATION_CONFLICT — a concurrent writer advanced the run version; the newest persisted report is preserved and returned in the response body.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["error", "current"],
                    properties: {
                      error: { $ref: "#/components/schemas/ApiErrorEnvelope/properties/error" },
                      current: { $ref: "#/components/schemas/RunReport" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/api/v1/runs/{runId}/events": {
        get: {
          operationId: "streamRunEvents",
          summary: "Stream run status updates over server-sent events",
          description: [
            "Opt-in server-sent events (SSE) stream for a single run (issue #236).",
            "Responds with `Content-Type: text/event-stream` and `Cache-Control: no-cache`.",
            "Each event carries only sanitized run status and step evidence; generated keys and raw upstream responses are never included.",
            "Event names and payloads:",
            "`run` — a sanitized run status snapshot (`{ runId, status, steps, updatedAt }`), sent immediately on connect and whenever the run status or step evidence changes.",
            "`done` — sent once when the run reaches a terminal status (`passed`, `failed`, or `cancelled`), carrying the same sanitized snapshot shape as `run`.",
            "`timeout` — sent when the configured stream timeout elapses before the run reaches a terminal status.",
            "The stream is closed after a terminal status (`done`), on client disconnect, or when the configured timeout elapses.",
            "Returns 404 when the run does not exist.",
          ].join(" "),
          parameters: [{ name: "runId", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": {
              description: "Server-sent event stream of sanitized run status updates.",
              content: {
                "text/event-stream": {
                  schema: { type: "string" },
                  description: "SSE frames with event names `run`, `done`, and `timeout`. Payloads contain only sanitized run status and step evidence.",
                },
              },
              headers: {
                "Cache-Control": { schema: { type: "string" }, description: "no-cache — the stream must not be cached." },
                "Connection": { schema: { type: "string" }, description: "keep-alive while the stream is open." },
              },
            },
            "404": { description: "Not found", ...apiErrorContent },
          },
        },
      },
    },
    components: {
      schemas: {
        ScenarioV1: scenarioSchemaV1,
        ScenarioSummary: {
          type: "object",
          required: ["id", "version", "name", "description", "contentHash"],
          properties: {
            id: { type: "string" },
            version: semverVersion,
            name: { type: "string" },
            description: { type: "string" },
            contentHash: { type: "string" },
          },
        },
        CatalogueFingerprint: catalogueFingerprintSchema,
        Readiness: readinessSchema,
        CataloguedRunRequest: runRequestSchema,
        RunReport: runReportSchemaV1,
        ValidationIssue: {
          type: "object",
          required: ["path", "message"],
          properties: {
            path: { type: "string", description: "JSON Pointer-ish location of the offending value." },
            message: { type: "string" },
            code: { type: "string" },
          },
        },
        BulkValidationResult: {
          type: "object",
          required: ["index", "valid", "issues"],
          properties: {
            index: { type: "integer", minimum: 0, description: "Zero-based position of the input definition." },
            valid: { type: "boolean" },
            scenarioId: { type: "string" },
            scenarioVersion: semverVersion,
            schemaVersion: { const: 1 },
            contentHash: { type: "string" },
            issues: { type: "array", items: { $ref: "#/components/schemas/ValidationIssue" } },
          },
        },
        RunExportItem: {
          ...runReportSchemaV1,
          $id: "https://sorolink.dev/schemas/run-export-item-v1.json",
          description: "Run report, plus an exportCursor when the export was requested with includeCursor=true.",
          properties: { ...runReportSchemaV1.properties, exportCursor: { type: "string", maxLength: EXPORT_CURSOR_MAX_LENGTH } },
        },
        StellarErrorCode: {
          type: "string",
          description: "Stable SoroLink error code. Raw Stellar protocol result codes remain available in stellarTransactionCode and stellarOperationCodes.",
          enum: [
            "STELLAR_OPERATION_FAILED", "STELLAR_UNAUTHORIZED", "STELLAR_SOURCE_ACCOUNT_NOT_FOUND",
            "STELLAR_OPERATION_NOT_SUPPORTED", "STELLAR_TOO_MANY_SUBENTRIES", "STELLAR_WORK_LIMIT_EXCEEDED",
            "STELLAR_TRUSTLINE_NOT_FOUND", "STELLAR_INSUFFICIENT_BALANCE", "STELLAR_TRUSTLINE_LIMIT_EXCEEDED",
            "STELLAR_ISSUER_NOT_FOUND", "STELLAR_INSUFFICIENT_RESERVE", "STELLAR_ASSET_NOT_AUTHORIZED",
            "STELLAR_MALFORMED_OPERATION", "STELLAR_DESTINATION_NOT_FOUND", "STELLAR_SOURCE_NOT_AUTHORIZED",
            "STELLAR_SOURCE_TRUSTLINE_NOT_FOUND", "STELLAR_TRANSACTION_FAILED", "STELLAR_TRANSACTION_TOO_EARLY",
            "STELLAR_TRANSACTION_TOO_LATE", "STELLAR_TRANSACTION_MISSING_OPERATION", "STELLAR_BAD_SEQUENCE",
            "STELLAR_BAD_AUTHORIZATION", "STELLAR_INSUFFICIENT_FEE_BALANCE", "STELLAR_INSUFFICIENT_FEE",
            "STELLAR_NETWORK_INTERNAL_ERROR", "STELLAR_TRANSACTION_NOT_SUPPORTED",
          ],
        },
        ApiErrorEnvelope: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message", "requestId", "details"],
              properties: {
                code: { type: "string", enum: [...PUBLIC_ERROR_CODES] },
                message: { type: "string" },
                requestId: { type: "string" },
                details: { type: "array", items: { type: "string" }, maxItems: 50 },
              },
            },
          },
        },
      },
    },
  } as const;
}

const apiErrorContent = {
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiErrorEnvelope" } } },
} as const;

/**
 * Authoritative list of public error codes (issue #248). Re-exported from the
 * runtime catalogue so the OpenAPI document and API documentation can be
 * validated against a single source of truth.
 */
export const publicErrorCodes = PUBLIC_ERROR_CODES;

const rateLimitHeaders = {
  "X-RateLimit-Limit": { schema: { type: "integer" }, description: "Maximum requests allowed in the configured fixed window." },
  "X-RateLimit-Remaining": { schema: { type: "integer" }, description: "Requests remaining in the current window." },
} as const;

const rateLimitedHeaders = {
  ...rateLimitHeaders,
  "Retry-After": { schema: { type: "integer" }, description: "Seconds until a rejected request can be retried." },
} as const;

const scenarioIdParameter = { name: "scenarioId", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9-]+$" } } as const;
const versionParameter = { name: "version", in: "path", required: true, schema: { type: "integer", minimum: 1 } } as const;
const idempotencyKeyHeader = {
  name: "Idempotency-Key",
  in: "header",
  required: false,
  schema: { type: "string", minLength: 1, maxLength: 128 },
  description: "Optional client-generated key. Identical key + body within the retention window returns the original run. Identical key + different body returns 409.",
} as const;

/**
 * Mutation endpoints (issue #77) accept exactly: `application/json`,
 * `application/yaml`, `application/x-yaml`, and `text/yaml`. A charset
 * parameter (e.g. `application/yaml; charset=utf-8`) is accepted on the
 * YAML media types. Any other Content-Type is rejected with 415
 * UNSUPPORTED_MEDIA_TYPE — a stable, documented error code, not a generic
 * internal error.
 */
function definitionBody() {
  return {
    required: true,
    content: {
      "application/json": { schema: { $ref: "#/components/schemas/ScenarioV1" } },
      "application/yaml": { schema: { type: "string" } },
      "application/x-yaml": { schema: { type: "string" } },
      "text/yaml": { schema: { type: "string" } },
    },
  } as const;
}