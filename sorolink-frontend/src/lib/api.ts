export interface ScenarioSummary {
  id: string;
  version: string;
  name: string;
  description: string;
  contentHash: string;
}

export type RunStatus = "requested" | "validating" | "running" | "passed" | "failed" | "cancelled";

export interface StepResult {
  id: string;
  type: string;
  status: "passed" | "failed";
  transactionHash?: string;
  ledger?: number;
  stellarTransactionCode?: string;
  stellarOperationCodes?: string[];
  message: string;
  /**
   * Issue #28: optional step timing evidence from the backend. Older reports
   * omit these fields, so a missing or malformed value must never invalidate
   * the report; the dashboard simply hides the elapsed time.
   */
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
}

export interface AssertionResult {
  type: string;
  status: "passed" | "failed";
  expected: JsonValue;
  actual: JsonValue;
  message: string;
}

export interface RunReport {
  id: string;
  scenarioId: string;
  scenarioVersion: string;
  scenarioSchemaVersion: 1;
  scenarioContentHash: string;
  network: "testnet";
  status: RunStatus;
  createdAt: string;
  completedAt?: string;
  /** Untrusted optional hint; malformed values must not invalidate a report. */
  expiresAt?: unknown;
  steps: StepResult[];
  assertions: AssertionResult[];
  summary: {
    stepsPassed: number;
    stepsFailed: number;
    assertionsPassed: number;
    assertionsFailed: number;
  };
  error?: {
    code: string;
    message: string;
    category: "stellar" | "network" | "timeout" | "capacity" | "validation" | "internal";
    retryable: boolean;
    failedStepId?: string;
    stellarTransactionCode?: string;
    stellarOperationCodes?: string[];
  };
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    /**
     * Issue #269: the backend's per-request correlation ID, when present,
     * so a user can hand it to support to correlate with backend logs.
     * Intentionally never includes stack traces, request bodies, or other
     * backend internals -- only this opaque ID string.
     */
    readonly requestId?: string,
  ) {
    super(message);
  }
}

export async function listScenarios(signal?: AbortSignal): Promise<ScenarioSummary[]> {
  const data = await request("/api/backend/api/v1/scenarios", { signal }, isScenarioList);
  return data.items;
}

/**
 * Issue #265: an explicit `scenarioVersion` reproduces a run against an
 * exact immutable published version instead of always running the latest.
 * Omitted entirely (not sent as undefined) when not selected, matching the
 * existing default-to-latest behavior.
 */
export function startRun(scenarioId: string, idempotencyKey?: string, scenarioVersion?: string): Promise<RunReport> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (idempotencyKey) {
    headers["idempotency-key"] = idempotencyKey;
  }
  return request("/api/backend/api/v1/runs", {
    method: "POST",
    headers,
    body: JSON.stringify({ scenarioId, inputs: {}, ...(scenarioVersion ? { scenarioVersion } : {}) }),
  }, isRunReport);
}

export interface ScenarioVersionSummary {
  version: number;
  schemaVersion: 1;
  contentHash: string;
  createdAt: string;
}

function isScenarioVersionSummary(value: unknown): value is ScenarioVersionSummary {
  return isRecord(value)
    && isNonNegativeInteger(value.version)
    && value.schemaVersion === 1
    && isString(value.contentHash)
    && isString(value.createdAt);
}

function isScenarioVersionList(value: unknown): value is { items: ScenarioVersionSummary[] } {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(isScenarioVersionSummary);
}

/**
 * Issue #265: list available immutable published versions for a scenario,
 * so a user can choose one before starting a run. A 503 (no published
 * persistence configured) or 404 (scenario unknown) must not be treated as
 * "no versions available" -- callers should surface the thrown ApiError
 * rather than silently falling back to latest.
 */
