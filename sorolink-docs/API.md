# SoroLink Backend API

## Conventions

- Base path: `/api/v1`
- Content type: `application/json`
- Identifiers: UUID strings
- Timestamps: UTC ISO 8601 strings
- Amounts: decimal strings, never floating-point JSON numbers
- MVP network: `testnet`

The backend publishes its machine-readable OpenAPI 3.1 document at
`GET /openapi.json`.

## Health

### `GET /health`

```json
{
  "status": "ok",
  "network": "testnet"
}
```

## Canonical scenario schema

### `GET /api/v1/schemas/scenario-v1.json`

Returns the canonical machine-readable JSON Schema for scenario definitions at schema version 1.
Served directly from the authoritative TypeScript definition with `Content-Type: application/json`.
Note that JSON Schema alone cannot express all semantic constraints (such as exactly one native asset, valid identifier references, Stellar signed 64-bit stroop limits, secret seed prohibitions, and 16 384 byte payload limit), which are enforced by the validator.

## List scenarios

### `GET /api/v1/scenarios`

Supports conditional GET via deterministic `ETag` and `Cache-Control: no-cache` headers.
When an `If-None-Match` header matches the current catalogue fingerprint, returns `304 Not Modified` with an empty body.

```json
{
  "items": [
    {
      "id": "issued-asset-payment",
      "version": 1,
      "name": "Issued asset payment",
      "description": "Issue a test asset and send it through a trustline."
    }
  ]
}
```

## Read a scenario

### `GET /api/v1/scenarios/{scenarioId}`

Returns the public scenario definition or `404` when it is unavailable.

## Read immutable published versions

- `GET /api/v1/scenarios/{scenarioId}/versions` lists bounded version history.
- `GET /api/v1/scenarios/{scenarioId}/versions/{version}` returns one exact version.
- `GET /api/v1/scenarios/{scenarioId}/versions/{version}/export?format=json|yaml`
  exports that version.

These read-only routes require explicitly enabled PostgreSQL published mode.
Public scenario create, update, archive, and delete routes remain disabled.

## Start a run

### `POST /api/v1/runs`

Request:

```json
{
  "scenarioId": "issued-asset-payment",
  "scenarioVersion": 1,
  "inputs": {}
}
```

- `scenarioVersion` (optional integer, >= 1): Selects an exact published scenario version. Omitting `scenarioVersion` executes the latest version from the active catalogue source. When run in disabled (bundled) mode, providing a version that mismatches the bundled version returns `409 SCENARIO_VERSION_MISMATCH`.
- `Idempotency-Key` (optional header, 1–128 chars): Deduplicates run creation within a 24-hour retention window. Sending the same key and identical request returns the existing run. Reusing the key with a different request returns `409 IDEMPOTENCY_CONFLICT`. If store capacity is reached, returns `503 IDEMPOTENCY_CAPACITY`.

Accepted response (`202`):

```json
{
  "id": "6e43bd3a-2278-4eaa-901e-f89d733d92e1",
  "status": "requested",
  "scenarioId": "issued-asset-payment",
  "scenarioVersion": 1,
  "createdAt": "2026-08-06T12:00:00.000Z"
}
```

Catalogued scenarios remain supported. To execute a validated client-supplied
Scenario Schema v1 definition, POST the raw JSON or YAML document to
`/api/v1/runs/definitions` using `application/json`, `application/yaml`, or
`text/yaml`. The `Idempotency-Key` header is also supported on this route. Validate without execution at `/api/v1/scenarios/validate`.

## Read a run

### `GET /api/v1/runs/{runId}`

```json
{
  "id": "6e43bd3a-2278-4eaa-901e-f89d733d92e1",
  "scenarioId": "issued-asset-payment",
  "scenarioVersion": 1,
  "scenarioSchemaVersion": 1,
  "scenarioContentHash": "sha256:...",
  "network": "testnet",
  "status": "passed",
  "createdAt": "2026-08-06T12:00:00.000Z",
  "completedAt": "2026-08-06T12:00:08.000Z",
  "steps": [],
  "assertions": [],
  "summary": {
    "stepsPassed": 4,
    "stepsFailed": 0,
    "assertionsPassed": 1,
    "assertionsFailed": 0
  }
}
```

