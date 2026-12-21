# SoroLink Troubleshooting Guide

This guide covers the most common failure modes when running SoroLink locally or
on a hosted deployment, with symptoms, causes, and resolution steps.

See also [TESTNET_RESET_RECOVERY.md](./TESTNET_RESET_RECOVERY.md) for Testnet
reset specific steps.

---

### Render cold start — first request takes 30–60 seconds

**Symptom:** The first page load or API call after a period of inactivity takes
30–60 seconds. Subsequent calls respond normally.

**Cause:** Render's free tier spins down services after 15 minutes of inactivity.
The first incoming request triggers a cold start.

**Resolution:**
- Use a free uptime monitor (UptimeRobot, Cron-job.org) to ping `GET /health`
  every 10–14 minutes.
- Upgrade to a paid Render plan for always-on behaviour.
- Accept the delay if the deployment is for occasional use only.

---

### Rate limiting — 429 Too Many Requests

**Symptom:** API calls return `HTTP 429` with a `Retry-After` header. The CLI
prints "rate limit exceeded" or exits with code 1.

**Cause:** `RATE_LIMIT_MAX` (default 100 requests per `RATE_LIMIT_WINDOW_MS`)
or `RUN_RATE_LIMIT_MAX` (default 10 scenario runs per window) has been reached
for the client IP. Limits are per-IP and per-process — they are **not** shared
across multiple replicas.

**Resolution:**
- Wait for the window to reset (see the `Retry-After` header value in seconds).
- Increase `RATE_LIMIT_MAX` or `RUN_RATE_LIMIT_MAX` in your `.env` file.
- Spread runs across time, or stagger CI jobs.
- See [RATE_LIMITING.md](./RATE_LIMITING.md) for per-deployment tuning guidance.

**429 response body:**
```json
{ "error": "Too many requests", "retryAfter": 42 }
```

---

### Sequence conflicts — scenario fails with `tx_bad_seq`

**Symptom:** A run fails mid-way with a Stellar `tx_bad_seq` error. This is
especially common when running concurrent scenarios against the same account.

**Cause:** Each Stellar transaction must reference the account's current
sequence number. If two operations submit against the same account
simultaneously, only one can succeed; the other references a stale sequence.

**Resolution:**
- SoroLink generates fresh ephemeral Testnet accounts per run. Sequence
  conflicts only appear if you have customised scenarios to reuse persistent
  keys.
- Do not reuse secret keys across concurrent scenarios.
- If running your own seeds in a scenario, add a short delay or use separate
  accounts per concurrent run.

---

### Testnet reset — funded accounts and published scenarios disappear

**Symptom:** Previously funded accounts return "Account not found". Published
scenarios reference balances or ledger states that no longer exist.

**Cause:** The Stellar Testnet is periodically reset (roughly quarterly). All
account balances and ledger state are wiped.

**Resolution:**
- SoroLink generates fresh accounts per run, so built-in scenarios self-recover.
- For published scenarios that reference persistent accounts, re-fund those
  accounts via Friendbot and republish.
- Check the [Testnet reset recovery guide](./TESTNET_RESET_RECOVERY.md) for
  full steps.

---

### Missing trustline — `op_no_trust`

**Symptom:** An issued-asset payment fails with `op_no_trust` or "No trust line
for asset" in the run report.

**Cause:** The receiving account has not established a trustline for the issued
asset before the payment is attempted.

**Resolution:**
- Use a scenario that includes a `createTrustline` step before the `payment`
  step (see `sorolink-docs/SCENARIOS.md`).
- The bundled `missing-trustline` scenario deliberately triggers this error to
  demonstrate controlled failure reporting — it is not a bug.

---

### Friendbot unavailable — funding step times out

**Symptom:** A run stalls or fails at "Fund accounts" with a network error or
timeout. The JSON report shows `status: "failed"` on the `fundAccounts` step.

**Cause:** Friendbot (the Stellar Testnet faucet) is temporarily unavailable,
rate-limited, or responding slowly.

