#!/usr/bin/env node
import { win32, posix } from "node:path";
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