## Download a report

### `GET /api/v1/runs/{runId}/report`

Returns the final sanitized report as a JSON attachment. An unfinished run
returns `409`.

## Export run history

### `GET /api/v1/runs/export?format=json|csv`

Streams all retained reports from persistent run history, oldest first. The
`format` query is optional and defaults to `json`. JSON is an array of complete
run reports. CSV has the columns `runId`, `scenarioId`, `status`, `createdAt`,
`completedAt`, and `durationMs`. Expired reports are omitted according to
`RUN_RETENTION_MS`. This endpoint requires `RUN_PERSISTENCE_ENABLED=true` with
`PERSISTENCE_MODE=published`; otherwise it returns `501 PERSISTENCE_REQUIRED`.
An unrecognised `format` value returns `400 INVALID_REQUEST`.

Response headers:

- `Content-Disposition: attachment; filename=sorolink-runs.<format>`
- `Content-Type: application/json; charset=utf-8` for `json`,
  `text/csv; charset=utf-8` for `csv`

#### JSON format (`format=json`)

The body is a JSON array of complete run reports, each conforming to the
`RunReport` schema published in `GET /openapi.json`
(`components.schemas.RunReport`, `$id` `https://sorolink.dev/schemas/run-report-v1.json`).
Required fields on every report: `id`, `scenarioId`, `scenarioVersion`,
`scenarioSchemaVersion`, `scenarioContentHash`, `network`, `status`,
`createdAt`, `steps`, `assertions`, `summary`. Amounts inside reports are
decimal strings, never JSON numbers.

```json
[
  {
    "id": "6e43bd3a-2278-4eaa-901e-f89d733d92e1",
    "scenarioId": "issued-asset-payment",
    "scenarioVersion": "1.0.0",
    "scenarioSchemaVersion": 1,
    "scenarioContentHash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    "network": "testnet",
    "status": "passed",
    "createdAt": "2026-08-06T12:00:00.000Z",
    "completedAt": "2026-08-06T12:00:08.000Z",
    "expiresAt": "2026-08-06T13:00:08.000Z",
    "steps": [],
    "assertions": [],
    "summary": {
      "stepsPassed": 4,
      "stepsFailed": 0,
      "assertionsPassed": 1,
      "assertionsFailed": 0,
      "totalDurationMs": 8000
    }
  }
]
```

#### CSV format (`format=csv`)

The first line is the header `runId,scenarioId,status,createdAt,completedAt,durationMs`
followed by `\r\n` (CRLF) line endings. Fields containing `"`, `,`, `\r`, or
`\n` are quoted with doubled inner quotes. `durationMs` is an integer number of
milliseconds; all other columns are strings.

```csv
runId,scenarioId,status,createdAt,completedAt,durationMs
6e43bd3a-2278-4eaa-901e-f89d733d92e1,issued-asset-payment,passed,2026-08-06T12:00:00.000Z,2026-08-06T12:00:08.000Z,8000
```

#### Pagination and streaming

The export is not paginated: there is no `limit`/`offset` and no `nextOffset`.
Rows are read from the store in bounded batches (500 rows per query) ordered by
`createdAt` ascending, then `runId` ascending, and are written to the response
as a stream, so the response begins before all rows are read. Use
`GET /api/v1/runs?limit=&offset=` for paginated reads instead.

#### Retention limits

- `RUN_RETENTION_MS` (default `3600000`, i.e. 1 hour; allowed range
  `60000`–`86400000`) bounds how long a terminal run is retained.
- Terminal runs whose `completedAt` is older than the retention window are
  omitted from the export; active runs (`requested`, `validating`, `running`)
  are always included.
- `expiresAt` on a report is a best-effort hint derived from `completedAt` plus
  `RUN_RETENTION_MS`. It is not a guarantee: the in-memory store may evict
  terminal runs earlier under capacity pressure, and no run state survives a
  process restart.

#### Fields that may be absent on active runs