export async function listScenarioVersions(scenarioId: string, signal?: AbortSignal): Promise<ScenarioVersionSummary[]> {
  const data = await request(
    `/api/backend/api/v1/scenarios/${encodeURIComponent(scenarioId)}/versions`,
    { signal },
    isScenarioVersionList,
  );
  return data.items;
}

/**
 * Issue #264: validate a UTC time-range filter before it's applied. Returns
 * a clear, actionable message for an end-before-start range rather than
 * silently swapping the bounds or returning no results.
 */
export interface TimeRangeFilter {
  startUtc?: string;
  endUtc?: string;
}

export function validateTimeRange(range: TimeRangeFilter): string | null {
  if (!range.startUtc || !range.endUtc) return null;
  const start = Date.parse(range.startUtc);
  const end = Date.parse(range.endUtc);
  if (Number.isNaN(start) || Number.isNaN(end)) return "Enter a valid date and time for both the start and end of the range.";
  if (end < start) return "The end of the range must not be before the start.";
  return null;
}

/**
 * Issue #264: filter a run history list to a UTC time window, keyed on
 * completedAt (falling back to createdAt for runs with no completion
 * time, e.g. still in progress). An invalid range (end before start) is
 * never silently applied -- callers must check validateTimeRange() first.
 */
export function filterRunsByTimeRange(runs: RunReport[], range: TimeRangeFilter): RunReport[] {
  if (validateTimeRange(range) !== null) return runs;
  const startMs = range.startUtc ? Date.parse(range.startUtc) : -Infinity;
  const endMs = range.endUtc ? Date.parse(range.endUtc) : Infinity;
  if (!range.startUtc && !range.endUtc) return runs;
  return runs.filter((run) => {
    const timestamp = Date.parse(run.completedAt ?? run.createdAt);
    if (Number.isNaN(timestamp)) return false;
    return timestamp >= startMs && timestamp <= endMs;
  });
}

/**
 * Issue #266: export run history as CSV via the backend's existing export
 * endpoint (format=csv). Distinguishes a genuinely empty export (valid
 * response, zero data rows) from a request failure -- callers must not
 * treat a thrown ApiError as if it were an empty-but-successful export.
 */
export interface CsvExportResult {
  filename: string;
  content: string;
  rowCount: number;
}

export async function exportRunHistoryCsv(signal?: AbortSignal): Promise<CsvExportResult> {
  const response = await fetch("/api/backend/api/v1/runs/export?format=csv", { signal, headers: { accept: "text/csv" } });
  if (!response.ok) {
    let message = "Failed to export run history.";
    try {
      const data = await response.json();
      if (isRecord(data) && isRecord(data.error) && typeof data.error.message === "string") message = data.error.message;
    } catch {
      // Non-JSON error body; keep the generic message.
    }
    throw new ApiError(message, "EXPORT_FAILED", response.status);
  }
  const content = await response.text();
  const dispositionFilename = response.headers.get("content-disposition")?.match(/filename="?([^"]+)"?/)?.[1];
  const rowCount = Math.max(0, content.split(/\r\n|\n/).filter((line) => line.length > 0).length - 1);
  return { filename: dispositionFilename ?? `sorolink-run-history-${new Date().toISOString().slice(0, 10)}.csv`, content, rowCount };
}

export function getRun(runId: string, signal?: AbortSignal): Promise<RunReport> {
  return request(`/api/backend/api/v1/runs/${encodeURIComponent(runId)}`, { signal }, isRunReport);
}

export type RunHistoryStatusFilter = "passed" | "failed" | "cancelled";

export interface RunHistoryQuery {
  limit?: number;
  cursor?: string | null;
  status?: RunHistoryStatusFilter | null;
  scenarioId?: string | null;
}

export interface RunHistoryPage {
  items: RunReport[];
  nextCursor: string | null;
  previousCursor: string | null;
  /** False when the backend has persistence disabled; absent means enabled. */
  persistenceEnabled?: boolean;
}

