#!/usr/bin/env node
/**
 * Consistency check: every environment variable parsed by src/config.ts must be
 * documented in sorolink-docs/ENVIRONMENT.md, and documented defaults must match.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const backendDir = resolve(__dirname, "..");
const configPath = resolve(backendDir, "src/config.ts");
const docsPath = resolve(backendDir, "..", "sorolink-docs", "ENVIRONMENT.md");

const configSource = readFileSync(configPath, "utf8");
const docsSource = readFileSync(docsPath, "utf8");

// Variables read outside loadConfig (scripts and tests) that are documented too.
const EXTRA_DOCUMENTED = ["DATABASE_MIGRATION_URL", "RUN_STELLAR_SMOKE"];

const parsed = new Map();

// integerEnv(env, "NAME", fallback, min, max)
for (const m of configSource.matchAll(
  /integerEnv\(\s*env,\s*"([A-Z0-9_]+)",\s*([0-9_]+)/g,
)) {
  parsed.set(m[1], String(Number(m[2].replace(/_/g, ""))));
}
// booleanEnv(env, "NAME", fallback)
for (const m of configSource.matchAll(
  /booleanEnv\(\s*env,\s*"([A-Z0-9_]+)",\s*(true|false)/g,
)) {
  parsed.set(m[1], m[2]);
}
// env.NAME ?? "default"
for (const m of configSource.matchAll(/env\.([A-Z0-9_]+)\s*\?\?\s*"([^"]*)"/g)) {
  parsed.set(m[1], m[2]);
}
// env.NAME === "true" (boolean flags without a helper)
for (const m of configSource.matchAll(/env\.([A-Z0-9_]+)\s*===\s*"true"/g)) {
  if (!parsed.has(m[1])) parsed.set(m[1], "false");
}
// Presence-only variables: env.NAME && { ... } or env.NAME) checks
for (const m of configSource.matchAll(/env\.([A-Z0-9_]+)\s*(?:&&|\))/g)) {
  if (!parsed.has(m[1])) parsed.set(m[1], "unset");
}

// Documented variables: first column of markdown tables.
const documented = new Map();
for (const line of docsSource.split("\n")) {
  const m = line.match(/^\|\s*`([A-Z0-9_]+)`\s*\|\s*`?([^`|]+?)`?\s*\|/);
  if (m) documented.set(m[1], m[2].trim());
}

const errors = [];

for (const [name, fallback] of parsed) {
  if (!documented.has(name)) {
    errors.push(`missing from ENVIRONMENT.md: ${name}`);
    continue;
  }
  const docDefault = documented.get(name);
  if (docDefault !== fallback) {
    errors.push(
      `default mismatch for ${name}: config.ts=${fallback} docs=${docDefault}`,
    );
  }
}

for (const name of EXTRA_DOCUMENTED) {
  if (!documented.has(name)) {
    errors.push(`missing from ENVIRONMENT.md: ${name}`);
  }
}

for (const name of documented.keys()) {
  if (!parsed.has(name) && !EXTRA_DOCUMENTED.includes(name)) {
    errors.push(`documented but not parsed by config.ts: ${name}`);
  }
}

if (errors.length > 0) {
  console.error("Environment documentation is out of sync:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `Environment docs OK: ${parsed.size} parsed variables + ${EXTRA_DOCUMENTED.length} script/test variables documented.`,
);
