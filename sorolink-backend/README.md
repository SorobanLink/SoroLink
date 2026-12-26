# SoroLink Backend

The API and scenario runner for SoroLink, an open-source testing toolkit for
Stellar payments.

## Requirements

- Node.js 20 or newer
- Network access to Stellar Testnet for live runs
- PostgreSQL 13+ only when the optional published persistence mode is enabled

## Setup

```bash
npm install
copy .env.example .env
npm run dev
```

The API listens on `http://localhost:3001` by default.

## Commands

```bash
npm run dev        # start with file watching
npm run build      # compile TypeScript
npm test           # run unit/API tests
npm run typecheck  # check types without emitting files
npm run check      # typecheck and test
npm run bench:stores -- 833 20 # offline bounded-store latency benchmark
```

Benchmark methodology and local results are in [benchmarks/README.md](benchmarks/README.md).

The default runner limits each step to 30 seconds, each run to 120 seconds,
and concurrent execution to two runs. Request rates, in-memory retention, body
size, and concurrency are configurable through the bounded values documented in
`.env.example` and the full [environment variable reference](../sorolink-docs/ENVIRONMENT.md).

Each Horizon or Friendbot request is aborted after `STELLAR_REQUEST_TIMEOUT_MS`
(20 seconds by default). Horizon 429 and 503 responses are retried up to three
times within 30 seconds, waiting at least as long as a valid `Retry-After`
header asks. If that wait does not fit, the request fails instead of retrying
early.

`GET /ready` reports each dependency under `checks` with a `status` (`ready`,
`timeout`, `unavailable`, or `disabled`) and its `elapsedMs`.

Run reports are retained in memory for `RUN_RETENTION_MS` (one hour by default),
with a hard `MAX_STORED_RUNS` limit (500 by default). Expired terminal reports
are removed on access; when the store is full, the earliest-completed terminal
report is evicted before an active report. If all stored reports are active,
new runs are rejected with `RUNNER_AT_CAPACITY`. Run-creation requests have a
separate fixed-window per-IP limit (`RUN_RATE_LIMIT_MAX`, 10 by default); the
window is configured by `RATE_LIMIT_WINDOW_MS` (60 seconds by default).
Rate-limited responses return HTTP 429 and include `Retry-After`. Forwarding
headers are ignored unless the connecting proxy is listed in `TRUSTED_PROXIES`.

## Operational endpoints and deployment boundaries

These three endpoints have different audiences and must not be exposed the same
way. All examples below use synthetic hostnames and no credentials.

### `GET /health` — liveness

- Returns `200` with `{"status":"ok","network":"testnet"}`.
- Pure liveness: it performs **no** dependency I/O (no Horizon, no database).
- Exempt from rate limiting and from the graceful-shutdown gate, so it stays
  answerable while the process drains.
- Safe to expose to a load balancer or uptime monitor. It reveals only that the
  process is alive and Testnet-only.

### `GET /ready` — readiness

- Probes dependencies: `GET /fee_stats` against Horizon and, in persistence
  mode, `SELECT 1` against PostgreSQL. Each probe is bounded by
  `READINESS_TIMEOUT_MS` (3 s by default).
- Returns `200` with `{"status":"ready",...}` when Horizon is reachable and the
  database is not unavailable; otherwise `503` with
  `{"status":"unavailable",...}` and per-service status.
- Covered by the rate limiter and refused with `503 SERVER_SHUTTING_DOWN` while
  draining, so orchestrators stop routing new traffic to a draining instance.
- Expose only to the orchestrator or reverse proxy health checker, not to the
  public internet: it discloses dependency state.

### `GET /metrics` — opt-in process metrics

- Registered only when `METRICS_ENABLED=true` (default `false`); otherwise the
  route does not exist and returns `404`.
- Prometheus text format with process-local counters and gauges (active runs,
  terminal totals, rejected starts, duration summary, circuit-breaker state).
- Unauthenticated. Keep it on a private network or restrict it at the reverse
  proxy to trusted monitoring systems. Do not expose it publicly.
- Values reset on process restart and are not aggregated across replicas.

### Reverse-proxy exposure

```nginx
# Synthetic example: only /health is public; /ready and /metrics are internal.
location = /health  { proxy_pass http://backend:3001; }
location = /ready   { allow 10.0.0.0/8; deny all; proxy_pass http://backend:3001; }
location = /metrics { allow 10.0.0.0/8; deny all; proxy_pass http://backend:3001; }
```

