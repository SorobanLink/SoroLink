// Checks every dependency in the given packages' lockfiles against
// .github/license-allowlist.json. See sorolink-docs/LICENSE_COMPLIANCE.md.
// Reading lockfiles covers dev, transitive, and other-platform optional
// dependencies without installing anything.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const { allowed, exceptions } = JSON.parse(
  readFileSync(new URL("../license-allowlist.json", import.meta.url), "utf8"),
);
const allowedLicenses = new Set(allowed);

const directories = process.argv.slice(2);
if (directories.length === 0) {
  console.error("Usage: node .github/scripts/check-licenses.mjs <package-directory>...");
  process.exit(2);
}

let failed = false;
for (const directory of directories) {
  const lockfile = JSON.parse(readFileSync(resolve(directory, "package-lock.json"), "utf8"));
  const violations = [];
  let checked = 0;

  for (const [path, entry] of Object.entries(lockfile.packages)) {
    // Skip the package itself and local links such as ../sorolink-backend.
    if (!path.includes("node_modules/") || entry.link) continue;
    checked += 1;
    const name = entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    if (!isAllowed(entry.license) && !isException(name, entry)) {
      violations.push(`${name}@${entry.version}: ${entry.license ?? "no license declared"}`);
    }
  }

  if (violations.length > 0) {
    failed = true;
    console.error(`${directory}: ${violations.length} of ${checked} dependencies have a license that is not allowed`);
    for (const violation of violations) console.error(`  - ${violation}`);
  } else {
    console.log(`${directory}: all ${checked} dependency licenses are allowed`);
  }
}

if (failed) {
  console.error("See sorolink-docs/LICENSE_COMPLIANCE.md for the policy and how to request an exception.");
  process.exit(1);
}

function isException(name, entry) {
  return exceptions.some((exception) =>
    matchesName(exception.package, name)
    && exception.license === entry.license
    && (!exception.devOnly || entry.dev === true));
}

function matchesName(pattern, name) {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

/**
 * Evaluates an SPDX expression: every side of AND must be allowed, and at least
 * one side of OR. AND binds tighter than OR. Anything unparseable is rejected.
 */
function isAllowed(expression) {
  if (typeof expression !== "string") return false;
  const tokens = expression.match(/[()]|[^\s()]+/g) ?? [];
  let position = 0;

  function parseOr() {
    let result = parseAnd();
    while (tokens[position] === "OR") {
      position += 1;
      const right = parseAnd();
      result = result || right;
    }
    return result;
  }

  function parseAnd() {
    let result = parseTerm();
    while (tokens[position] === "AND") {
      position += 1;
      const right = parseTerm();
      result = result && right;
    }
    return result;
  }

  function parseTerm() {
    const token = tokens[position];
    position += 1;
    if (token !== "(") return allowedLicenses.has(token);
    const result = parseOr();
    if (tokens[position] !== ")") return false;
    position += 1;
    return result;
  }

  const result = parseOr();
  return result && position === tokens.length;
}
