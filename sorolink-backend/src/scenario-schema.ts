import { Ajv, type ErrorObject } from "ajv";
import type { ScenarioAssertion, ScenarioDefinition } from "./domain.js";
import { isTextMemo, TEXT_MEMO_MAX_BYTES } from "./text-memo.js";

export const SCENARIO_LIMITS = {
  accounts: 10,
  assets: 10,
  steps: 20,
  assertions: 20,
  definitionBytes: 16_384,
  /** Issue #322: maximum number of intermediate assets in a path payment. */
  pathAssets: 5,
} as const;

const id = { type: "string", pattern: "^[a-z][a-z0-9-]{0,63}$", maxLength: 64 } as const;
const amount = { type: "string", pattern: "^(?:0|[1-9][0-9]{0,11})(?:\\.[0-9]{1,7})?$", maxLength: 20 } as const;
const positiveAmount = { ...amount, not: { pattern: "^0(?:\\.0+)?$" } } as const;
const nonNegativeAmount = { ...amount } as const;
const signedAmount = { type: "string", pattern: "^-?(?:0|[1-9][0-9]{0,11})(?:\\.[0-9]{1,7})?$", maxLength: 21 } as const;
const code = { type: "string", pattern: "^[A-Z0-9]{1,12}$", maxLength: 12 } as const;
const resultCode = { type: "string", pattern: "^[a-z][a-z0-9_]{0,63}$", maxLength: 64 } as const;
/**
 * Issue #42: scenario versions are semantic version strings (MAJOR.MINOR.PATCH).
 * Bundled scenarios start at 1.0.0; bump the version whenever the definition changes.
 */
export const SEMVER_PATTERN = "^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$";
export const semverVersion = { type: "string", pattern: SEMVER_PATTERN, maxLength: 32 } as const;
const memo = { type: "string", maxLength: TEXT_MEMO_MAX_BYTES, pattern: "^[^\u0000-\u001F\u007F-\u009F\u2028\u2029]*$", description: "Text memo: at most 28 UTF-8 bytes (not characters), including empty text. The server rejects malformed Unicode, control characters, line separators, and over-28-byte values." } as const;

