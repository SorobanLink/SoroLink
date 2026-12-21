#!/usr/bin/env node
/**
 * Offline scenario catalogue validator.
 *
 * Verifies that sorolink-docs/SCENARIOS.md documents every bundled fixture in
 * sorolink-backend/scenarios/ with its current id and version, and that the
 * catalogue contains no stale (undocumented/removed) entries.
 *
 * Usage:
 *   node scripts/check-scenario-catalogue.mjs
 *   node scripts/check-scenario-catalogue.mjs --write   # regenerate the table
 */
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const backendRoot = resolve(__dirname, "..");
const scenariosDir = resolve(backendRoot, "scenarios");
const cataloguePath = resolve(backendRoot, "..", "sorolink-docs", "SCENARIOS.md");

const TABLE_START = "<!-- scenario-catalogue:start -->";
const TABLE_END = "<!-- scenario-catalogue:end -->";

function readFixtureMeta(file) {
  const content = readFileSync(resolve(scenariosDir, file), "utf8");
  let id;
  let version;
  if (file.endsWith(".json")) {
    const fixture = JSON.parse(content);
    id = fixture.id;
    version = fixture.version;
  } else {
    const idMatch = content.match(/^id:\s*(.+)$/m);
    const versionMatch = content.match(/^version:\s*(.+)$/m);
    id = idMatch?.[1]?.trim().replace(/^["']|["']$/g, "");
    version = versionMatch?.[1]?.trim().replace(/^["']|["']$/g, "");
  }
  if (typeof id !== "string" || !id || typeof version !== "string" || !version) {
    throw new Error(`Fixture ${file} is missing an id or version field`);
  }
  return { id, version, file };
}

function loadFixtures() {
  const files = readdirSync(scenariosDir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".json"))
    .sort();
  const byId = new Map();
  for (const file of files) {
    const meta = readFixtureMeta(file);
    if (byId.has(meta.id)) {
      throw new Error(`Duplicate scenario id "${meta.id}" in ${file}`);
    }
    byId.set(meta.id, meta);
  }
  return byId;
}

function parseCatalogue(content) {
  const start = content.indexOf(TABLE_START);
  const end = content.indexOf(TABLE_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(
      `Catalogue markers ${TABLE_START} / ${TABLE_END} not found in SCENARIOS.md`,
    );
  }
  const block = content.slice(start + TABLE_START.length, end);
  const rows = new Map();
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 4) continue;
    if (cells[0] === "Scenario ID" || /^-+$/.test(cells[0])) continue;
    const id = cells[0].replace(/^`|`$/g, "");
    const version = cells[1].replace(/^`|`$/g, "");
    rows.set(id, { version, cells });
  }
  return { start, end, rows };
}

function main() {
  const write = process.argv.includes("--write");
  const fixtures = loadFixtures();
  const content = readFileSync(cataloguePath, "utf8");
  const { start, end, rows } = parseCatalogue(content);

  const errors = [];

  for (const [id, meta] of fixtures) {
    const row = rows.get(id);
    if (!row) {
      errors.push(`Undocumented scenario: "${id}" (${meta.file})`);
      continue;
    }
    if (row.version !== meta.version) {
      errors.push(
        `Stale version for "${id}": catalogue has "${row.version}", fixture has "${meta.version}"`,
      );
    }
  }

  for (const id of rows.keys()) {
    if (!fixtures.has(id)) {
      errors.push(`Stale catalogue entry: "${id}" has no bundled fixture`);
    }
  }

  if (write) {
    const lines = [
      "",
      "| Scenario ID | Version | Purpose | Expected Result |",
      "| --- | --- | --- | --- |",
    ];
    for (const [id, meta] of [...fixtures].sort((a, b) => a[0].localeCompare(b[0]))) {
      const existing = rows.get(id);
      const purpose = existing ? existing.cells[2] : "TODO: describe scenario";
      const expected = existing ? existing.cells[3] : "TODO: describe expected result";
      lines.push(`| \`${id}\` | \`${meta.version}\` | ${purpose} | ${expected} |`);
    }
    lines.push("");
    const updated =
      content.slice(0, start + TABLE_START.length) +
      "\n" +
      lines.join("\n") +
      content.slice(end);
    writeFileSync(cataloguePath, updated, "utf8");
    console.log(`Wrote ${fixtures.size} scenario rows to SCENARIOS.md`);
    return;
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(`- ${err}`);
    console.error(
      `\nScenario catalogue check failed with ${errors.length} problem(s). Run "node scripts/check-scenario-catalogue.mjs --write" to regenerate.`,
    );
    process.exit(1);
  }

  console.log(`Scenario catalogue OK: ${fixtures.size} fixtures documented.`);
}

main();