export const DEFAULT_RUN_HISTORY_LIMIT = 20;
export const MAX_RUN_HISTORY_LIMIT = 100;

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value);
}

function isRunHistoryPage(value: unknown): value is RunHistoryPage {
  return isRecord(value)
    && Array.isArray(value.items)
    && value.items.every(isRunReport)
    && isNullableString(value.nextCursor)
    && isNullableString(value.previousCursor)
    && (value.persistenceEnabled === undefined || typeof value.persistenceEnabled === "boolean");
}

export function buildRunHistoryUrl(query: RunHistoryQuery = {}): string {
  const params = new URLSearchParams();
  const rawLimit = query.limit ?? DEFAULT_RUN_HISTORY_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_RUN_HISTORY_LIMIT)
    : DEFAULT_RUN_HISTORY_LIMIT;
  params.set("limit", String(limit));
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.status) params.set("status", query.status);
  if (query.scenarioId) params.set("scenarioId", query.scenarioId);
  return `/api/backend/api/v1/runs?${params.toString()}`;
}

export function listRunHistory(query: RunHistoryQuery = {}, signal?: AbortSignal): Promise<RunHistoryPage> {
  return request(buildRunHistoryUrl(query), { signal }, isRunHistoryPage);
}

export function isRunHistoryPersistenceEnabled(page: RunHistoryPage): boolean {
  return page.persistenceEnabled !== false;
}

export function cancelRun(runId: string, signal?: AbortSignal): Promise<RunReport> {
  return request(`/api/backend/api/v1/runs/${encodeURIComponent(runId)}`, { method: "DELETE", signal }, isRunReport);
}

export function downloadReport(runId: string, signal?: AbortSignal): Promise<RunReport> {
  return request(`/api/backend/api/v1/runs/${encodeURIComponent(runId)}/report`, { signal }, isRunReport);
}

const invalidResponseMessage = "The server returned an invalid response. Please try again.";

async function request<T>(url: string, init: RequestInit | undefined, validate: (data: unknown) => data is T): Promise<T> {
  const response = await fetch(url, { ...init, headers: { accept: "application/json", ...init?.headers } });
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    if (response.ok) throw new ApiError(invalidResponseMessage, "INVALID_RESPONSE", response.status);
    data = null;
  }

  if (!response.ok) {
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));
      const error = isRecord(data) && isRecord(data.error) ? data.error : null;
      throw new RateLimitError(
        error && typeof error.message === "string" ? error.message : "Too many requests. Please wait before trying again.",
        response.status,
        retryAfterSeconds,
      );
    }
    const error = isRecord(data) && isRecord(data.error) ? data.error : null;
    throw new ApiError(
      error && typeof error.message === "string" ? error.message : "The request failed.",
      error && typeof error.code === "string" ? error.code : "UNKNOWN_ERROR",
      response.status,
      error && typeof error.requestId === "string" ? error.requestId : undefined,
    );
  }
  if (!validate(data)) throw new ApiError(invalidResponseMessage, "INVALID_RESPONSE", response.status);
  return data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Issue #42: scenario versions are semantic version strings (MAJOR.MINOR.PATCH). */
function isSemanticVersion(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/.test(value);
}

function isScenarioSummary(value: unknown): value is ScenarioSummary {
  return isRecord(value)
    && isString(value.id)
    && isSemanticVersion(value.version)
    && isString(value.name)
    && isString(value.description)
    && isString(value.contentHash);
}

function isScenarioList(value: unknown): value is { items: ScenarioSummary[] } {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(isScenarioSummary);
}

