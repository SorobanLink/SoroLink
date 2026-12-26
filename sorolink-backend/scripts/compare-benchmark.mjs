#!/usr/bin/env node
/**
 * Issue #133: compare a benchmark-stores result with the stored baseline.
 *
 * Usage: node scripts/compare-benchmark.mjs <baseline.json> <current.json>
 *
 * Prints a Markdown report. Exits 0 when every operation is within the limit,
 * 1 when a median regressed beyond it, and 2 when either input is unusable.
 * Dependency-free, and every printed value is validated, because the PR comment
 * workflow runs it on results produced by untrusted pull request code.
 */
import { readFileSync } from "node:fs";

const MAX_REGRESSION = 0.2;
const OPERATIONS = ["get", "create", "update", "consume"];
const WORKLOADS = ["mostly-active", "mostly-expired", "eviction-heavy"];

function load(path) {
  const { metadata, rows } = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 100) throw new Error(`${path}: expected 1 to 100 benchmark rows`);
  const medians = new Map();
  for (const row of rows) {
    if (!OPERATIONS.includes(row.operation) || !WORKLOADS.includes(row.workload)) throw new Error(`${path}: unknown operation or workload`);
    if (!Number.isSafeInteger(row.initialSize) || row.initialSize < 1) throw new Error(`${path}: invalid initialSize`);
    if (!Number.isFinite(row.medianUs) || row.medianUs <= 0) throw new Error(`${path}: invalid medianUs`);
    const key = `${row.operation} | ${row.workload} | ${row.initialSize}`;
    if (medians.has(key)) throw new Error(`${path}: duplicate row ${key}`);
    medians.set(key, row.medianUs);
  }
  return { environment: describeEnvironment(metadata), medians };
}

function describeEnvironment(metadata) {
  return ["node", "os", "arch", "cpu"]
    .map((field) => String(metadata?.[field] ?? "unknown").replace(/[^A-Za-z0-9 .()-]/g, "").slice(0, 80))
    .join(", ");
}

/** Sum of an operation's row medians: the typical time to run its workload matrix once. */
function operationMedian(medians, operation) {
  let total = 0;
  for (const [key, median] of medians) if (key.startsWith(`${operation} | `)) total += median;
  return total;
}

const microseconds = (value) => value.toFixed(1);
const change = (baseline, current) => `${current >= baseline ? "+" : ""}${((current / baseline - 1) * 100).toFixed(1)}%`;

function main() {
  const [baselinePath, currentPath, ...extra] = process.argv.slice(2);
  if (!baselinePath || !currentPath || extra.length) throw new Error("Usage: node scripts/compare-benchmark.mjs <baseline.json> <current.json>");
  const baseline = load(baselinePath);
  const current = load(currentPath);
  if (baseline.medians.size !== current.medians.size || [...baseline.medians.keys()].some((key) => !current.medians.has(key))) {
    throw new Error("Baseline and current results cover different benchmark rows; update the baseline.");
  }

  let regressed = false;
  const summary = [];
  for (const operation of OPERATIONS) {
    const before = operationMedian(baseline.medians, operation);
    const after = operationMedian(current.medians, operation);
    if (before === 0) throw new Error(`No benchmark rows for ${operation}`);
    const failed = after > before * (1 + MAX_REGRESSION);
    regressed ||= failed;
    summary.push(`| ${operation} | ${microseconds(before)} | ${microseconds(after)} | ${change(before, after)} | ${failed ? "❌ regressed" : "✅ ok"} |`);
  }
  const details = [...baseline.medians].map(([key, before]) => {
    const after = current.medians.get(key);
    return `| ${key} | ${microseconds(before)} | ${microseconds(after)} | ${change(before, after)} |`;
  });

  console.log([
    "## Backend benchmark",
    "",
    regressed
      ? `❌ At least one median exceeds the baseline by more than ${MAX_REGRESSION * 100}%.`
      : `✅ Every median is within ${MAX_REGRESSION * 100}% of the baseline.`,
    "",
    "| Operation | Baseline median (µs) | Current median (µs) | Change | Result |",
    "| --- | ---: | ---: | ---: | --- |",
    ...summary,
    "",
    "<details><summary>All workloads (informational)</summary>",
    "",
    "| Operation | Workload | Entries | Baseline median (µs) | Current median (µs) | Change |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...details,
    "",
    "</details>",
    "",
    `Baseline: ${baseline.environment}`,
    `Current: ${current.environment}`,
    ...(baseline.environment === current.environment ? [] : [
      "",
      "⚠️ The baseline was recorded in a different environment, so part of the change may come from hardware or runtime differences.",
    ]),
  ].join("\n"));
  if (regressed) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
}