Active runs (`status` of `requested`, `validating`, or `running`) are exported
too, and on those reports the following are absent:

- `completedAt` — only set once the run reaches a terminal state
  (`passed`, `failed`, `cancelled`). In CSV the `completedAt` column is empty.
- `expiresAt` — never present on active runs, since a terminal expiry would be
  misleading while the run is still in progress.
- `error` — only present when a run failed.
- `steps[].transactionHash` and `steps[].ledger` — only present once the step
  has submitted a transaction.
- `summary.totalDurationMs` — only meaningful once the run has completed.

| Query | Values | Effect |
| --- | --- | --- |
| `format` | `json` (default), `csv` | Output format. |
| `status` | `requested`, `validating`, `running`, `passed`, `failed`, `cancelled` | Export only runs with this status. Omit for every status. |
| `includeCursor` | `true`, `false` (default) | Add an `exportCursor` to every JSON item, or as a final CSV column. |
| `cursor` | An `exportCursor` value | Resume after the row that carried it. |

Unknown parameters or values return `400 INVALID_REQUEST`.

In CSV, a text cell that spreadsheet software could evaluate as a formula is
prefixed with an apostrophe (`'`). This covers text starting with `=`, `+`, `-`,
or `@`, with or without leading whitespace, and text starting with a tab or line
break. Timestamps, `durationMs`, and JSON exports are never prefixed.

#### Resuming an interrupted export

1. Request the export with `includeCursor=true`.
2. If the download is interrupted, discard any incomplete last row and take the
   `exportCursor` of the last complete one.
3. Repeat the request with `cursor=<exportCursor>` and the same `status`. Pass
   `includeCursor=true` again if the resumed download should also be resumable.

The resumed response contains only the rows after the cursor, and is a complete
JSON array or a CSV with its own header row. Rows are ordered by creation time
and then run ID, so already received rows are not repeated. Reports that expire
before the resumed request are omitted, and runs created since then are included.
The `status` filter uses each run's status when it is read.

Cursors are opaque and signed; do not construct or modify them. Each one expires
`RUN_RETENTION_MS` after it is issued. Set `EXPORT_CURSOR_SECRET` to keep
cursors valid across restarts and backend replicas; otherwise they work only in
the process that issued them.

- `400 INVALID_EXPORT_CURSOR`: the cursor is malformed, modified, signed with
  another key, or was issued for a different `status`.
- `410 EXPORT_CURSOR_EXPIRED`: restart the export without a cursor.

## Error envelope

```json
{
  "error": {
    "code": "SCENARIO_NOT_FOUND",
    "message": "The requested scenario is not available.",
    "requestId": "req_01J...",
    "details": []
  }
}
```

Errors must not expose secret keys, raw internal exceptions, or configuration.

## Public error codes

The table below is the authoritative list of public error codes and the HTTP
status returned for each. It is kept in sync with the runtime error catalogue
and the published OpenAPI document.

| Code | HTTP status |
| --- | --- |
| `INVALID_REQUEST` | 400 |
| `INVALID_SCENARIO` | 400 |
| `UNSUPPORTED_MEDIA_TYPE` | 415 |
| `SCENARIO_NOT_FOUND` | 404 |
| `SCENARIO_VERSION_NOT_FOUND` | 404 |
| `SCENARIO_VERSION_MISMATCH` | 409 |
| `RUN_NOT_FOUND` | 404 |
| `RUN_NOT_COMPLETE` | 409 |
| `IDEMPOTENCY_CONFLICT` | 409 |
| `IDEMPOTENCY_CAPACITY` | 503 |
| `OPTIMISTIC_CONCURRENCY_CONFLICT` | 409 |
| `RATE_LIMITED` | 429 |
| `NETWORK_UNAVAILABLE` | 503 |
| `HORIZON_UNAVAILABLE` | 503 |
| `HORIZON_RATE_LIMITED` | 429 |
| `FRIENDBOT_UNAVAILABLE` | 503 |
| `RUNNER_AT_CAPACITY` | 503 |
| `DATABASE_POOL_EXHAUSTED` | 503 |
| `PERSISTENCE_REQUIRED` | 501 |
| `SERVER_SHUTDOWN` | 503 |
| `STEP_TIMEOUT` | 504 |
| `RUN_TIMEOUT` | 504 |
| `TRANSACTION_FAILED` | 422 |
| `ASSERTION_FAILED` | 422 |
| `INVALID_EXPORT_CURSOR` | 400 |
| `EXPORT_CURSOR_EXPIRED` | 410 |
| `INTERNAL_ERROR` | 500 |