export const scenarioSchemaV1 = {
  $id: "https://sorolink.dev/schemas/scenario-v1.json",
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "id", "version", "name", "description", "network", "accounts", "assets", "steps", "assertions"],
  properties: {
    schemaVersion: { const: 1 },
    id,
    version: semverVersion,
    name: { type: "string", minLength: 1, maxLength: 120 },
    description: { type: "string", minLength: 1, maxLength: 500 },
    author: { type: "string", maxLength: 120 },
    tags: { type: "array", items: { type: "string", minLength: 1, maxLength: 64 }, maxItems: 20 },
    baseFeeStroops: { type: "integer", minimum: 100, maximum: 100_000 },
    network: { const: "testnet" },
    accounts: {
      type: "array", minItems: 1, maxItems: SCENARIO_LIMITS.accounts,
      items: { type: "object", additionalProperties: false, required: ["id", "generate", "fund"], properties: { id, generate: { const: true }, fund: { type: "boolean" } } },
    },
    assets: {
      type: "array", minItems: 1, maxItems: SCENARIO_LIMITS.assets,
      items: { oneOf: [
        { type: "object", additionalProperties: false, required: ["id", "type"], properties: { id, type: { const: "native" } } },
        { type: "object", additionalProperties: false, required: ["id", "type", "code", "issuer"], properties: { id, type: { const: "issued" }, code, issuer: id } },
      ] },
    },
    steps: {
      type: "array", minItems: 0, maxItems: SCENARIO_LIMITS.steps,
      items: { oneOf: [
        { type: "object", additionalProperties: false, required: ["id", "type", "account", "asset"], properties: { id, type: { const: "changeTrust" }, account: id, asset: id, limit: nonNegativeAmount } },
        { type: "object", additionalProperties: false, required: ["id", "type", "from", "to", "asset", "amount"], properties: { id, type: { const: "payment" }, from: id, to: id, asset: id, amount: positiveAmount, memo, timeBoundOffsetSeconds: { type: "integer", minimum: -300, maximum: 300 } } },
        { type: "object", additionalProperties: false, required: ["id", "type", "account", "sellingAsset", "buyingAsset", "amount", "price"], properties: { id, type: { const: "manageSellOffer" }, account: id, sellingAsset: id, buyingAsset: id, amount: positiveAmount, price: positiveAmount } },
        { type: "object", additionalProperties: false, required: ["id", "type", "account", "sellingAsset", "buyingAsset", "buyAmount", "price"], properties: { id, type: { const: "manageBuyOffer" }, account: id, sellingAsset: id, buyingAsset: id, buyAmount: positiveAmount, price: positiveAmount } },
        { type: "object", additionalProperties: false, required: ["id", "type", "from", "to", "sendAsset", "sendMax", "destAsset", "destAmount", "path"], properties: { id, type: { const: "pathPaymentStrictReceive" }, from: id, to: id, sendAsset: id, sendMax: positiveAmount, destAsset: id, destAmount: positiveAmount, path: { type: "array", maxItems: SCENARIO_LIMITS.pathAssets, items: id } } },
        { type: "object", additionalProperties: false, required: ["id", "type", "from", "to", "sendAsset", "sendAmount", "destAsset", "destMin", "path"], properties: { id, type: { const: "pathPaymentStrictSend" }, from: id, to: id, sendAsset: id, sendAmount: positiveAmount, destAsset: id, destMin: positiveAmount, path: { type: "array", maxItems: SCENARIO_LIMITS.pathAssets, items: id } } },
        { type: "object", additionalProperties: false, required: ["id", "type", "from", "to", "startingBalance"], properties: { id, type: { const: "createAccount" }, from: id, to: id, startingBalance: positiveAmount } },
        { type: "object", additionalProperties: false, required: ["id", "type", "sponsor", "sponsored"], properties: { id, type: { const: "beginSponsoringFutureReserves" }, sponsor: id, sponsored: id } },
        { type: "object", additionalProperties: false, required: ["id", "type", "sponsored"], properties: { id, type: { const: "endSponsoringFutureReserves" }, sponsored: id } },
        { type: "object", additionalProperties: false, required: ["id", "type", "sponsor", "sponsored"], properties: { id, type: { const: "revokeSponsorship" }, sponsor: id, sponsored: id } },
      ] },
    },
    assertions: {
      type: "array", minItems: 1, maxItems: SCENARIO_LIMITS.assertions,
      items: { oneOf: [
        { type: "object", additionalProperties: false, required: ["type", "step", "memo"], properties: { type: { const: "transactionMemoEquals" }, step: id, memo: { ...memo, minLength: 1 } } },
        { type: "object", additionalProperties: false, required: ["type", "account", "asset", "amount"], properties: { type: { const: "balanceEquals" }, account: id, asset: id, amount } },
        { type: "object", additionalProperties: false, required: ["type", "account", "asset", "amount"], properties: { type: { const: "balanceChangedBy" }, account: id, asset: id, amount: signedAmount } },
        { type: "object", additionalProperties: false, required: ["type", "account", "asset", "min", "max"], properties: { type: { const: "balanceChangedWithin" }, account: id, asset: id, min: signedAmount, max: signedAmount } },
        { type: "object", additionalProperties: false, required: ["type", "step"], properties: { type: { enum: ["stepSucceeded", "transactionConfirmed"] }, step: id } },
        { type: "object", additionalProperties: false, required: ["type", "step", "transactionCode", "operationCodes"], properties: { type: { const: "stepFailedWith" }, step: id, transactionCode: resultCode, operationCodes: { type: "array", minItems: 0, maxItems: 100, items: resultCode } } },
        { type: "object", additionalProperties: false, required: ["type", "account", "asset"], properties: { type: { enum: ["trustlineExists", "trustlineMissing"] }, account: id, asset: id } },
        { type: "object", additionalProperties: false, required: ["type", "account", "asset", "limit"], properties: { type: { const: "trustlineLimitEquals" }, account: id, asset: id, limit: positiveAmount } },
        { type: "object", additionalProperties: false, required: ["type", "account"], properties: { type: { enum: ["accountExists", "accountMissing"] }, account: id } },
        { type: "object", additionalProperties: false, required: ["type", "account", "asset", "amount", "step"], properties: { type: { const: "feeAwareNativeBalanceDelta" }, account: id, asset: id, amount: signedAmount, step: id } },
        { type: "object", additionalProperties: false, required: ["type", "account"], properties: { type: { enum: ["sponsoredEntryExists", "sponsoredEntryReleased"] }, account: id } },
      ] },
    },
  },
} as const;

const ajv = new Ajv({ allErrors: true, strict: true });
const validateSchema = ajv.compile<ScenarioDefinition>(scenarioSchemaV1);

/**
 * Issue #256: maximum number of validation issues returned to a client.
 * When more issues are detected, the list is truncated and a final indicator
 * issue is appended so callers can tell that details were omitted.
 */
