import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { RunStatus } from "./domain.js";
import type { RunExportPosition, RunExportRow } from "./run-store.js";

const CURSOR_VERSION = 1;

/** Upper bound on accepted cursor text; issued cursors are well below this. */
export const EXPORT_CURSOR_MAX_LENGTH = 512;

interface CursorPayload {
  v: typeof CURSOR_VERSION;
  createdAt: string;
  runId: string;
  status: RunStatus | null;
  expiresAt: number;
}

export type CursorDecodeResult =
  | { ok: true; position: RunExportPosition }
  | { ok: false; reason: "invalid" | "expired" | "status-mismatch" };

/**
 * Issues and verifies opaque export cursors: `<payload>.<HMAC-SHA256>`, both
 * base64url. Each cursor names the last emitted row in the export's
 * (created_at, run_id) ordering, the status filter it was issued for, and an
 * expiry time.
 */
export class ExportCursorCodec {
  readonly #secret: string | Buffer;

  constructor(
    private readonly ttlMs: number,
    secret?: string,
    private readonly now: () => number = Date.now,
  ) {
    // Without a configured secret, cursors are only valid in this process.
    this.#secret = secret ?? randomBytes(32);
  }

  encode(position: RunExportPosition, status?: RunStatus): string {
    const payload: CursorPayload = {
      v: CURSOR_VERSION,
      createdAt: position.createdAt,
      runId: position.runId,
      status: status ?? null,
      expiresAt: this.now() + this.ttlMs,
    };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${this.sign(body).toString("base64url")}`;
  }

  decode(cursor: string, status?: RunStatus): CursorDecodeResult {
    const [body, signature, ...rest] = cursor.split(".");
    if (!body || !signature || rest.length > 0) return { ok: false, reason: "invalid" };
    const expected = this.sign(body);
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return { ok: false, reason: "invalid" };

    // The signature proves this server wrote the payload, so it is safe to parse.
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as CursorPayload;
    if (payload.v !== CURSOR_VERSION) return { ok: false, reason: "invalid" };
    if (payload.expiresAt <= this.now()) return { ok: false, reason: "expired" };
    if (payload.status !== (status ?? null)) return { ok: false, reason: "status-mismatch" };
    return { ok: true, position: { createdAt: payload.createdAt, runId: payload.runId } };
  }

  private sign(body: string): Buffer {
    return createHmac("sha256", this.#secret).update(`sorolink-run-export:${body}`).digest();
  }
}

/** Returns the resume cursor for a row; supplied only when the client asks for cursors. */
export type RowCursor = (row: RunExportRow) => string;

export async function* jsonRunExport(rows: AsyncIterable<RunExportRow>, rowCursor?: RowCursor): AsyncGenerator<string> {
  yield "[";
  let first = true;
  for await (const row of rows) {
    const item = JSON.stringify(rowCursor ? { ...row.report, exportCursor: rowCursor(row) } : row.report);
    yield first ? item : `,${item}`;
    first = false;
  }
  yield "]";
}

export async function* csvRunExport(rows: AsyncIterable<RunExportRow>, rowCursor?: RowCursor): AsyncGenerator<string> {
  yield `runId,scenarioId,status,createdAt,completedAt,durationMs${rowCursor ? ",exportCursor" : ""}\r\n`;
  for await (const row of rows) {
    const values = [
      csvTextField(row.runId),
      csvTextField(row.scenarioId),
      csvTextField(row.status),
      // Server-generated timestamps and numbers keep their documented representation.
      csvField(row.createdAt),
      csvField(row.completedAt ?? ""),
      csvField(String(row.durationMs)),
      ...(rowCursor ? [csvField(rowCursor(row))] : []),
    ];
    yield `${values.join(",")}\r\n`;
  }
}

/**
 * Untrusted text beginning with a formula character, optionally after
 * whitespace, or with a tab or line break can be evaluated by spreadsheet
 * software. A leading apostrophe makes it plain text.
 */
function csvTextField(value: string): string {
  return csvField(/^(?:[\t\r\n]|\s*[=+\-@])/.test(value) ? `'${value}` : value);
}

function csvField(value: string): string {
  if (!/[",\r\n]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}
