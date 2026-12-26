import { readFile } from "node:fs/promises";
import { validateRunReport, RunReportValidationError } from "@sorolink/backend/report-schema";

export const MAX_REPORT_BYTES = 5 * 1024 * 1024;

export interface ReportValidationResult {
  ok: boolean;
  issues: string[];
}

/**
 * Validate an archived run report against the maintained report contract
 * (sorolink-backend/src/report-schema.ts). Offline: no network access.
 */
export function validateReportText(text: string): ReportValidationResult {
  if (Buffer.byteLength(text, "utf8") > MAX_REPORT_BYTES) {
    return { ok: false, issues: [`report exceeds ${MAX_REPORT_BYTES} bytes`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, issues: [`report is not valid JSON: ${(error as Error).message}`] };
  }
  return validateReportValue(parsed);
}

export function validateReportValue(value: unknown): ReportValidationResult {
  try {
    validateRunReport(value);
    return { ok: true, issues: [] };
  } catch (error) {
    if (error instanceof RunReportValidationError) {
      return { ok: false, issues: error.issues };
    }
    return { ok: false, issues: [(error as Error).message] };
  }
}

export async function validateReportFile(path: string): Promise<ReportValidationResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return { ok: false, issues: [`cannot read report: ${(error as Error).message}`] };
  }
  return validateReportText(text);
}

export async function runValidateReportCommand(paths: string[]): Promise<number> {
  if (paths.length === 0) {
    process.stderr.write("usage: sorolink validate-report <file...>\n");
    return 2;
  }
  let failed = false;
  for (const path of paths) {
    const result = await validateReportFile(path);
    if (result.ok) {
      process.stdout.write(`ok ${path}\n`);
    } else {
      failed = true;
      process.stderr.write(`invalid ${path}\n`);
      for (const issue of result.issues) process.stderr.write(`  - ${issue}\n`);
    }
  }
  return failed ? 1 : 0;
}
