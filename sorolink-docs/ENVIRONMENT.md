# Backend Environment Variables

Single reference for every environment variable read by `sorolink-backend`.
Parsing lives in [`sorolink-backend/src/config.ts`](../sorolink-backend/src/config.ts);
the sample file is [`sorolink-backend/.env.example`](../sorolink-backend/.env.example).

Legend: **secret** = never commit or log the value; **testnet-locked** = the
backend refuses to start unless the value targets the official Stellar Testnet
services.

## Server and logging

| Variable | Default | Bounds / accepted values | Notes |
|----------|---------|--------------------------|-------|
| `HOST` | `127.0.0.1` | any bind address | Loopback by default. |
| `PORT` | `3001` | integer `1`–`65535` | Invalid values fail startup. |
| `LOG_LEVEL` | `info` | any pino level string | Passed through to the logger. |

## Stellar Testnet services (testnet-locked)

| Variable | Default | Bounds / accepted values | Notes |
|----------|---------|--------------------------|-------|
| `STELLAR_HORIZON_URL` | `https://horizon-testnet.stellar.org` | HTTPS URL whose host contains `testnet` | **testnet-locked** — mainnet URLs are rejected at startup. |
| `STELLAR_FRIENDBOT_URL` | `https://friendbot.stellar.org` | HTTPS URL, must equal the official Friendbot URL | **testnet-locked** — any other value is rejected. |

## Run execution limits

| Variable | Default | Bounds | Notes |
|----------|---------|--------|-------|
| `RUN_TIMEOUT_MS` | `120000` | `1000`–`600000` | Whole-run timeout. |
| `STEP_TIMEOUT_MS` | `30000` | `500`–`120000` | Per-step timeout; must stay below `RUN_TIMEOUT_MS` in practice. |
| `MAX_CONCURRENT_RUNS` | `2` | `1`–`20` | Concurrent runs; excess requests get `RUNNER_AT_CAPACITY`. |
| `MAX_CONCURRENT_FRIENDBOT_REQUESTS` | `5` | `1`–`50` | In-flight Friendbot calls per run's `fund-accounts` step. |
| `METRICS_ENABLED` | `false` | `true` / `false` | Enables `GET /metrics`. |

## In-memory retention and rate limiting

| Variable | Default | Bounds | Notes |
|----------|---------|--------|-------|
| `MAX_STORED_RUNS` | `500` | `10`–`10000` | Hard cap on stored reports. |
| `RUN_RETENTION_MS` | `3600000` | `60000`–`86400000` | Terminal reports expire after this age. |
| `IDEMPOTENCY_RETENTION_MS` | `86400000` | `60000`–`2592000000` | How long completed idempotency records are retained. |
| `RATE_LIMIT_MAX` | `120` | `1`–`10000` | Requests per window per IP. |
| `RUN_RATE_LIMIT_MAX` | `10` | `1`–`1000` | Run-creation requests per window per IP. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | `1000`–`3600000` | Shared fixed window for both limits. |
| `BODY_LIMIT_BYTES` | `16384` | `1024`–`1048576` | Maximum request body size. |

## Persistence (PostgreSQL)

| Variable | Default | Bounds / accepted values | Notes |
|----------|---------|--------------------------|-------|
| `PERSISTENCE_MODE` | `disabled` | `disabled` / `published` | `published` requires `DATABASE_URL`. |
| `RUN_PERSISTENCE_ENABLED` | `false` | `true` / `false` | `true` requires `PERSISTENCE_MODE=published`. |
| `DATABASE_URL` | unset | PostgreSQL connection string | **secret**. Required when `PERSISTENCE_MODE=published`. |
| `DATABASE_MIGRATION_URL` | unset | PostgreSQL connection string | **secret**. Read only by `db:migrate`, `migrate:status`, and `db:reconcile`; never give it to the long-running web process. |
| `DATABASE_POOL_MAX` | `5` | `1`–`20` | Connection pool size. |
| `DATABASE_CONNECTION_TIMEOUT_MS` | `5000` | `500`–`30000` | Connection acquisition timeout. |
| `DATABASE_QUERY_TIMEOUT_MS` | `5000` | `100`–`30000` | Per-query timeout. |
| `DATABASE_IDLE_TIMEOUT_MS` | `10000` | `1000`–`60000` | Idle connection lifetime. |

## Scenarios, shutdown, and readiness

| Variable | Default | Bounds / accepted values | Notes |
|----------|---------|--------------------------|-------|
| `SCENARIO_DIRECTORY` | unset | filesystem path | Optional directory of extra bounded `.json`/`.yaml`/`.yml` Scenario Schema v1 files. |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | `30000` | `0`–`600000` | How long SIGTERM waits for active runs before cancelling them. |
| `HORIZON_CIRCUIT_COOLDOWN_MS` | `30000` | `1000`–`600000` | Cooldown before an open Horizon circuit allows a half-open probe. |
| `READINESS_TIMEOUT_MS` | `3000` | `100`–`30000` | Per-dependency timeout for `GET /ready` probes. |

## Test-only

| Variable | Default | Notes |
|----------|---------|-------|
| `RUN_STELLAR_SMOKE` | unset | Set to `1` to enable the live Testnet smoke test (`test/testnet-smoke.test.ts`). Not read by the server. |

## Interactions and failure modes

- `PERSISTENCE_MODE=published` without `DATABASE_URL` fails startup.
- `RUN_PERSISTENCE_ENABLED=true` with `PERSISTENCE_MODE=disabled` fails startup.
- `STELLAR_HORIZON_URL` must be HTTPS and contain `testnet`; `STELLAR_FRIENDBOT_URL`
  must be the official Friendbot URL. Both are **testnet-locked**.
- Every integer variable is validated against its bounds at startup; out-of-range
  or non-integer values throw and the process exits.
- Boolean variables accept only the literal strings `true` and `false`.

## Consistency check

`npm run check:env-docs` (in `sorolink-backend`) verifies that this document
lists exactly the variables parsed by `loadConfig` plus the documented
script/test-only variables, and that every documented default matches the
parser. Run it after changing `src/config.ts` or this file.