Expected failure behavior: a `503` from `/ready` means the instance should be
removed from rotation until dependencies recover; a `404` from `/metrics` means
`METRICS_ENABLED` is not set; a `429` from `/ready` means the per-IP rate limit
was hit (health checks should use a dedicated internal source address).

## Troubleshooting Friendbot and Horizon outages

Failures fall into three layers, each with distinct evidence:

- **Friendbot** — `error.code: "FRIENDBOT_UNAVAILABLE"` on the `fundAccounts`
  step. The Testnet faucet timed out or refused funding.
- **Horizon** — `error.code: "HORIZON_UNAVAILABLE"` during account loading,
  transaction submission, or transaction lookup, after bounded retries.
- **Local configuration** — `INVALID_REQUEST`, `INVALID_SCENARIO`,
  `SCENARIO_NOT_FOUND`, or `NETWORK_UNAVAILABLE` before any network call:
  wrong `STELLAR_HORIZON_URL` / `STELLAR_FRIENDBOT_URL`, missing `.env`, or a
  bad scenario definition.

Safe status check (no secrets):

```bash
curl -s http://localhost:3001/health   # {"status":"ok","network":"testnet"}
curl -s http://localhost:3001/ready    # services.horizon: ready | unavailable
```

Retry a failed run at most twice with at least 60 seconds between attempts, and
check [Stellar status](https://status.stellar.org) before assuming a local
fault. Do not retry validation failures — fix the request first.

When asking for support, include the run ID, the `requestId` from the error
envelope or `run.failed` log line, the `error.code` and `failedStepId` from the
report, and the `/health` and `/ready` output. Never include `.env` contents,
secret keys, or `DATABASE_URL`. Full steps are in
[../sorolink-docs/TROUBLESHOOTING.md](../sorolink-docs/TROUBLESHOOTING.md).

## Initial endpoints

- `GET /health`
- `GET /ready`
- `GET /metrics` (opt-in; disabled by default)
- `GET /api/v1/scenarios`
- `GET /api/v1/scenarios/:scenarioId`
- `GET /api/v1/scenarios/:scenarioId/versions`
- `GET /api/v1/scenarios/:scenarioId/versions/:version`
- `GET /api/v1/scenarios/:scenarioId/versions/:version/export?format=json|yaml`
- `POST /api/v1/scenarios/validate`
- `POST /api/v1/runs`
- `POST /api/v1/runs/definitions`
- `GET /api/v1/runs/export?format=json|csv` (requires persistent run history; supports `status`, `includeCursor`, and `cursor`)
- `GET /api/v1/runs/:runId`
- `GET /api/v1/runs/:runId/report`
- `GET /openapi.json`

Start a live Testnet run:

```bash
curl -X POST http://localhost:3001/api/v1/runs \
  -H "content-type: application/json" \
  -d '{"scenarioId":"issued-asset-payment","inputs":{}}'
```

Run state is stored in memory by default and is lost when the process restarts.
To persist sanitized run reports in PostgreSQL, set
`PERSISTENCE_MODE=published`, configure `DATABASE_URL`, run the migrations, and
set `RUN_PERSISTENCE_ENABLED=true`. Run persistence defaults to disabled, and
the API report format remains unchanged. Generated Testnet secret keys and
account keys are never included in persisted reports.

Process-local aggregate execution metrics are available at `GET /metrics` only
when `METRICS_ENABLED=true`; the default is `false`. The endpoint reports active
runs, terminal totals, rejected starts, and aggregate duration. It also reports
call counts and total durations for three fixed upstream operation classes
(`friendbot_funding`, `horizon_read`, and `transaction_submission`) in
`sorolink_gateway_operation_duration_seconds`; each attempt is counted and retry
backoff is excluded. It is not
authenticated and exposes process-level operational data, so keep it on a
private network or restrict it at the reverse proxy to trusted monitoring
systems. Do not expose it publicly. Metrics reset when the process restarts and
are not shared between backend instances.

The backend logger emits structured `run.started`, `run.completed`, and
`run.failed` events for accepted scenario runs. Events include the run ID,
scenario ID and version, request ID, status, and duration; failures include
only a safe error code. Request bodies, generated secrets, transaction
envelopes, and raw upstream responses are not logged.

P2.0-P2.2 optionally persist only the published scenario catalogue. The default
`PERSISTENCE_MODE=disabled` preserves the P1 path. Published mode is fail-closed
and requires separately applied checksummed migrations and reconciled fixtures;
see `../sorolink-docs/PERSISTENCE.md`.

Bundled scenarios are declarative files in `scenarios/`. Set
`SCENARIO_DIRECTORY` to load additional bounded JSON/YAML definitions at startup,
or submit a definition directly to `/api/v1/runs/definitions`. Definitions are
validated before account generation or network access. See
`../sorolink-docs/SCENARIOS.md` and `/openapi.json` for Schema v1 and API details.
Run reports expose stable SoroLink `error.code` values for recognized Stellar
failures while retaining raw protocol codes in `stellarTransactionCode` and
`stellarOperationCodes`. When Horizon throttles a run, `error.code` is the
retryable `HORIZON_RATE_LIMITED` and the raw HTTP status is available only in
`error.horizonStatus`.

Run the opt-in live smoke test only when real Testnet access is intended:

macOS / Linux:

```bash
RUN_STELLAR_SMOKE=1 npm test -- test/testnet-smoke.test.ts
```

Windows PowerShell:

```powershell
$env:RUN_STELLAR_SMOKE="1"
npm test -- test/testnet-smoke.test.ts
Remove-Item Env:RUN_STELLAR_SMOKE
```

The same smoke test runs on a daily GitHub Actions schedule. Normal pull-request
tests remain deterministic and make no external network calls.

The smoke suite includes `payment-with-memo` version 2, which attaches a bounded
text memo and checks `transactionMemoEquals` against Horizon's confirmed
transaction. To run just this scenario, set `RUN_STELLAR_SMOKE=1` as above and use
`npm test -- test/testnet-smoke.test.ts -t payment-with-memo`.

## Deterministic backend tests

Regular CI tests must stay network-independent: no Horizon, Friendbot, or other
external calls. Live Testnet access is opt-in only (see the smoke test above).

Three seams keep tests deterministic:

- **Ledger gateway boundary** — `LedgerGateway` (`src/domain.ts`) is the only
  interface the runner uses to touch the ledger. `RunService` and `buildApp`
  accept any implementation, so tests pass a fake gateway instead of
  `StellarTestnetGateway` and never open a socket.
- **Fake clocks** — `StellarGatewayOptions.clock` (`src/stellar-gateway.ts`)
  injects `monotonicNow`/`isoNow` so step timing is exact; `RunService` takes a
  `now` function. Use `vi.useFakeTimers()` for timeouts and retention windows.
- **Mocked network responses** — `StellarGatewayOptions.fetch` and `sleep` let
  you stub Horizon/Friendbot HTTP responses and backoff delays without real
  waits or real network traffic.

Passing example (fake gateway, no network):

```ts
import { describe, it, expect } from "vitest";
import { RunService } from "./src/run-service.js";
import { InMemoryRunStore } from "./src/run-store.js";
import type { LedgerGateway } from "./src/domain.js";

const gateway: LedgerGateway = {
  async execute() {
    return {
      steps: [{ id: "step-1", type: "payment", status: "passed", message: "Done" }],
      assertions: [],
    };
  },
};

it("completes a run with a fake gateway", async () => {
  const service = new RunService(new InMemoryRunStore(), gateway, {
    maxConcurrentRuns: 1,
    runTimeoutMs: 1000,
    stepTimeoutMs: 500,
  });
  const run = await service.start(scenario, "request-1");
  expect(run.status).toBe("completed");
});
```

Expected-failure example (stubbed error, no network):

```ts
const failingGateway: LedgerGateway = {
  async execute() {
    throw new Error("simulated ledger failure");
  },
};

it("records a failed run when the gateway throws", async () => {
  const service = new RunService(new InMemoryRunStore(), failingGateway, {
    maxConcurrentRuns: 1,
    runTimeoutMs: 1000,
    stepTimeoutMs: 500,
  });
  const run = await service.start(scenario, "request-2");
  expect(run.status).toBe("failed");
});
```

Keep all fixtures synthetic: never commit real keys, `.env` files, or
credentials. See [../.github/CONTRIBUTING.md](../.github/CONTRIBUTING.md) for the
contribution workflow.

## Safety

The runner is locked to Stellar Testnet. Scenario Schema v1 accepts only
generated accounts, native/issued assets, `changeTrust`, and `payment`. It
rejects secret seeds, arbitrary transaction envelopes, URLs, scripts, raw XDR,
unknown properties, unresolved references, and definitions above its resource
budgets.