function isStepResult(value: unknown): value is StepResult {
  if (!isRecord(value)
    || !isString(value.id)
    || !isString(value.type)
    || (value.status !== "passed" && value.status !== "failed")
    || !isString(value.message)) return false;

  return (value.transactionHash === undefined || isString(value.transactionHash))
    && (value.ledger === undefined || isNonNegativeInteger(value.ledger))
    && (value.stellarTransactionCode === undefined || isString(value.stellarTransactionCode))
    && (value.stellarOperationCodes === undefined
      || (Array.isArray(value.stellarOperationCodes) && value.stellarOperationCodes.every(isString)))
    && (value.startedAt === undefined || isString(value.startedAt))
    && (value.completedAt === undefined || isString(value.completedAt))
    && (value.durationMs === undefined || isNonNegativeInteger(value.durationMs));
}

function isAssertionResult(value: unknown): value is AssertionResult {
  return isRecord(value)
    && isString(value.type)
    && (value.status === "passed" || value.status === "failed")
    && "expected" in value
    && "actual" in value
    && isString(value.message);
}

function isRunError(value: unknown): value is NonNullable<RunReport["error"]> {
  if (!isRecord(value)
    || !isString(value.code)
    || !isString(value.message)
    || !["stellar", "network", "timeout", "capacity", "validation", "internal"].includes(String(value.category))
    || typeof value.retryable !== "boolean") return false;

  return (value.failedStepId === undefined || isString(value.failedStepId))
    && (value.stellarTransactionCode === undefined || isString(value.stellarTransactionCode))
    && (value.stellarOperationCodes === undefined
      || (Array.isArray(value.stellarOperationCodes) && value.stellarOperationCodes.every(isString)));
}

export function isRunReport(value: unknown): value is RunReport {
  if (!isRecord(value)
    || !isString(value.id)
    || !isString(value.scenarioId)
    || !isSemanticVersion(value.scenarioVersion)
    || value.scenarioSchemaVersion !== 1
    || !isString(value.scenarioContentHash)
    || value.network !== "testnet"
    || !["requested", "validating", "running", "passed", "failed", "cancelled"].includes(String(value.status))
    || !isString(value.createdAt)
    || (value.completedAt !== undefined && !isString(value.completedAt))
    || !Array.isArray(value.steps)
    || !value.steps.every(isStepResult)
    || !Array.isArray(value.assertions)
    || !value.assertions.every(isAssertionResult)
    || !isRecord(value.summary)
    || !isNonNegativeInteger(value.summary.stepsPassed)
    || !isNonNegativeInteger(value.summary.stepsFailed)
    || !isNonNegativeInteger(value.summary.assertionsPassed)
    || !isNonNegativeInteger(value.summary.assertionsFailed)) return false;

  return value.error === undefined || isRunError(value.error);
}

export const MAX_REPORT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

