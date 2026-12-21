export const TEXT_MEMO_MAX_BYTES = 28;
export const HASH_MEMO_BYTES = 32;
export const HASH_MEMO_HEX_LENGTH = HASH_MEMO_BYTES * 2;

/**
 * Issue #324: a hash memo is exactly 32 bytes, represented as 64 lowercase
 * hex characters. Only this public value is ever exposed in reports.
 */
export function isHashMemo(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length !== HASH_MEMO_HEX_LENGTH) return false;
  return /^[0-9a-f]{64}$/.test(value);
}

/** Reject malformed Unicode and unsafe control characters rather than silently replacing or echoing them. */
export function isTextMemo(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (Buffer.byteLength(value, "utf8") > TEXT_MEMO_MAX_BYTES) return false;
  if (Buffer.from(value, "utf8").toString("utf8") !== value) return false;
  if (/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u.test(value)) return false;
  return true;
}
