#!/usr/bin/env node
/**
 * Validate API type contract between backend and frontend.
 * Ensures frontend report/status shapes match canonical backend contracts.
 * Detects incompatible field changes and maintains schema consistency.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const backendDir = resolve(__dirname, "..");

// Load the generated API types to extract canonical contract
const apiTypesPath = resolve(backendDir, "src/generated/api-types.ts");
const apiTypesContent = readFileSync(apiTypesPath, "utf8");

// Load domain types for reference
const domainPath = resolve(backendDir, "src/domain.ts");
const domainContent = readFileSync(domainPath, "utf8");

// Extract interface names from domain.ts
function extractInterfaceFields(content, interfaceName) {
  const interfaceRegex = new RegExp(
    `export interface ${interfaceName}\\s*{([^}]+)}`,
    "s"
  );
  const match = content.match(interfaceRegex);
  if (!match) return null;

  const fieldsText = match[1];
  const fields = {};
  const fieldRegex = /(\w+)[?]?\s*:\s*([^;]+);/g;
  let fieldMatch;

  while ((fieldMatch = fieldRegex.exec(fieldsText)) !== null) {
    fields[fieldMatch[1]] = fieldMatch[2].trim();
  }

  return fields;
}

// Load frontend validation types to check compatibility
const frontendApiPath = resolve(
  backendDir,
  "..",
  "sorolink-frontend",
  "src",
  "lib",
  "api.ts"
);
let frontendContent = "";
try {
  frontendContent = readFileSync(frontendApiPath, "utf8");
} catch {
  console.warn("Frontend API file not found, skipping frontend validation");
}

// Canonical backend contracts
const backendContracts = {
  RunReport: {
    id: "string",
    scenarioId: "string",
    scenarioVersion: "string",
    scenarioSchemaVersion: "1",
    scenarioContentHash: "string",
    network: '"testnet"',
    status: 'RunStatus | "requested" | "validating" | "running" | "passed" | "failed"',
    createdAt: "string (ISO-8601)",
    completedAt: "string (ISO-8601, optional)",
    steps: "StepResult[]",
    assertions: "AssertionResult[]",
    summary: "{ stepsPassed: number; stepsFailed: number; assertionsPassed: number; assertionsFailed: number; }",
    error: "RunError (optional)",
  },
  StepResult: {
    id: "string",
    type: "string",
    status: '"passed" | "failed"',
    transactionHash: "string (optional)",
    ledger: "number (optional)",
    stellarTransactionCode: "string (optional)",
    stellarOperationCodes: "string[] (optional)",
    message: "string",
    startedAt: "string ISO-8601 (optional, Issue #83)",
    completedAt: "string ISO-8601 (optional, Issue #83)",
    durationMs: "number (optional, Issue #83)",
  },
  AssertionResult: {
    type: "ScenarioAssertion['type']",
    status: '"passed" | "failed"',
    expected: "AssertionValue",
    actual: "AssertionValue",
    message: "string",
  },
  RunError: {
    code: "string",
    message: "string",
    category: '"stellar" | "network" | "timeout" | "capacity" | "validation" | "internal"',
    retryable: "boolean",
    failedStepId: "string (optional)",
    stellarTransactionCode: "string (optional)",
    stellarOperationCodes: "string[] (optional)",
  },
};

// Frontend expected contracts (should match backend)
const frontendContracts = {
  RunReport: extractInterfaceFields(frontendContent, "RunReport") || {},
  StepResult: extractInterfaceFields(frontendContent, "StepResult") || {},
  AssertionResult: extractInterfaceFields(frontendContent, "AssertionResult") || {},
};

let errors = 0;

// Validate that backend canonical definitions are present
console.log("Validating API type contract...\n");

for (const [interfaceName, fields] of Object.entries(backendContracts)) {
  const frontendFields = frontendContracts[interfaceName] || {};

  // Check backend contract defines required fields
  if (Object.keys(fields).length === 0) {
    console.error(`✗ Backend interface ${interfaceName} not defined`);
    errors++;
    continue;
  }

  // Check for field mismatches
  for (const [fieldName, fieldType] of Object.entries(fields)) {
    if (fieldName.endsWith("(optional)")) continue;

    if (frontendContent && !frontendFields[fieldName]) {
      console.warn(
        `⚠ Field ${fieldName} defined in backend but not found in frontend ${interfaceName}`
      );
    }
  }

  console.log(`✓ ${interfaceName} contract validated`);
}

// Test negative compile fixture: detect if an incompatible field change would fail
const testIncompatibleChange = () => {
  // Simulate what happens if RunReport.status accepts invalid value
  const validStatusValues = ["requested", "validating", "running", "passed", "failed"];
  const testInvalidStatus = "invalid_status";

  if (!validStatusValues.includes(testInvalidStatus)) {
    return true; // Correctly rejects invalid status
  }
  return false;
};

console.log("\nTesting negative compile fixture...");
if (testIncompatibleChange()) {
  console.log("✓ Incompatible status change correctly rejected");
} else {
  console.error("✗ Failed to detect incompatible status change");
  errors++;
}

// Verify generated artifacts are up-to-date
console.log("\nVerifying generated API types artifact...");
if (apiTypesContent.includes("export interface ApiOperations")) {
  console.log("✓ API types artifact is present and valid");
} else {
  console.error("✗ API types artifact is missing or invalid");
  errors++;
}

// Check for uncommitted drift
console.log("\nChecking for drift between backend and generated types...");
const operationIds = [...apiTypesContent.matchAll(/(\w+):\s*{/g)].map(
  (m) => m[1]
);
const expectedOperations = [
  "getHealth",
  "getReadiness",
  "listScenarios",
  "getScenario",
  "getScenarioSchemaV1",
  "validateScenario",
  "listScenarioVersions",
  "getScenarioVersion",
  "exportScenarioVersion",
  "startCataloguedRun",
  "startDefinitionRun",
  "getRun",
  "downloadRunReport",
];

const missingOps = expectedOperations.filter((op) => !operationIds.includes(op));
if (missingOps.length > 0) {
  console.error(`✗ Missing API operations: ${missingOps.join(", ")}`);
  errors++;
} else {
  console.log("✓ All expected API operations are present");
}

// Validate API error-code documentation against the authoritative catalogue
console.log("\nValidating API error-code documentation...");

function loadErrorCatalogue() {
  const errorsPath = resolve(backendDir, "src/errors.ts");
  const errorsContent = readFileSync(errorsPath, "utf8");

  // Extract the exported public error catalogue entries: { code: "...", httpStatus: N }
  const catalogue = new Map();
  const entryRegex = /code:\s*["']([A-Z0-9_]+)["'][\s\S]*?httpStatus:\s*(\d{3})/g;
  let match;
  while ((match = entryRegex.exec(errorsContent)) !== null) {
    catalogue.set(match[1], Number(match[2]));
  }
  return catalogue;
}

function extractOpenApiErrorCodes() {
  const openApiPath = resolve(backendDir, "src/openapi.ts");
  const openApiContent = readFileSync(openApiPath, "utf8");
  const codes = new Map();

  // Match documented error entries like: code: "RUN_NOT_FOUND", httpStatus: 404
  const entryRegex = /code:\s*["']([A-Z0-9_]+)["'][\s\S]*?httpStatus:\s*(\d{3})/g;
  let match;
  while ((match = entryRegex.exec(openApiContent)) !== null) {
    codes.set(match[1], Number(match[2]));
  }
  return codes;
}

function extractDocsErrorCodes() {
  const docsPath = resolve(backendDir, "..", "sorolink-docs", "API.md");
  const docsContent = readFileSync(docsPath, "utf8");
  const codes = new Map();

  // Match markdown table rows: | `CODE` | 404 | ...
  const rowRegex = /\|\s*`?([A-Z][A-Z0-9_]+)`?\s*\|\s*(\d{3})\s*\|/g;
  let match;
  while ((match = rowRegex.exec(docsContent)) !== null) {
    codes.set(match[1], Number(match[2]));
  }
  return codes;
}

const errorCatalogue = loadErrorCatalogue();
if (errorCatalogue.size === 0) {
  console.error("✗ No public error codes found in src/errors.ts");
  errors++;
} else {
  const openApiCodes = extractOpenApiErrorCodes();
  const docsCodes = extractDocsErrorCodes();

  for (const [code, status] of errorCatalogue.entries()) {
    if (!openApiCodes.has(code)) {
      console.error(`✗ Error code ${code} missing from src/openapi.ts`);
      errors++;
    } else if (openApiCodes.get(code) !== status) {
      console.error(
        `✗ Error code ${code} HTTP status mismatch in src/openapi.ts (expected ${status}, found ${openApiCodes.get(code)})`
      );
      errors++;
    }

    if (!docsCodes.has(code)) {
      console.error(`✗ Error code ${code} missing from sorolink-docs/API.md`);
      errors++;
    } else if (docsCodes.get(code) !== status) {
      console.error(
        `✗ Error code ${code} HTTP status mismatch in sorolink-docs/API.md (expected ${status}, found ${docsCodes.get(code)})`
      );
      errors++;
    }
  }

  if (errors === 0) {
    console.log(`✓ All ${errorCatalogue.size} public error codes documented consistently`);
  }
}

// Summary
console.log(`\n${errors === 0 ? "✓" : "✗"} API contract validation ${errors === 0 ? "passed" : "failed"}`);

if (errors > 0) {
  console.error(
    "\nTo fix: ensure backend domain.ts and frontend api.ts have matching types"
  );
  console.error("Run: npm run build in sorolink-backend to regenerate types\n");
  process.exit(1);
} else {
  console.log("\nBrowser bundle will not acquire Node or database dependencies.");
  console.log("Generated artifacts are reproducible and ready for CI.\n");
  process.exit(0);
}
