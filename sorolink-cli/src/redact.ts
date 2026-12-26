/**
 * Redaction helpers for user-visible CLI diagnostics.
 *
 * Mirrors the maintained backend rules (see sorolink-backend/src/run-store.ts
 * and scenario-schema.ts): Stellar secret seeds and raw XDR envelopes must
 * never reach the terminal, while stable error codes and request IDs are
 * preserved so failures stay actionable.
 */

const SECRET_SEED_PATTERN = /\bS[A-Z2-7]{55}\b/g;
const XDR_PATTERN = /\b[A-Za-z0-9+/]{40,}={0,2}\b/g;
const SENSITIVE_KEY_PATTERN = /^(?:secret|secretseed|seed|secretkey|privatekey|signedxdr|xdr|envelope)$/;

export const REDACTED = "[REDACTED]";

/** Redact Stellar secret seeds and raw XDR payloads from a diagnostic string. */
export function redactDiagnostic(value: string): string {
  return value
    .replace(SECRET_SEED_PATTERN, REDACTED)
    .replace(XDR_PATTERN, (match) => (looksLikeXdr(match) ? REDACTED : match));
}

/** Redact sensitive keys and values from an arbitrary diagnostic payload. */
export function redactDiagnosticValue(value: unknown): unknown {
  if (typeof value === "string") return redactDiagnostic(value);
  if (Array.isArray(value)) return value.map(redactDiagnosticValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        SENSITIVE_KEY_PATTERN.test(key.replace(/[_-]/g, "").toLowerCase())
          ? REDACTED
          : redactDiagnosticValue(item),
      ]),
    );
  }
  return value;
}

/**
 * Format an error for the terminal: keep the stable error code and request ID
 * when present, redact everything else.
 */
export function formatDiagnosticError(error: unknown): string {
  const code = extractField(error, "code");
  const requestId = extractField(error, "requestId") ?? extractField(error, "request_id");
  const message = error instanceof Error ? error.message : String(error);
  const parts = [redactDiagnostic(message)];
  if (code) parts.push(`code=${redactDiagnostic(code)}`);
  if (requestId) parts.push(`requestId=${redactDiagnostic(requestId)}`);
  return parts.join(" ");
}

function extractField(error: unknown, key: string): string | undefined {
  if (error && typeof error === "object" && key in error) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function looksLikeXdr(value: string): boolean {
  // Base64 XDR envelopes are long, padded, and decode to binary; require a
  // minimum length and a trailing '=' or a high ratio of base64 alphabet.
  return value.length >= 40 && (value.endsWith("=") || /^[A-Za-z0-9+/]+$/.test(value));
}
