# #303 Redact backend diagnostics before writing to terminal

## Approach
Apply the maintained secret-seed and XDR redaction rules to every user-visible
CLI diagnostic while preserving stable error codes and request IDs.

## Files
- `sorolink-cli/src/redact.ts` — redaction helpers (built).
- `sorolink-cli/src/cli.ts` — wire `formatDiagnosticError` into all error
  output paths (stderr writes, catch blocks, JSON error payloads).
- `sorolink-cli/test/redact.test.ts` — deterministic regression tests with
  synthetic secret-like seeds and raw XDR payloads (no live Testnet calls).

## Steps
1. Import `formatDiagnosticError` / `redactDiagnosticValue` in `cli.ts`.
2. Replace raw `console.error(error)` / `process.stderr.write(String(error))`
   calls with the redacting formatter.
3. Ensure structured error output keeps `code` and `requestId` fields intact.
4. Add tests covering: secret seed redaction, XDR redaction, preserved error
   code, preserved request ID, nested object redaction.

## Done when
- No CLI diagnostic path prints a raw secret seed or XDR envelope.
- Error codes and request IDs remain visible in output.
- `npm run check` passes with the new deterministic tests.