export const MAX_VALIDATION_ISSUES = 50;
const MAX_ISSUE_PATH_LENGTH = 200;
const MAX_ISSUE_MESSAGE_LENGTH = 300;
const MAX_ISSUE_LENGTH = MAX_ISSUE_PATH_LENGTH + MAX_ISSUE_MESSAGE_LENGTH + 2;
const TRUNCATION_INDICATOR = "additional validation issues were omitted";

function sanitizeIssueText(value: string, maxLength: number): string {
  // Strip control characters and line separators, collapse whitespace, then cap length.
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

function sanitizeIssue(issue: string): string {
  return sanitizeIssueText(issue, MAX_ISSUE_LENGTH);
}

function formatIssuePath(path: string): string {
  return sanitizeIssueText(path || "/", MAX_ISSUE_PATH_LENGTH);
}

function formatIssueMessage(message: string): string {
  return sanitizeIssueText(message || "is invalid", MAX_ISSUE_MESSAGE_LENGTH);
}

function boundIssues(issues: readonly string[]): { issues: string[]; truncated: boolean } {
  const sanitized = issues.map(sanitizeIssue);
  if (sanitized.length <= MAX_VALIDATION_ISSUES) return { issues: sanitized, truncated: false };
  const kept = sanitized.slice(0, MAX_VALIDATION_ISSUES - 1);
  kept.push(TRUNCATION_INDICATOR);
  return { issues: kept, truncated: true };
}

export class ScenarioValidationError extends Error {
  readonly issues: string[];
  readonly truncated: boolean;

  constructor(issues: readonly string[]) {
    const bounded = boundIssues(issues);
    super("Scenario definition is invalid.");
    this.name = "ScenarioValidationError";
    this.issues = bounded.issues;
    this.truncated = bounded.truncated;
  }
}

export function validateScenarioDefinition(value: unknown): ScenarioDefinition {
  validateSafeValues(value);
  if (!validateSchema(value)) throw new ScenarioValidationError(formatAjvErrors(validateSchema.errors));
  validateReferences(value);
  validateAmounts(value);
  const memoIssues: string[] = [];
  for (const step of value.steps) {
    if (step.type === "payment" && step.memo !== undefined && !isTextMemo(step.memo)) memoIssues.push(`step ${step.id} memo must be valid Unicode, contain no control characters, and be at most 28 UTF-8 bytes`);
  }
  for (const assertion of value.assertions) {
    if (assertion.type === "transactionMemoEquals" && !isTextMemo(assertion.memo)) memoIssues.push("assertion transactionMemoEquals memo must be valid Unicode, contain no control characters, and be at most 28 UTF-8 bytes");
  }
  if (memoIssues.length) throw new ScenarioValidationError(memoIssues);
  const timeBoundIssues: string[] = [];
  for (const step of value.steps) {
    if (step.type !== "payment" || step.timeBoundOffsetSeconds === undefined) continue;
    const offset = step.timeBoundOffsetSeconds;
    if (!Number.isInteger(offset) || offset < -300 || offset > 300) {
      timeBoundIssues.push(`step ${step.id} timeBoundOffsetSeconds must be an integer between -300 and 300`);
    }
  }
  if (timeBoundIssues.length) throw new ScenarioValidationError(timeBoundIssues);
  return structuredClone(value);
}

export function validateScenarioSchemaOnly(value: unknown): ScenarioDefinition {
  if (!validateSchema(value)) throw new ScenarioValidationError(formatAjvErrors(validateSchema.errors));
  return structuredClone(value);
}

function validateSafeValues(value: unknown): void {
  const issues: string[] = [];
  const visit = (item: unknown, path: string): void => {
    if (typeof item === "string") {
      if (/S[A-Z2-7]{55}/.test(item)) issues.push(`${path} must not contain a Stellar secret seed`);
      if (/\b(?:https?|ftp|file):\/\//i.test(item)) issues.push(`${path} must not contain a URL`);
      return;
    }
    if (Array.isArray(item)) { item.forEach((child, index) => visit(child, `${path}/${index}`)); return; }
    if (item && typeof item === "object") {
      for (const [key, child] of Object.entries(item as Record<string, unknown>)) {
        if (/^(?:secret|secretKey|seed|script|code|url|uri|xdr|envelope)$/i.test(key) && key !== "code") issues.push(`${path}/${key} is forbidden`);
        visit(child, `${path}/${key}`);
      }
    }
  };
  visit(value, "");
  if (issues.length) throw new ScenarioValidationError(issues);
}

function validateAmounts(scenario: ScenarioDefinition): void {
  const maximumStroops = 9_223_372_036_854_775_807n;
  const issues: string[] = [];
  const values: Array<[string, string]> = [];
  for (const step of scenario.steps) {
    if ("amount" in step) values.push([`step ${step.id} amount`, step.amount]);
    if (step.type === "createAccount") values.push([`step ${step.id} startingBalance`, step.startingBalance]);
    if ("limit" in step && step.limit) values.push([`step ${step.id} limit`, step.limit]);
    if (step.type === "manageSellOffer") values.push([`step ${step.id} price`, step.price]);
    if (step.type === "manageBuyOffer") values.push([`step ${step.id} buyAmount`, step.buyAmount], [`step ${step.id} price`, step.price]);
    if (step.type === "pathPaymentStrictReceive") values.push([`step ${step.id} sendMax`, step.sendMax], [`step ${step.id} destAmount`, step.destAmount]);
    if (step.type === "pathPaymentStrictSend") values.push([`step ${step.id} sendAmount`, step.sendAmount], [`step ${step.id} destMin`, step.destMin]);
  }
  for (const assertion of scenario.assertions) {
    if ("amount" in assertion) values.push([`assertion ${assertion.type} amount`, assertion.amount]);
    if (assertion.type === "trustlineLimitEquals") values.push([`assertion trustlineLimitEquals limit`, assertion.limit]);
  }
  for (const [label, value] of values) {
    const absolute = value.startsWith("-") ? value.slice(1) : value;
    const [integer = "0", fraction = ""] = absolute.split(".");
    const stroops = BigInt(integer) * 10_000_000n + BigInt(fraction.padEnd(7, "0"));
    if (stroops > maximumStroops) issues.push(`${label} exceeds Stellar's signed 64-bit amount limit`);
  }
  if (issues.length) throw new ScenarioValidationError(issues);
}

/**
 * Issue #86: step identifiers that the runner generates internally and that
 * must not be used in user-authored scenario definitions.
 */
const RESERVED_STEP_IDS = new Set(["fund-accounts"]);

function validateReferences(scenario: ScenarioDefinition): void {
  const issues: string[] = [];
  for (const step of scenario.steps) {
    if (RESERVED_STEP_IDS.has(step.id)) issues.push(`step id ${step.id} is reserved and cannot be used in a scenario definition`);
  }
  const accounts = uniqueIds(scenario.accounts, "accounts", issues);
  const assets = uniqueIds(scenario.assets, "assets", issues);
  const steps = uniqueIds(scenario.steps, "steps", issues);

  const nativeAssets = scenario.assets.filter((asset) => asset.type === "native");
  if (nativeAssets.length !== 1) issues.push("assets must contain exactly one native asset");
  for (const asset of scenario.assets) {
    if (asset.type === "issued" && !accounts.has(asset.issuer)) issues.push(`asset ${asset.id} references unknown issuer ${asset.issuer}`);
  }
  for (const step of scenario.steps) {
    if (step.type === "changeTrust") {
      if (!accounts.has(step.account)) issues.push(`step ${step.id} references unknown account ${step.account}`);
      if (!assets.has(step.asset)) issues.push(`step ${step.id} references unknown asset ${step.asset}`);
      else if (scenario.assets.find((candidate) => candidate.id === step.asset)?.type === "native") issues.push(`step ${step.id} cannot create a trustline for native XLM`);
    } else if (step.type === "payment") {
      if (!accounts.has(step.from)) issues.push(`step ${step.id} references unknown source account ${step.from}`);
      if (!accounts.has(step.to)) issues.push(`step ${step.id} references unknown destination account ${step.to}`);
      if (!assets.has(step.asset)) issues.push(`step ${step.id} references unknown asset ${step.asset}`);
    } else if (step.type === "manageSellOffer") {
      if (!accounts.has(step.account)) issues.push(`step ${step.id} references unknown account ${step.account}`);
      if (!assets.has(step.sellingAsset)) issues.push(`step ${step.id} references unknown selling asset ${step.sellingAsset}`);
      if (!assets.has(step.buyingAsset)) issues.push(`step ${step.id} references unknown buying asset ${step.buyingAsset}`);
      if (step.sellingAsset === step.buyingAsset) issues.push(`step ${step.id} must sell and buy different assets`);
    } else if (step.type === "manageBuyOffer") {
      if (!accounts.has(step.account)) issues.push(`step ${step.id} references unknown account ${step.account}`);
      if (!assets.has(step.sellingAsset)) issues.push(`step ${step.id} references unknown selling asset ${step.sellingAsset}`);
      if (!assets.has(step.buyingAsset)) issues.push(`step ${step.id} references unknown buying asset ${step.buyingAsset}`);
      if (step.sellingAsset === step.buyingAsset) issues.push(`step ${step.id} must sell and buy different assets`);
    } else if (step.type === "createAccount") {
      if (!accounts.has(step.from)) issues.push(`step ${step.id} references unknown source account ${step.from}`);
      if (!accounts.has(step.to)) issues.push(`step ${step.id} references unknown destination account ${step.to}`);
      if (step.from === step.to) issues.push(`step ${step.id} must create a different account`);
    } else if (step.type === "beginSponsoringFutureReserves" || step.type === "revokeSponsorship") {
      if (!accounts.has(step.sponsor)) issues.push(`step ${step.id} references unknown sponsor account ${step.sponsor}`);
      if (!accounts.has(step.sponsored)) issues.push(`step ${step.id} references unknown sponsored account ${step.sponsored}`);
      if (step.sponsor === step.sponsored) issues.push(`step ${step.id} must sponsor a different account`);
    } else if (step.type === "endSponsoringFutureReserves") {
      if (!accounts.has(step.sponsored)) issues.push(`step ${step.id} references unknown sponsored account ${step.sponsored}`);
    } else {
      if (!accounts.has(step.from)) issues.push(`step ${step.id} references unknown source account ${step.from}`);
      if (!accounts.has(step.to)) issues.push(`step ${step.id} references unknown destination account ${step.to}`);
      const sendAsset = scenario.assets.find((asset) => asset.id === step.sendAsset);
      const destAsset = scenario.assets.find((asset) => asset.id === step.destAsset);
      if (!sendAsset) issues.push(`step ${step.id} references unknown send asset ${step.sendAsset}`);
      if (!destAsset) issues.push(`step ${step.id} references unknown destination asset ${step.destAsset}`);
      if (step.sendAsset === step.destAsset) issues.push(`step ${step.id} must send and receive different assets`);
      if (new Set(step.path).size !== step.path.length) issues.push(`step ${step.id} path contains duplicate assets`);
      for (const assetId of step.path) {
        if (!assets.has(assetId)) issues.push(`step ${step.id} references unknown path asset ${assetId}`);
        if (assetId === step.sendAsset || assetId === step.destAsset) issues.push(`step ${step.id} path must contain only intermediate assets`);
      }
    }
  }
  for (const assertion of scenario.assertions) validateAssertionReferences(assertion, accounts, assets, steps, scenario, issues);
  if (issues.length) throw new ScenarioValidationError(issues);
}

function validateAssertionReferences(assertion: ScenarioAssertion, accounts: Set<string>, assets: Set<string>, steps: Set<string>, scenario: ScenarioDefinition, issues: string[]): void {
  if ("account" in assertion && !accounts.has(assertion.account)) issues.push(`assertion ${assertion.type} references unknown account ${assertion.account}`);
  if ("asset" in assertion && !assets.has(assertion.asset)) issues.push(`assertion ${assertion.type} references unknown asset ${assertion.asset}`);
  if ("step" in assertion && !steps.has(assertion.step)) issues.push(`assertion ${assertion.type} references unknown step ${assertion.step}`);
  if (assertion.type === "transactionMemoEquals" && steps.has(assertion.step) && scenario.steps.find((step) => step.id === assertion.step)?.type !== "payment") {
    issues.push("assertion transactionMemoEquals must target a payment step");
  }
  if ((assertion.type === "trustlineExists" || assertion.type === "trustlineMissing") && scenario.assets.find((asset) => asset.id === assertion.asset)?.type === "native") {
    issues.push(`assertion ${assertion.type} cannot target native XLM`);
  }
  if (assertion.type === "trustlineLimitEquals" && scenario.assets.find((asset) => asset.id === assertion.asset)?.type === "native") {
    issues.push("assertion trustlineLimitEquals cannot target native XLM");
  }
  if (assertion.type === "feeAwareNativeBalanceDelta" && assets.has(assertion.asset) && scenario.assets.find((asset) => asset.id === assertion.asset)?.type !== "native") {
    issues.push("assertion feeAwareNativeBalanceDelta must target the native XLM asset");
  }
}

function uniqueIds(items: readonly { id: string }[], label: string, issues: string[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) issues.push(`${label} contains duplicate id ${item.id}`);
    ids.add(item.id);
  }
  return ids;
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).map((error) => `${formatIssuePath(error.instancePath)} ${formatIssueMessage(error.message ?? "is invalid")}`);
}