## Report field reference

The final sanitized report is the authoritative record of a completed run. This section explains each field using a complete annotated example.

### Terminal vs. active reports

- **Terminal reports** (status `passed` or `failed`) are complete and may be downloaded using `GET /api/v1/runs/{runId}/report`.
- **Active reports** (status `requested`, `validating`, or `running`) are not yet complete. Downloading an active report returns `409 CONFLICT` with message "run is not complete". Polling `GET /api/v1/runs/{runId}` returns the run metadata but not the downloadable report attachment.

### Report structure

```json
{
  "id": "48f2c1a3-7d22-4b1f-8c3e-9a5e2b1c4d0f",
  "scenarioId": "issued-asset-payment",
  "scenarioVersion": 1,
  "scenarioSchemaVersion": 1,
  "scenarioContentHash": "sha256:3e8f4a7c1b2d5f6e9a0c8d3e7f2a4b6c5d8e1f3a4b7c9d2e5f8a0c3e6f9b1d4",
  "network": "testnet",
  "status": "passed",
  "createdAt": "2026-10-20T14:32:15.000Z",
  "completedAt": "2026-10-20T14:32:23.000Z",
  "steps": [
    {
      "id": "create-trustline",
      "type": "changeTrust",
      "status": "passed",
      "transactionHash": "8d1a9c2f4e7b6a3d5c8e1f9a2b4d6e8f7c9a1b3d5e7f9a0c2d4e6f8a9b1c3d",
      "ledger": 899456,
      "stellarTransactionCode": "tx_success",
      "stellarOperationCodes": [],
      "message": "Account GXYZ... established trustline to TESTUSD issued by GABC...",
      "startedAt": "2026-10-20T14:32:16.000Z",
      "completedAt": "2026-10-20T14:32:18.000Z",
      "durationMs": 2150
    },
    {
      "id": "issue-asset",
      "type": "payment",
      "status": "passed",
      "transactionHash": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a",
      "ledger": 899457,
      "stellarTransactionCode": "tx_success",
      "stellarOperationCodes": [],
      "message": "Issuer GABC... paid 100.0000000 TESTUSD to customer GXYZ...",
      "startedAt": "2026-10-20T14:32:18.500Z",
      "completedAt": "2026-10-20T14:32:20.000Z",
      "durationMs": 1500
    }
  ],
  "assertions": [
    {
      "type": "balanceEquals",
      "status": "passed",
      "expected": "100.0000000",
      "actual": "100.0000000",
      "message": "Account GXYZ... holds exactly 100.0000000 TESTUSD"
    },
    {
      "type": "trustlineExists",
      "status": "passed",
      "expected": true,
      "actual": true,
      "message": "Account GXYZ... has an active trustline to TESTUSD issued by GABC..."
    },
    {
      "type": "stepSucceeded",
      "status": "passed",
      "expected": true,
      "actual": true,
      "message": "Step issue-asset succeeded"
    }
  ],
  "summary": {
    "stepsPassed": 2,
    "stepsFailed": 0,
    "assertionsPassed": 3,
    "assertionsFailed": 0
  }
}
```

### Field explanations

#### Provenance
- **id** (UUID): Unique identifier for this run. Use it to retrieve the run status or download this report.
- **scenarioId** (string): The scenario definition that was executed (e.g., `issued-asset-payment`).
- **scenarioVersion** (integer): The version of the scenario definition executed (e.g., `1`).
- **scenarioSchemaVersion** (integer): Always `1` in the current API.
- **scenarioContentHash** (string): SHA-256 digest of the scenario definition; used to detect changes to a scenario across runs.
- **network** (string): Always `testnet` in the current API.

