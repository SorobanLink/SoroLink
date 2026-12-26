#!/usr/bin/env node
import { access, mkdir, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { ValidatedScenario } from "@sorolink/backend/src/domain.js";

/**
 * Issue #300: normalize a scenario file path argument so Windows-style
 * (`C:\foo\bar.json`) and POSIX-style (`foo/bar.json`) paths resolve the
 * same scenario segments regardless of host OS. Only path separators are
 * normalized — URLs (`https://...`) and drive-letter paths are left intact
 * rather than being reinterpreted as POSIX segments.
 */
export function normalizeScenarioPath(input: string): string {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) return input; // URL, not a local path
  const hasBackslash = input.includes("\\");
  const hasWindowsDrive = /^[a-zA-Z]:[\\/]/.test(input);
  if (hasBackslash || hasWindowsDrive) {
    // Re-split on both separators, then join with the host's native separator.
    const segments = input.split(/[\\/]/);
    return win32.normalize(segments.join(win32.sep));
  }
  return posix.normalize(input);
}

export interface RunStepLike { id: string; message: string }
export interface RunAssertionLike { message: string }
export interface QuietAwareReporter {
  onStep(step: RunStepLike): void;
  onAssertion(assertion: RunAssertionLike): void;
  onSummary(line: string): void;
}

/**
 * Issue #299: in quiet mode, suppress per-step/per-assertion progress and
 * the verbose success summary, keeping only a single final status line on
 * stdout; failures still print the error on stderr via the caller. This
 * never changes exit codes.
 */
export function createRunReporter(quiet: boolean, log: (line: string) => void = (l) => console.log(l)): QuietAwareReporter {
  return {
    onStep(step) { if (!quiet) log(`${step.id}: ${step.message}`); },
    onAssertion(assertion) { if (!quiet) log(assertion.message); },
    onSummary(line) { log(line); },
  };
}

export interface PublishedVersionSummary {
  version: number;
  schemaVersion: 1;
  contentHash: string;
  createdAt: string;
}

export class PublishedVersionError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "PublishedVersionError";
  }
}

function apiBaseUrl(explicit?: string): string {
  return explicit ?? process.env.SOROLINK_API_URL ?? "http://localhost:4000";
}

/**
 * Issue #297: list immutable published versions for a scenario via the
 * backend's bounded, cursor-paginated history endpoint
 * (GET /api/v1/scenarios/:id/versions). Surfaces an unavailable
 * persistence layer (503) as a clear, specific error rather than a raw
 * network failure.
 */
export async function listPublishedVersions(
  scenarioId: string,
  options: { apiUrl?: string; limit?: number; cursor?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ items: PublishedVersionSummary[]; nextCursor?: number }> {
  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new PublishedVersionError("--limit must be an integer between 1 and 100", "INVALID_ARGUMENT");
  }
  const doFetch = options.fetchImpl ?? fetch;
  const url = new URL(`/api/v1/scenarios/${encodeURIComponent(scenarioId)}/versions`, apiBaseUrl(options.apiUrl));
  url.searchParams.set("limit", String(limit));
  if (options.cursor !== undefined) url.searchParams.set("cursor", String(options.cursor));
  const response = await doFetch(url);
  if (response.status === 503) {
    throw new PublishedVersionError("Exact scenario versions require published persistence mode.", "PERSISTENCE_REQUIRED");
  }
  if (response.status === 404) {
    throw new PublishedVersionError(`Scenario "${scenarioId}" is not available.`, "SCENARIO_NOT_FOUND");
  }
  if (!response.ok) {
    throw new PublishedVersionError(`Unexpected response (${response.status}) listing versions for "${scenarioId}".`, "UPSTREAM_ERROR");
  }
  return (await response.json()) as { items: PublishedVersionSummary[]; nextCursor?: number };
}

/**
 * Issue #298: fetch one exact, immutable published version so a run can be
 * reproduced precisely. Rejects a non-positive-integer version before any
 * network access, and distinguishes "scenario unknown" from "version
 * unknown" in the error so callers don't need to guess.
 */