export function parseReportJson(jsonText: string, maxBytes = MAX_REPORT_FILE_BYTES): RunReport {
  if (typeof jsonText !== "string") {
    throw new Error("Invalid report input: expected text content.");
  }
  const byteLength = new TextEncoder().encode(jsonText).length;
  if (byteLength > maxBytes) {
    throw new Error(`File is too large (${(byteLength / (1024 * 1024)).toFixed(1)}MB). Maximum allowed size is ${(maxBytes / (1024 * 1024)).toFixed(0)}MB.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Invalid file format: file must be a valid JSON document.");
  }
  if (!isRunReport(parsed)) {
    throw new Error("Invalid report schema: the file is missing required report fields or contains invalid values.");
  }
  return parsed;
}

/**
 * Issue #277: a safe, structured preview of an imported report file --
 * built only from primitive fields already validated by parseReportJson(),
 * never from raw/untrusted text, so it can be rendered directly without
 * risk of injecting markup from the file's contents. Either `report` (on
 * success) or `error` (on failure) is set, never both.
 */
export interface ReportImportPreview {
  filename: string;
  valid: boolean;
  error?: string;
  summary?: {
    status: RunStatus;
    scenarioId: string;
    scenarioVersion: string;
    stepCount: number;
    assertionCount: number;
  };
}

export function previewReportImport(filename: string, jsonText: string, maxBytes = MAX_REPORT_FILE_BYTES): ReportImportPreview {
  try {
    const report = parseReportJson(jsonText, maxBytes);
    return {
      filename,
      valid: true,
      summary: {
        status: report.status,
        scenarioId: report.scenarioId,
        scenarioVersion: report.scenarioVersion,
        stepCount: report.steps.length,
        assertionCount: report.assertions.length,
      },
    };
  } catch (err) {
    return { filename, valid: false, error: err instanceof Error ? err.message : "Failed to parse the report file." };
  }
}

/**
 * Issue #278: lifecycle-phase-aware history refresh state, modeled as a
 * pure reducer so it's independently testable from the component. A
 * failed refresh never clears the prior history or the user's selected
 * report -- only a successful refresh replaces the history list, and the
 * error is always dismissible independently of the next refresh attempt.
 */
export interface HistoryRefreshState {
  runs: RunReport[];
  selectedRunId: string | null;
  refreshError: string | null;
}

export type HistoryRefreshAction =
  | { type: "refresh-success"; runs: RunReport[] }
  | { type: "refresh-failure"; message: string }
  | { type: "dismiss-error" }
  | { type: "select"; runId: string | null };

export function reduceHistoryRefresh(state: HistoryRefreshState, action: HistoryRefreshAction): HistoryRefreshState {
  switch (action.type) {
    case "refresh-success":
      return { ...state, runs: action.runs, refreshError: null };
    case "refresh-failure":
      // Selected report and existing history are intentionally untouched.
      return { ...state, refreshError: action.message };
    case "dismiss-error":
      return { ...state, refreshError: null };
    case "select":
      return { ...state, selectedRunId: action.runId };
    default:
      return state;
  }
}

/**
 * Issue #276: group a report's steps and assertions by run lifecycle
 * phase, preserving each item's original relative order within its group
 * and never reordering across groups (so the grouping is purely a display
 * concern, not a reinterpretation of the data). Every phase is always
 * present (possibly empty) so a caller can render a stable set of
 * sections rather than conditionally omitting ones with no items yet.
 */
export type ReportLifecyclePhase = "setup" | "execution" | "verification";

export const REPORT_LIFECYCLE_PHASE_LABELS: Record<ReportLifecyclePhase, string> = {
  setup: "Setup",
  execution: "Execution",
  verification: "Verification",
};

const SETUP_STEP_TYPES = new Set(["changeTrust"]);

function phaseForStep(step: StepResult): ReportLifecyclePhase {
  return SETUP_STEP_TYPES.has(step.type) ? "setup" : "execution";
}

export interface GroupedReportSections {
  setup: StepResult[];
  execution: StepResult[];
  verification: AssertionResult[];
}

export function groupReportSections(report: Pick<RunReport, "steps" | "assertions">): GroupedReportSections {
  const setup: StepResult[] = [];
  const execution: StepResult[] = [];
  for (const step of report.steps) {
    (phaseForStep(step) === "setup" ? setup : execution).push(step);
  }
  return { setup, execution, verification: [...report.assertions] };
}

export const ERROR_CATEGORY_LABELS: Record<NonNullable<RunReport["error"]>["category"], string> = {
  stellar: "Stellar network failure",
  network: "Network connectivity issue",
  timeout: "Execution timed out",
  capacity: "Rate limit / capacity exceeded",
  validation: "Scenario validation error",
  internal: "Internal system error",
};

export function getRetryabilityLabel(retryable: boolean): string {
  return retryable ? "Retryable failure" : "Non-retryable failure";
}

export function sanitizeErrorMessage(message: string, category: string): string {
  if (category === "internal") {
    const stackIdx = message.search(/\r?\n\s+at\s/);
    if (stackIdx !== -1) {
      return message.substring(0, stackIdx).trim();
    }
    if (message.startsWith("{") && message.endsWith("}")) {
      return "An unexpected internal error occurred.";
    }
  }
  return message;
}

export interface StepComparison {
  id: string;
  type: string;
  statusA?: "passed" | "failed";
  statusB?: "passed" | "failed";
  statusChange: "unchanged" | "added" | "removed" | "changed";
}

export interface AssertionComparison {
  key: string;
  type: string;
  statusA?: "passed" | "failed";
  statusB?: "passed" | "failed";
  statusChange: "unchanged" | "added" | "removed" | "changed";
}

export interface ReportComparison {
  scenariosMatch: boolean;
  scenarioIdMatch: boolean;
  versionMatch: boolean;
  contentHashMatch: boolean;
  statusA: RunStatus;
  statusB: RunStatus;
  statusChanged: boolean;
  durationMsA: number | null;
  durationMsB: number | null;
  durationDiffMs: number | null;
  steps: StepComparison[];
  assertions: AssertionComparison[];
  summary: {
    stepsAdded: number;
    stepsRemoved: number;
    stepsChanged: number;
    stepsUnchanged: number;
    assertionsAdded: number;
    assertionsRemoved: number;
    assertionsChanged: number;
    assertionsUnchanged: number;
  };
}

function parseDurationMs(startIso?: string, endIso?: string): number | null {
  if (!startIso || !endIso) return null;
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

export function compareReports(a: RunReport, b: RunReport): ReportComparison {
  const scenarioIdMatch = a.scenarioId === b.scenarioId;
  const versionMatch = a.scenarioVersion === b.scenarioVersion;
  const contentHashMatch = a.scenarioContentHash === b.scenarioContentHash;
  const scenariosMatch = scenarioIdMatch && versionMatch && contentHashMatch;

  const statusA = a.status;
  const statusB = b.status;
  const statusChanged = statusA !== statusB;

  const durationMsA = parseDurationMs(a.createdAt, a.completedAt);
  const durationMsB = parseDurationMs(b.createdAt, b.completedAt);
  const durationDiffMs = (durationMsA !== null && durationMsB !== null)
    ? durationMsB - durationMsA
    : null;

  // Step comparison
  const mapA = new Map<string, StepResult>();
  for (const step of a.steps) {
    mapA.set(step.id, step);
  }
  const mapB = new Map<string, StepResult>();
  for (const step of b.steps) {
    mapB.set(step.id, step);
  }

  const allStepIds = new Set<string>([
    ...a.steps.map((s) => s.id),
    ...b.steps.map((s) => s.id),
  ]);

  const stepComparisons: StepComparison[] = [];
  let stepsAdded = 0;
  let stepsRemoved = 0;
  let stepsChanged = 0;
  let stepsUnchanged = 0;

  for (const id of allStepIds) {
    const stepA = mapA.get(id);
    const stepB = mapB.get(id);

    if (stepA && stepB) {
      const type = stepB.type || stepA.type;
      const change = stepA.status === stepB.status ? "unchanged" : "changed";
      if (change === "unchanged") stepsUnchanged++;
      else stepsChanged++;
      stepComparisons.push({
        id,
        type,
        statusA: stepA.status,
        statusB: stepB.status,
        statusChange: change,
      });
    } else if (stepA && !stepB) {
      stepsRemoved++;
      stepComparisons.push({
        id,
        type: stepA.type,
        statusA: stepA.status,
        statusChange: "removed",
      });
    } else if (!stepA && stepB) {
      stepsAdded++;
      stepComparisons.push({
        id,
        type: stepB.type,
        statusB: stepB.status,
        statusChange: "added",
      });
    }
  }

  // Assertion comparison using documented stable occurrence keys: `${type}#${index}`
  // index is occurrence count of this assertion type in the report
  function getAssertionKeyMap(assertions: AssertionResult[]) {
    const keyMap = new Map<string, AssertionResult>();
    const counts = new Map<string, number>();
    for (const assertion of assertions) {
      const count = counts.get(assertion.type) ?? 0;
      counts.set(assertion.type, count + 1);
      const key = `${assertion.type}#${count}`;
      keyMap.set(key, assertion);
    }
    return keyMap;
  }

  const assertMapA = getAssertionKeyMap(a.assertions);
  const assertMapB = getAssertionKeyMap(b.assertions);

  const allAssertKeys = new Set<string>([
    ...assertMapA.keys(),
    ...assertMapB.keys(),
  ]);

  const assertionComparisons: AssertionComparison[] = [];
  let assertionsAdded = 0;
  let assertionsRemoved = 0;
  let assertionsChanged = 0;
  let assertionsUnchanged = 0;

  for (const key of allAssertKeys) {
    const assertA = assertMapA.get(key);
    const assertB = assertMapB.get(key);
    const type = key.split("#")[0];

    if (assertA && assertB) {
      const change = assertA.status === assertB.status ? "unchanged" : "changed";
      if (change === "unchanged") assertionsUnchanged++;
      else assertionsChanged++;
      assertionComparisons.push({
        key,
        type,
        statusA: assertA.status,
        statusB: assertB.status,
        statusChange: change,
      });
    } else if (assertA && !assertB) {
      assertionsRemoved++;
      assertionComparisons.push({
        key,
        type,
        statusA: assertA.status,
        statusChange: "removed",
      });
    } else if (!assertA && assertB) {
      assertionsAdded++;
      assertionComparisons.push({
        key,
        type,
        statusB: assertB.status,
        statusChange: "added",
      });
    }
  }

  return {
    scenariosMatch,
    scenarioIdMatch,
    versionMatch,
    contentHashMatch,
    statusA,
    statusB,
    statusChanged,
    durationMsA,
    durationMsB,
    durationDiffMs,
    steps: stepComparisons,
    assertions: assertionComparisons,
    summary: {
      stepsAdded,
      stepsRemoved,
      stepsChanged,
      stepsUnchanged,
      assertionsAdded,
      assertionsRemoved,
      assertionsChanged,
      assertionsUnchanged,
    },
  };
}

export interface ScenarioDetail {
  id: string;
  version: string;
  name: string;
  description: string;
  contentHash: string;
  network: "testnet";
  schemaVersion: number;
  accounts: { id: string; label?: string }[];
  assets: { id: string; type: string; code?: string; issuer?: string }[];
  steps: { id: string; type: string; [key: string]: unknown }[];
  assertions: { type: string; [key: string]: unknown }[];
}

function isScenarioDetail(value: unknown): value is ScenarioDetail {
  return isRecord(value)
    && isString(value.id)
    && isSemanticVersion(value.version)
    && isString(value.name)
    && isString(value.description)
    && isString(value.contentHash)
    && value.network === "testnet"
    && Array.isArray(value.accounts)
    && Array.isArray(value.assets)
    && Array.isArray(value.steps)
    && Array.isArray(value.assertions);
}

export function getScenario(scenarioId: string, signal?: AbortSignal): Promise<ScenarioDetail> {
  return request(`/api/backend/api/v1/scenarios/${encodeURIComponent(scenarioId)}`, { signal }, isScenarioDetail);
}

export function parseRetryAfter(value: string | null, maxSeconds = 60): number | null {
  if (!value) return null;
  const numeric = Number(value.trim());
  if (!Number.isNaN(numeric) && numeric >= 0) return Math.min(numeric, maxSeconds);
  const httpDate = Date.parse(value);
  if (!Number.isNaN(httpDate)) {
    const seconds = Math.ceil((httpDate - Date.now()) / 1000);
    return Math.min(Math.max(seconds, 0), maxSeconds);
  }
  return null;
}

export class RateLimitError extends ApiError {
  readonly retryAfterSeconds: number | null;
  constructor(message: string, status: number, retryAfterSeconds: number | null) {
    super(message, "RATE_LIMITED", status);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