**Resolution:**
- Retry the run after a few minutes. Friendbot outages are usually brief.
- Check [Stellar status](https://status.stellar.org) for active incidents.
- In CI, use a retry step (see [CI_INTEGRATION.md](./CI_INTEGRATION.md) for a
  retry example using `nick-invision/retry`).

---

### Distinguishing Friendbot, Horizon, and local configuration failures

**Symptom:** A run fails with a network-looking error and you need to know
whether the Testnet services are down or your local setup is wrong.

**Cause:** Three different layers can fail, and they report different evidence:

| Layer | Typical `error.code` | Where it fails | What it means |
| --- | --- | --- | --- |
| Friendbot | `FRIENDBOT_UNAVAILABLE` | `fundAccounts` step | The Testnet faucet timed out or refused the funding request. |
| Horizon | `HORIZON_UNAVAILABLE` | account loading, transaction submission, or transaction lookup | The Testnet API timed out after bounded retries. |
| Local configuration | `INVALID_REQUEST`, `INVALID_SCENARIO`, `SCENARIO_NOT_FOUND`, `NETWORK_UNAVAILABLE` | before any network call, or immediately on start | Bad `STELLAR_HORIZON_URL` / `STELLAR_FRIENDBOT_URL`, missing `.env`, wrong port, or an invalid scenario definition. |

**Resolution — safe status check (no secrets):**
1. Check the backend itself: `curl -s http://localhost:3001/health` should
   return `{"status":"ok","network":"testnet"}`. If it does not, the problem is
   local (process not running, wrong `PORT`, or wrong `HOST`).
2. Check dependency readiness: `curl -s http://localhost:3001/ready`. The
   response reports `services.horizon` and `database` as `ready` or
   `unavailable`. `horizon: "unavailable"` points at Horizon, not at your code.
3. Confirm the configured endpoints in `.env` match the Testnet defaults
   (`STELLAR_HORIZON_URL=https://horizon-testnet.stellar.org`,
   `STELLAR_FRIENDBOT_URL=https://friendbot.stellar.org`). Never paste `.env`
   contents, secret keys, or `DATABASE_URL` into an issue or chat.
4. Check [Stellar status](https://status.stellar.org) for active incidents
   before assuming a local fault.

**Safe retry procedure:**
- Retry a failed run at most twice, waiting at least 60 seconds between
  attempts; Friendbot and Horizon outages are usually brief.
- Do not retry `INVALID_REQUEST` / `INVALID_SCENARIO` failures — fix the
  request or scenario definition first.
- If retries still fail, capture the evidence below instead of retrying in a
  loop.

**Support evidence:**
- The run ID from `POST /api/v1/runs` (also in `GET /api/v1/runs/:runId`).
- The `requestId` from the error envelope (see [API.md](./API.md#error-envelope))
  or from the structured `run.failed` log line.
- The `error.code`, `failedStepId`, and `retryable` fields from the run report.
- The output of `GET /health` and `GET /ready` (these contain no secrets).

---

### CORS errors — browser console shows "blocked by CORS policy"

**Symptom:** The frontend dashboard fails to reach the backend. The browser
console shows `Access to fetch at '…' from origin '…' has been blocked by CORS
policy`.

**Cause:** `CORS_ORIGIN` on the backend does not include the frontend's origin,
or the variable is missing.

**Resolution:**
- Set `CORS_ORIGIN` to the frontend's exact origin, e.g.
  `https://sorolink-testnet.vercel.app`.
- For local development, set `CORS_ORIGIN=http://localhost:3000`.
- Do not use `*` in production — it disables the same-origin restriction.

---

### Database migration failures — backend exits or fails readiness

**Symptom:** The backend starts but fails its readiness check, or exits
immediately with `migration check failed` or `role bootstrap required`.

**Cause:** `PERSISTENCE_MODE=published` requires a PostgreSQL database with the
correct schema. Missing `DATABASE_URL`, un-run migrations, or stale fixtures
all trigger this.

**Resolution:**
1. Run `psql "$DATABASE_URL" -f sorolink-backend/db/bootstrap-roles.sql` to
   create the required role.
2. Run `npm run db:migrate` from `sorolink-backend/`.
3. Run `npm run db:seed` to apply fixture reconciliation.
4. If you are developing without PostgreSQL, set
   `PERSISTENCE_MODE=disabled` and remove `DATABASE_URL` from your `.env`.

---

### CLI exit code confusion — CLI exits 0 but a step failed

**Symptom:** The CLI exits with code 0 even though a step shows as `failed` in
the report. CI passes when it should fail.

**Cause:** This happens when an *expected* failure scenario passes (the step
failed as designed, so the scenario is `passed`). Unexpected failures always
produce exit code 1.

**Resolution:**
- Review the scenario's `expectedFailure` field. If a step is expected to fail,
  a failure is a pass.
- Use `--output json` to inspect the `status` field on each step individually.
- See [SCENARIOS.md](./SCENARIOS.md) for the `expectedFailure` schema.

---

### Concurrent run limit — 429 on `POST /runs`

**Symptom:** Starting a new scenario run returns `HTTP 429` immediately,
regardless of the global rate limit.

**Cause:** `RUN_RATE_LIMIT_MAX` (default 10 per window) caps how many scenario
runs can be started per IP per window, independently of `RATE_LIMIT_MAX`.

**Resolution:**
- Reduce parallel test runs or stagger them across the window.
- Increase `RUN_RATE_LIMIT_MAX` for high-throughput CI environments.
- See [RATE_LIMITING.md](./RATE_LIMITING.md) for configuration examples.

---

### `npm run check:tokens` exits with no hint about which file is missing

**Symptom:** `npm run check:tokens` fails with a generic error and no file name.

**Cause:** A design token file is missing or malformed, but the check script
does not name the file.

**Resolution:**
- Run `npm run check:tokens -- --verbose` if supported, or examine the
  `sorolink-frontend/tokens/` directory for missing or empty files.
- Compare against the reference in `sorolink-docs/ARCHITECTURE.md`.

---

### Interpreting Stellar error codes in run reports

Run reports carry two layers of error information. Both are safe to share:
SoroLink never echoes raw Horizon response bodies, and any account material
(`G…`/`S…` keys) is redacted before a report is stored or returned.

**1. Normalized SoroLink codes (`error.code`, `step.errorCode`)**

A stable, documented `STELLAR_*` code derived from the Horizon result codes.
Use these for assertions, CI gates, and dashboards — they do not change when
Horizon wording changes. Examples: `STELLAR_TRUSTLINE_NOT_FOUND`,
`STELLAR_INSUFFICIENT_BALANCE`, `STELLAR_BAD_SEQUENCE`,
`STELLAR_TRANSACTION_FAILED`. Non-Stellar failures use the fixed set
`ASSERTION_FAILED`, `RUN_TIMEOUT`, `STEP_TIMEOUT`, `RUNNER_AT_CAPACITY`,
`CIRCUIT_OPEN`, `FRIENDBOT_UNAVAILABLE`, `HORIZON_UNAVAILABLE`,
`NETWORK_UNAVAILABLE`, `RUN_CANCELLED`, `SERVER_SHUTDOWN`, `INTERNAL_ERROR`.

**2. Raw Stellar codes (`stellarTransactionCode`, `stellarOperationCodes`)**

The protocol-level codes exactly as Horizon returned them, kept for
protocol debugging: a transaction code such as `tx_failed`, `tx_bad_seq`,
`tx_insufficient_fee`, plus the per-operation codes such as `op_no_trust`,
`op_underfunded`, `op_line_full`, `op_no_destination`. When an operation code
is present it takes precedence over the transaction code, because `tx_failed`
only means "an operation failed".

**Common Testnet failures and safe next steps**

| Normalized code | Raw codes | Safe next step |
| --- | --- | --- |
| `STELLAR_TRUSTLINE_NOT_FOUND` | `tx_failed` + `op_no_trust` | Add a `createTrustline` step before the payment; see [SCENARIOS.md](./SCENARIOS.md). |
| `STELLAR_INSUFFICIENT_BALANCE` | `tx_failed` + `op_underfunded` | Fund the account via Friendbot or lower the amount; amounts stay decimal strings. |
| `STELLAR_TRUSTLINE_LIMIT_EXCEEDED` | `tx_failed` + `op_line_full` | Raise the trustline limit in the scenario, or reduce the payment amount. |
| `STELLAR_DESTINATION_NOT_FOUND` | `tx_failed` + `op_no_destination` | Fund the destination first, or send at least 1 XLM to create it. |
| `STELLAR_BAD_SEQUENCE` | `tx_bad_seq` | Do not reuse keys across concurrent runs; see the sequence conflict section above. |
| `STELLAR_INSUFFICIENT_FEE` | `tx_insufficient_fee` | Retry — Testnet surge pricing is transient. |
| `STELLAR_SOURCE_ACCOUNT_NOT_FOUND` | `tx_no_source_account` | Re-fund the account; after a Testnet reset see [TESTNET_RESET_RECOVERY.md](./TESTNET_RESET_RECOVERY.md). |

**Unknown upstream responses**

If Horizon returns a code SoroLink does not recognize (for example from a newer
protocol version), the report still contains only a bounded, sanitized value:
the normalized code falls back to `STELLAR_TRANSACTION_FAILED` (or
`INTERNAL_ERROR` for non-Stellar failures), raw codes are truncated to the
report schema limits, and no upstream message text, stack trace, or credential
is copied into the report. Treat such a run as a genuine failure and check the
[Stellar result code reference](https://developers.stellar.org/docs/data/horizon/api-reference/errors/result-codes/transactions)
for the raw code.

**Inspecting a report**

```bash
curl -s http://localhost:3000/runs/<run-id> | jq '.error, .steps[] | select(.status=="failed")'
```

Use synthetic run IDs and Testnet-only keys in examples; never paste secrets
into an issue or a report.