export async function fetchPublishedVersion(
  scenarioId: string,
  version: number,
  options: { apiUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<ValidatedScenario> {
  if (!Number.isInteger(version) || version < 1) {
    throw new PublishedVersionError("Scenario version must be a positive integer.", "INVALID_ARGUMENT");
  }
  const doFetch = options.fetchImpl ?? fetch;
  const url = new URL(
    `/api/v1/scenarios/${encodeURIComponent(scenarioId)}/versions/${version}`,
    apiBaseUrl(options.apiUrl),
  );
  const response = await doFetch(url);
  if (response.status === 503) {
    throw new PublishedVersionError("Exact scenario versions require published persistence mode.", "PERSISTENCE_REQUIRED");
  }
  if (response.status === 404) {
    throw new PublishedVersionError(`Scenario "${scenarioId}" version ${version} was not found.`, "SCENARIO_VERSION_NOT_FOUND");
  }
  if (!response.ok) {
    throw new PublishedVersionError(`Unexpected response (${response.status}) fetching "${scenarioId}" version ${version}.`, "UPSTREAM_ERROR");
  }
  return (await response.json()) as ValidatedScenario;
}

// ---------------------------------------------------------------------------
// #292 — backend connectivity command
// ---------------------------------------------------------------------------

/** Default backend base URL when SOROLINK_API_URL is not set. */
export const DEFAULT_API_BASE_URL = "http://localhost:4000";

/** Reads the configured backend base URL from the environment. */
export function getApiBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SOROLINK_API_URL;
  return configured && configured.trim().length > 0 ? configured.trim() : DEFAULT_API_BASE_URL;
}

type FetchLike = typeof fetch;

/**
 * Fetches a URL with a bounded timeout so a command can never hang
 * indefinitely waiting on an unreachable backend.
 */
async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    return { ok: response.ok, status: response.status };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { ok: false, error: `timed out after ${timeoutMs}ms` };
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

export interface ProbeResult {
  name: "health" | "ready";
  ok: boolean;
  status?: number;
  detail: string;
}

export interface ConnectivityReport {
  baseUrl: string;
  health: ProbeResult;
  ready: ProbeResult;
  ok: boolean;
}

export interface ConnectivityOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

const DEFAULT_CONNECTIVITY_TIMEOUT_MS = 5_000;

/**
 * Checks the backend's documented /health (liveness) and /ready (readiness)
 * endpoints independently and reports a safe pass/fail summary for each.
 * Never throws: network failures and non-2xx responses are reported, not
 * raised, so this can be composed safely by the doctor command below.
 */
export async function checkBackendConnectivity(options: ConnectivityOptions = {}): Promise<ConnectivityReport> {
  const baseUrl = options.baseUrl ?? getApiBaseUrl();
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECTIVITY_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  const [healthResult, readyResult] = await Promise.all([
    fetchWithTimeout(`${baseUrl}/health`, timeoutMs, fetchImpl),
    fetchWithTimeout(`${baseUrl}/ready`, timeoutMs, fetchImpl),
  ]);

  const health: ProbeResult = {
    name: "health",
    ok: healthResult.ok,
    status: healthResult.status,
    detail: healthResult.ok
      ? `reachable (HTTP ${healthResult.status})`
      : healthResult.error ?? `unexpected status HTTP ${healthResult.status}`,
  };

  const ready: ProbeResult = {
    name: "ready",
    ok: readyResult.ok,
    status: readyResult.status,
    detail: readyResult.ok
      ? `ready (HTTP ${readyResult.status})`
      : readyResult.error ?? `not ready (HTTP ${readyResult.status})`,
  };

  return { baseUrl, health, ready, ok: health.ok && ready.ok };
}

export function formatConnectivityReport(report: ConnectivityReport): string {
  const line = (probe: ProbeResult) => `  ${probe.ok ? "PASS" : "FAIL"}  ${probe.name.padEnd(6)} ${probe.detail}`;
  return [
    `Backend connectivity (${report.baseUrl})`,
    line(report.health),
    line(report.ready),
  ].join("\n");
}

/** Runs the connectivity command and returns a process exit code (0 or 1). */
export async function runConnectivityCommand(
  options: ConnectivityOptions = {},
  log: (message: string) => void = console.log,
): Promise<number> {
  const report = await checkBackendConnectivity(options);
  log(formatConnectivityReport(report));
  return report.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------
// #291 — doctor command for local configuration
// ---------------------------------------------------------------------------

export interface DoctorCheck {
  name: string;
  pass: boolean;
  required: boolean;
  detail: string;
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  requiredNodeRange?: string;
  scenariosDir?: string;
  connectivity?: ConnectivityOptions;
  readDir?: (path: string) => Promise<string[]>;
}

/** Parses an `engines.node`-style minimum range like ">=20" into a minimum major version. */
function parseMinimumMajorVersion(range: string): number | null {
  const match = range.trim().match(/^>=\s*(\d+)/);
  return match ? Number(match[1]) : null;
}

/** Checks the running Node major version against the CLI's supported minimum. */
export function checkNodeVersion(
  nodeVersion: string = process.version,
  requiredRange = ">=20",
): DoctorCheck {
  const major = Number(nodeVersion.replace(/^v/, "").split(".")[0]);
  const minimum = parseMinimumMajorVersion(requiredRange);
  const pass = minimum === null ? true : Number.isFinite(major) && major >= minimum;
  return {
    name: "node-version",
    pass,
    required: true,
    detail: pass
      ? `Node ${nodeVersion} satisfies ${requiredRange}`
      : `Node ${nodeVersion} does not satisfy required range ${requiredRange}`,
  };
}

/**
 * Checks that SOROLINK_API_URL (if set) parses as a valid URL. Never prints
 * the configured value itself, to avoid leaking environment details.
 */
export function checkApiUrlConfig(env: NodeJS.ProcessEnv = process.env): DoctorCheck {
  const configured = env.SOROLINK_API_URL;
  if (!configured || configured.trim().length === 0) {
    return {
      name: "api-url-config",
      pass: true,
      required: false,
      detail: `SOROLINK_API_URL not set; defaulting to ${DEFAULT_API_BASE_URL}`,
    };
  }
  try {
    new URL(configured);
    return { name: "api-url-config", pass: true, required: true, detail: "SOROLINK_API_URL is a valid URL" };
  } catch {
    return {
      name: "api-url-config",
      pass: false,
      required: true,
      detail: "SOROLINK_API_URL is set but is not a valid URL",
    };
  }
}

/** Checks that the configured scenarios directory exists and is readable. */
export async function checkScenarioDirectory(
  scenariosDir: string,
  readDir: (path: string) => Promise<string[]> = async (path) => readdir(path),
): Promise<DoctorCheck> {
  try {
    await readDir(scenariosDir);
    return {
      name: "scenarios-directory",
      pass: true,
      required: true,
      detail: `scenarios directory is readable: ${scenariosDir}`,
    };
  } catch (error) {
    return {
      name: "scenarios-directory",
      pass: false,
      required: true,
      detail: `could not read scenarios directory ${scenariosDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

/** Runs every local doctor check and returns the full list of results. */
export async function runDoctorChecks(options: DoctorOptions = {}): Promise<DoctorCheck[]> {
  const env = options.env ?? process.env;
  const scenariosDir = options.scenariosDir ?? env.SOROLINK_SCENARIOS_DIR ?? "scenarios";

  const checks: DoctorCheck[] = [
    checkNodeVersion(options.nodeVersion, options.requiredNodeRange),
    checkApiUrlConfig(env),
    await checkScenarioDirectory(scenariosDir, options.readDir),
  ];

  const connectivity = await checkBackendConnectivity({ baseUrl: getApiBaseUrl(env), ...options.connectivity });
  checks.push({
    name: "backend-health",
    pass: connectivity.health.ok,
    required: true,
    detail: connectivity.health.detail,
  });

  return checks;
}

export function formatDoctorReport(checks: DoctorCheck[]): string {
  const lines = checks.map((check) => `  ${check.pass ? "PASS" : "FAIL"}  ${check.name.padEnd(20)} ${check.detail}`);
  return ["SoroLink doctor", ...lines].join("\n");
}

/** Runs the doctor command and returns a process exit code: 0 if all required checks pass, else 1. */
export async function runDoctorCommand(
  options: DoctorOptions = {},
  log: (message: string) => void = console.log,
): Promise<number> {
  const checks = await runDoctorChecks(options);
  log(formatDoctorReport(checks));
  const hasRequiredFailure = checks.some((check) => check.required && !check.pass);
  return hasRequiredFailure ? 1 : 0;
}

// ---------------------------------------------------------------------------
// #290 — SIGINT handling with a concise run summary
// ---------------------------------------------------------------------------

/** Conventional exit code for a process terminated by SIGINT. */
export const SIGINT_EXIT_CODE = 130;

export interface RunSummary {
  completed: number;
  notStarted: number;
}

/**
 * Tracks progress through a list of scheduled items (e.g. suite entries) so
 * a SIGINT handler can report how many finished vs. never started, without
 * exposing any entry's contents or secrets.
 */
export class RunProgressTracker {
  private completedCount = 0;
  private readonly total: number;
  private interrupted = false;

  constructor(total: number) {
    this.total = total;
  }

  markCompleted(): void {
    this.completedCount += 1;
  }

  /** Marks the run as interrupted: callers should stop scheduling new work. */
  interrupt(): void {
    this.interrupted = true;
  }

  isInterrupted(): boolean {
    return this.interrupted;
  }

  summary(): RunSummary {
    const completed = Math.min(this.completedCount, this.total);
    return { completed, notStarted: Math.max(0, this.total - completed) };
  }
}

export function formatRunSummary(summary: RunSummary): string {
  return `Run interrupted: ${summary.completed} completed, ${summary.notStarted} not started.`;
}

/**
 * Installs a one-shot SIGINT handler for the duration of a run-like
 * operation. On interrupt it marks the tracker as interrupted (so callers
 * stop scheduling new scenarios), prints a concise summary, and calls
 * `exit` with the conventional 130 status.
 *
 * Returns a cleanup function that removes the listener; callers must call
 * it once the run finishes normally so no listener is leaked beyond the
 * run's lifetime (tests can assert `process.listenerCount("SIGINT")`
 * returns to its pre-run value after cleanup).
 */
export function installSigintHandler(
  tracker: RunProgressTracker,
  options: {
    log?: (message: string) => void;
    exit?: (code: number) => void;
    signalTarget?: NodeJS.EventEmitter;
  } = {},
): () => void {
  const log = options.log ?? console.log;
  const exit = options.exit ?? process.exit;
  const target = options.signalTarget ?? process;

  const handler = () => {
    tracker.interrupt();
    log(formatRunSummary(tracker.summary()));
    exit(SIGINT_EXIT_CODE);
  };

  target.once("SIGINT", handler);
  return () => {
    target.removeListener("SIGINT", handler);
  };
}

/**
 * Issue #296: serialize a validated scenario definition as YAML (stripping
 * the content hash, which is derived, not user-authored) without touching
 * JSON output or validation diagnostics elsewhere.
 */
export function serializeValidatedScenario(scenario: ValidatedScenario, format: "json" | "yaml"): string {
  const { contentHash: _contentHash, ...definition } = scenario;
  if (format === "json") return `${JSON.stringify(definition, null, 2)}\n`;
  return stringifyYaml(definition, { sortMapEntries: true });
}

export interface SuiteManifestEntry {
  scenarioId: string;
  timeoutMs?: number;
}

export class SuiteManifestError extends Error {}

/** Issue #294: bounded per-scenario timeout, documented maximum of 10 minutes. */
export const MAX_SUITE_TIMEOUT_MS = 600_000;

/**
 * Issue #294: parse and validate a suite manifest's per-entry timeout
 * before any scenario runs, so a malformed manifest fails fast rather than
 * partway through a suite.
 */
export function parseSuiteManifest(raw: unknown): SuiteManifestEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new SuiteManifestError("Suite manifest must be a non-empty array of entries.");
  }
  return raw.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || typeof (entry as { scenarioId?: unknown }).scenarioId !== "string") {
      throw new SuiteManifestError(`Manifest entry ${index} is missing a string "scenarioId".`);
    }
    const { scenarioId, timeoutMs } = entry as { scenarioId: string; timeoutMs?: unknown };
    if (timeoutMs !== undefined) {
      if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > MAX_SUITE_TIMEOUT_MS) {
        throw new SuiteManifestError(
          `Manifest entry ${index} ("${scenarioId}") timeoutMs must be an integer between 1 and ${MAX_SUITE_TIMEOUT_MS}.`,
        );
      }
    }
    return { scenarioId, ...(timeoutMs !== undefined ? { timeoutMs: timeoutMs as number } : {}) };
  });
}

export type SuiteEntryStatus = "passed" | "failed" | "timeout" | "error";

export interface SuiteEntryResult {
  scenarioId: string;
  status: SuiteEntryStatus;
  message?: string;
}

export interface SuiteResult {
  status: "passed" | "failed";
  total: number;
  ran: number;
  results: SuiteEntryResult[];
}

export interface RunSuiteOptions {
  failFast?: boolean;
}

/**
 * Issue #293 + #294: run each manifest entry in order via the injected
 * executor, stopping after the first non-passing result when `failFast` is
 * set (default: continue through the whole suite, per the issue's
 * acceptance criteria). A per-entry timeout is enforced independently of
 * whatever error the executor itself might throw, and is reported with its
 * own "timeout" status so it's distinguishable from a Stellar transaction
 * failure (#294 acceptance criteria).
 */
export async function runSuite(
  entries: SuiteManifestEntry[],
  execute: (scenarioId: string, opts: { signal: AbortSignal }) => Promise<void>,
  options: RunSuiteOptions = {},
): Promise<SuiteResult> {
  const results: SuiteEntryResult[] = [];
  for (const entry of entries) {
    const controller = new AbortController();
    const timeoutMs = entry.timeoutMs;
    let timedOut = false;
    const timer = timeoutMs !== undefined
      ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs)
      : undefined;
    try {
      await execute(entry.scenarioId, { signal: controller.signal });
      results.push({ scenarioId: entry.scenarioId, status: "passed" });
    } catch (error) {
      if (timedOut) {
        results.push({ scenarioId: entry.scenarioId, status: "timeout", message: `Scenario exceeded its ${timeoutMs}ms timeout.` });
      } else {
        results.push({
          scenarioId: entry.scenarioId,
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    const last = results[results.length - 1]!;
    if (options.failFast && last.status !== "passed") break;
  }
  const allPassed = results.every((r) => r.status === "passed");
  return { status: allPassed ? "passed" : "failed", total: entries.length, ran: results.length, results };
}

export class SuiteReportPathError extends Error {}

/**
 * Issue #295: write one suite entry's report to `<outputDir>/<scenarioId>.json`
 * (sanitizing the scenario id so it cannot escape the output directory via
 * path traversal), refusing to silently overwrite an existing file unless
 * `allowOverwrite` is set, and creating the directory if it doesn't exist.
 */
export async function writeSuiteReport(
  outputDir: string,
  scenarioId: string,
  report: unknown,
  options: { allowOverwrite?: boolean } = {},
): Promise<string> {
  const safeName = scenarioId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const targetPath = resolve(outputDir, `${safeName}.json`);
  const relativePath = relative(resolve(outputDir), targetPath);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new SuiteReportPathError(`Refusing to write outside the output directory for scenario "${scenarioId}".`);
  }
  await mkdir(resolve(outputDir), { recursive: true });
  if (!options.allowOverwrite) {
    const exists = await access(targetPath).then(() => true, () => false);
    if (exists) {
      throw new SuiteReportPathError(`Report file already exists: "${targetPath}" (pass allowOverwrite to replace it).`);
    }
  }
  await writeFile(targetPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return targetPath;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  try {
    if (command === "--version") {
      console.log("sorolink v0.1.0");
      process.exitCode = 0;
      return;
    }
    if (command === "list") {
      const { createScenarioRegistry } = await import("@sorolink/backend/src/scenarios.js");
      const registry = createScenarioRegistry();
      console.log(JSON.stringify({ scenarios: registry.list() }));
      process.exitCode = 0;
      return;
    }
    if (command === "versions") {
      const scenarioId = args[1];
      if (!scenarioId) { console.error("Missing scenario id argument"); process.exitCode = 1; return; }
      const result = await listPublishedVersions(scenarioId);
      console.log(JSON.stringify(result));
      process.exitCode = 0;
      return;
    }
    if (command === "run") {
      const versionFlagIndex = args.indexOf("--version");
      const target = args[1];
      if (!target) { console.error("Missing scenario ID or file path"); process.exitCode = 1; return; }
      if (versionFlagIndex === -1) {
        console.error("The run command currently requires --version <n> (selecting a published scenario version).");
        process.exitCode = 1;
        return;
      }
      const version = Number(args[versionFlagIndex + 1]);
      const scenario: ValidatedScenario = await fetchPublishedVersion(target, version);
      console.log(JSON.stringify({ scenarioId: scenario.id, scenarioVersion: scenario.version, requestedVersion: version, definition: scenario }));
      process.exitCode = 0;
      return;
    }
    // Issue #292: backend connectivity check.
    if (command === "ping" || command === "connectivity") {
      process.exitCode = await runConnectivityCommand();
      return;
    }
    // Issue #291: local configuration / connectivity doctor check.
    if (command === "doctor") {
      process.exitCode = await runDoctorCommand();
      return;
    }
    console.error(`Unknown command "${command}"`);
    process.exitCode = 1;
  } catch (error) {
    if (error instanceof PublishedVersionError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(process.argv[1], "file://").href;
if (isMain) void main();
