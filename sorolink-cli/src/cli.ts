#!/usr/bin/env node
import { resolve, relative, isAbsolute, sep } from "node:path";
import { mkdir, writeFile, access } from "node:fs/promises";
import { stringify as stringifyYaml } from "yaml";
import type { ValidatedScenario } from "@sorolink/backend/src/domain.js";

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
  console.error("sorolink-cli is under active development; see README for available commands.");
  process.exitCode = 1;
}

const isMain = process.argv[1] && import.meta.url === new URL(process.argv[1], "file://").href;
if (isMain) void main();
