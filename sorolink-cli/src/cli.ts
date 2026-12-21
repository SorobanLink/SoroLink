// SoroLink CLI
//
// NOTE: This file intentionally implements only a small, focused set of
// commands (backend connectivity check, local doctor/config check, and a
// SIGINT-safe run summary helper). The pre-existing test suite in
// sorolink-cli/test/ (cli.test.ts, init.test.ts, junit.test.ts,
// packaging.test.ts, report-file.test.ts, report-validation.test.ts)
// describes a much larger CLI (list/validate/run/run-suite/completions/etc)
// that does not exist yet on `main` and is out of scope here. Those files
// are left untouched.

import { readdir } from "node:fs/promises";

// ---------------------------------------------------------------------------
// Shared helpers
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

// ---------------------------------------------------------------------------
// #292 — backend connectivity command
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Minimal argv dispatcher (wired only for the commands implemented above)
// ---------------------------------------------------------------------------

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [command] = argv;
  switch (command) {
    case "ping":
    case "connectivity":
      return runConnectivityCommand();
    case "doctor":
      return runDoctorCommand();
    default:
      console.error(`Unknown or unimplemented command: ${command ?? "<none>"}`);
      console.error("Available commands: ping, doctor");
      return 1;
  }
}

/* c8 ignore start */
if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => {
    process.exitCode = code;
  });
}
/* c8 ignore stop */