#### Timeline
- **createdAt** (ISO-8601): When the run was requested.
- **completedAt** (ISO-8601, optional): When the run finished execution. Absent if the run is still active.

#### Run outcome
- **status** (string): One of `requested`, `validating`, `running`, `passed`, or `failed`.
  - `requested`: Run accepted but not yet started.
  - `validating`: Scenario definition is being validated.
  - `running`: Steps and assertions are executing.
  - `passed`: All assertions passed.
  - `failed`: One or more assertions failed, or an execution error occurred.

#### Steps (executed operations)
Each step in the `steps` array represents one submitted transaction:

- **id** (string): Step identifier from the scenario definition (e.g., `create-trustline`).
- **type** (string): Operation type (e.g., `changeTrust`, `payment`, `manageSellOffer`).
- **status** (string): `passed` if Stellar accepted the transaction, `failed` if rejected.
- **transactionHash** (string, optional): The transaction hash on Horizon. Present only if the transaction was submitted to the ledger.
- **ledger** (integer, optional): The ledger sequence number that included this transaction.
- **stellarTransactionCode** (string): The top-level response from Stellar (e.g., `tx_success`, `tx_failed`, `tx_too_late`).
- **stellarOperationCodes** (array): Per-operation result codes from Stellar. Empty if the transaction succeeded. Contains one or more codes if operations failed.
- **message** (string): Plain-English summary of the step result.
- **startedAt** (ISO-8601, optional): When this step execution began.
- **completedAt** (ISO-8601, optional): When this step execution finished.
- **durationMs** (integer, optional): Elapsed time in milliseconds, derived from a monotonic clock.

#### Assertions (test outcomes)
Each assertion in the `assertions` array represents a deterministic check evaluated after execution:

- **type** (string): Assertion type (e.g., `balanceEquals`, `stepSucceeded`, `stepFailedWith`).
- **status** (string): `passed` if the assertion matched, `failed` if it did not.
- **expected** (mixed): The expected value from the scenario definition. Type depends on the assertion (string for balances, boolean for existence checks, array of codes for `stepFailedWith`).
- **actual** (mixed): The observed value. May be `null` if the evidence could not be retrieved (e.g., a transaction lookup failed).
- **message** (string): Plain-English explanation of the assertion result.

#### Summary
- **stepsPassed** (integer): Count of steps with status `passed`.
- **stepsFailed** (integer): Count of steps with status `failed`.
- **assertionsPassed** (integer): Count of assertions with status `passed`.
- **assertionsFailed** (integer): Count of assertions with status `failed`.

#### Error (optional)
If the run status is `failed`, an `error` object may be present:

```json
{
  "code": "TRANSACTION_FAILED",
  "message": "Step 'submit-payment' failed with Stellar error tx_failed / op_underfunded",
  "category": "stellar",
  "retryable": true,
  "failedStepId": "submit-payment",
  "stellarTransactionCode": "tx_failed",
  "stellarOperationCodes": ["op_underfunded"]
}
```

- **code** (string): Machine-readable error identifier.
- **message** (string): Human-readable error explanation.
- **category** (string): Error category (`stellar`, `network`, `timeout`, `capacity`, `validation`, or `internal`).
- **retryable** (boolean): Whether retrying the run is likely to succeed.
- **failedStepId** (string, optional): The step ID that caused the error.
- **stellarTransactionCode** (string, optional): Stellar's transaction-level error code.
- **stellarOperationCodes** (array, optional): Stellar's per-operation error codes.
- **horizonStatus** (integer, optional): Raw Horizon HTTP status. Present only when `code` is `HORIZON_RATE_LIMITED`, which means Horizon throttled the run; wait before retrying.

### Decimal strings

All numeric amounts (balances, transaction values, fees) are represented as decimal strings, never as JSON numbers. This preserves precision and avoids floating-point rounding errors:

- ✓ Correct: `"amount": "100.0000000"`, `"expected": "25.5000001"`
- ✗ Incorrect: `"amount": 100, "expected": 25.5`

Decimal strings follow Stellar's stroop representation (at most 7 fractional digits).
