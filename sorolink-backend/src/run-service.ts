import { randomUUID } from "node:crypto";
import type { LedgerGateway, RunError, RunReport, RunSummary, ValidatedScenario } from "./domain.js";
import type { RunListOptions, RunPage, RunStore } from "./run-store.js";
import { OptimisticConcurrencyError, RunAlreadyTerminalError, RunCapacityError, RunNotFoundError, RunTimeoutError, SafeRunError, ShutdownError, withTimeout } from "./errors.js";
import { isStableStellarErrorCode } from "./stellar-error-interpreter.js";

const emptySummary = (): RunSummary => ({
  stepsPassed: 0,
  stepsFailed: 0,
  assertionsPassed: 0,
  assertionsFailed: 0,
  totalDurationMs: 0,
});

const SAFE_RUN_ERROR_CODES = new Set([
  "ASSERTION_FAILED",
  "CIRCUIT_OPEN",
  "FRIENDBOT_UNAVAILABLE",
  "HORIZON_RATE_LIMITED",
  "HORIZON_UNAVAILABLE",
  "INTERNAL_ERROR",
  "NETWORK_UNAVAILABLE",
  "RUNNER_AT_CAPACITY",
  "RUN_CANCELLED",
  "RUN_TIMEOUT",
  "SERVER_SHUTDOWN",
  "STEP_TIMEOUT",
  "STELLAR_TRANSACTION_FAILED",
]);

export interface RunMetricsSnapshot {
  activeRuns: number;
  terminalRuns: { passed: number; failed: number; cancelled: number };
  rejectedStarts: { capacity: number; draining: number };
  runDuration: { count: number; totalMilliseconds: number };
}

export interface RunLifecycleLog {
  event: "run.started" | "run.completed" | "run.failed";
  runId: string;
  scenarioId: string;
  scenarioVersion: string;
  requestId?: string;
  status: RunReport["status"];
  durationMs: number;
  errorCode?: string;
}

export interface RunLifecycleLogger {
  info(fields: RunLifecycleLog): void;
}

export interface RunCapacitySnapshot {
  configuredMaxConcurrentRuns: number;
  activeRuns: number;
  draining: boolean;
}

/**
 * Outcome of a run finalization attempt.  When a concurrent writer has already
 * persisted a newer terminal state, the store rejects the stale write with an
 * OptimisticConcurrencyError; in that case we keep the newest persisted report
 * instead of overwriting it and surface it as a `conflict` result.
 */
export type RunFinalizationResult =
  | { outcome: "persisted"; report: RunReport }
  | { outcome: "conflict"; report: RunReport | undefined };

/**
 * Sanitized run status update emitted to status-stream subscribers.
 *
 * Only run status, summary counters, and step evidence are included. Generated
 * keys and raw upstream responses are never part of this payload.
 */
export interface RunStatusUpdate {
  runId: string;
  status: RunReport["status"];
  updatedAt: string;
  summary: RunSummary;
  steps: RunReport["steps"];
  error?: RunError;
}

export type RunStatusListener = (update: RunStatusUpdate) => void;

const TERMINAL_STATUSES: ReadonlySet<RunReport["status"]> = new Set(["passed", "failed", "cancelled"]);

function isTerminalStatus(status: RunReport["status"]): boolean {
  return TERMINAL_STATUSES.has(status);
}

function sanitizeStep(step: RunReport["steps"][number]): RunReport["steps"][number] {
  return {
    name: step.name,
    status: step.status,
    startedAt: step.startedAt,
    completedAt: step.completedAt,
    durationMs: step.durationMs,
    ...(step.error !== undefined && { error: sanitizeError(step.error) }),
  };
}

function sanitizeError(error: RunError): RunError {
  return {
    code: SAFE_RUN_ERROR_CODES.has(error.code) || isStableStellarErrorCode(error.code) ? error.code : "INTERNAL_ERROR",
    message: error.message,
    category: error.category,
    retryable: error.retryable,
  };
}

function sanitizeUpdate(run: RunReport): RunStatusUpdate {
  return {
    runId: run.id,
    status: run.status,
    updatedAt: run.completedAt ?? new Date().toISOString(),
    summary: { ...run.summary },
    steps: run.steps.map(sanitizeStep),
    ...(run.error !== undefined && { error: sanitizeError(run.error) }),
  };
}

export class RunService {
  #activeRuns = 0;
  #draining = false;
  readonly #activePromises = new Set<Promise<void>>();
  #passedRuns = 0;
  #failedRuns = 0;
  #cancelledRuns = 0;
  #capacityRejectedStarts = 0;
  #drainingRejectedStarts = 0;
  #runDurationCount = 0;
  #runDurationTotalMilliseconds = 0;
  /** AbortControllers keyed by run ID, present only while a run is active. */
  readonly #cancelControllers = new Map<string, AbortController>();
  /** Status-stream listeners keyed by run ID; removed once the run is terminal. */
  readonly #statusListeners = new Map<string, Set<RunStatusListener>>();

  constructor(
    private readonly store: RunStore,
    private readonly ledger: LedgerGateway,
    private readonly options: { maxConcurrentRuns: number; runTimeoutMs: number; stepTimeoutMs: number },
    private readonly now: () => number = Date.now,
    private readonly logger?: RunLifecycleLogger,
  ) {}

  /** True once drain() has been called; new starts are rejected after this point. */
  get draining(): boolean {
    return this.#draining;
  }

  getMetrics(): RunMetricsSnapshot {
    return {
      activeRuns: this.#activeRuns,
      terminalRuns: { passed: this.#passedRuns, failed: this.#failedRuns, cancelled: this.#cancelledRuns },
      rejectedStarts: { capacity: this.#capacityRejectedStarts, draining: this.#drainingRejectedStarts },
      runDuration: { count: this.#runDurationCount, totalMilliseconds: this.#runDurationTotalMilliseconds },
    };
  }

  /**
   * Effective run-capacity limits for readiness reporting.  Exposes only the
   * configured concurrency ceiling, the current active-run count and the
   * draining flag — never internal configuration or sensitive values.  Works
   * independently of whether metrics collection is enabled.
   */
  getCapacity(): RunCapacitySnapshot {
    return {
      configuredMaxConcurrentRuns: this.options.maxConcurrentRuns,
      activeRuns: this.#activeRuns,
      draining: this.#draining,
    };
  }

  /**
   * Signal that no new runs should be accepted, then wait for all active
   * executions to finish or be cancelled.  The caller controls the outer
   * deadline — call with a wrapping Promise.race / setTimeout as needed.
   */
  async drain(): Promise<void> {
    this.#draining = true;
    if (this.#activePromises.size > 0) {
      await Promise.allSettled([...this.#activePromises]);
    }
  }

  /**
   * Drain-timeout fallback: mark every still-active run cancelled with
   * SERVER_SHUTDOWN, abort its execution, and wait (bounded by `graceMs`)
   * for the executions to unwind so their final state is persisted.
   */
  async cancelActive(graceMs = 1_000): Promise<number> {
    this.#draining = true;
    const ids = [...this.#cancelControllers.keys()];
    const shutdown = new ShutdownError().report;
    await Promise.allSettled(ids.map(async (id) => {
      const run = await this.store.get(id);
      if (!run || run.status === "passed" || run.status === "failed" || run.status === "cancelled") return;
      try {
        await this.store.update(id, { status: "cancelled", completedAt: new Date(this.now()).toISOString(), error: structuredClone(shutdown) });
      } catch (error) {
        // A concurrent writer already finalized this run; keep the newest
        // persisted evidence rather than overwriting it with stale state.
        if (error instanceof OptimisticConcurrencyError) return;
        throw error;
      }
    }));
    for (const id of ids) this.#cancelControllers.get(id)?.abort(new ShutdownError());
    if (this.#activePromises.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); timer.unref?.(); });
      try { await Promise.race([Promise.allSettled([...this.#activePromises]), grace]); }
      finally { if (timer) clearTimeout(timer); }
    }
    return ids.length;
  }

  async start(scenario: ValidatedScenario, requestId?: string, options?: { tags?: string[] }): Promise<RunReport> {
    if (this.#draining) {
      this.#drainingRejectedStarts += 1;
      throw new RunCapacityError("The server is shutting down. No new runs are accepted.");
    }
    if (this.#activeRuns >= this.options.maxConcurrentRuns) {
      this.#capacityRejectedStarts += 1;
      throw new RunCapacityError();
    }
    this.#activeRuns += 1;
    let resolveExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      resolveExecution = resolve;
    });
    this.#activePromises.add(execution);
    execution.then(() => this.#activePromises.delete(execution));
    const run: RunReport = {
      id: randomUUID(),
      scenarioId: scenario.id,
      scenarioVersion: scenario.version,
      scenarioSchemaVersion: scenario.schemaVersion,
      scenarioContentHash: scenario.contentHash,
      network: "testnet",
      status: "requested",
      createdAt: new Date(this.now()).toISOString(),
      steps: [],
      assertions: [],
      summary: emptySummary(),
      ...(options?.tags !== undefined && { tags: options.tags }),
    };
    try {
      await this.store.create(run);
    } catch (error) {
      this.#activeRuns -= 1;
      if (error instanceof RunCapacityError) this.#capacityRejectedStarts += 1;
      resolveExecution();
      throw error;
    }
    const startedAt = this.now();
    this.logger?.info({
      event: "run.started",
      runId: run.id,
      scenarioId: scenario.id,
      scenarioVersion: scenario.version,
      ...(requestId !== undefined && { requestId }),
      status: run.status,
      durationMs: 0,
    });
    setImmediate(() => void this.execute(run.id, scenario, startedAt, requestId).then(resolveExecution, resolveExecution));
    return run;
  }

  get(id: string): Promise<RunReport | undefined> {
    return Promise.resolve(this.store.get(id));
  }

  /**
   * Subscribe to sanitized status updates for a single run.
   *
   * Returns an unsubscribe function. Listeners are automatically removed once
   * the run reaches a terminal status.
   */
  subscribe(id: string, listener: RunStatusListener): () => void {
    let listeners = this.#statusListeners.get(id);
    if (!listeners) {
      listeners = new Set();
      this.#statusListeners.set(id, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.#statusListeners.get(id);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.#statusListeners.delete(id);
    };
  }

  /** Emit a sanitized status update to all subscribers of the run. */
  #emitStatus(run: RunReport): void {
    const listeners = this.#statusListeners.get(run.id);
    if (!listeners || listeners.size === 0) return;
    const update = sanitizeUpdate(run);
    for (const listener of [...listeners]) {
      try {
        listener(update);
      } catch {
        // A failing subscriber must never break run execution.
      }
    }
    if (isTerminalStatus(run.status)) this.#statusListeners.delete(run.id);
  }

  /** Issue #41: one page of retained runs, newest first. */
  list(limit: number, offset: number, options?: RunListOptions): Promise<RunPage> {
    return Promise.resolve(this.store.list(limit, offset, options));
  }

  /**
   * Cancel an active run by ID.
   *
   * - If the run does not exist, throws RunNotFoundError → 404.
   * - If the run is already in a terminal state, throws RunAlreadyTerminalError → 409.
   * - Otherwise, marks the run cancelled in the store immediately and signals
   *   the in-flight AbortController so the runner stops after the current step.
   */
  async cancel(id: string): Promise<RunReport> {
    const run = await this.store.get(id);
    if (!run) throw new RunNotFoundError(id);
    const terminalStatuses: Array<typeof run.status> = ["passed", "failed", "cancelled"];
    if (terminalStatuses.includes(run.status)) throw new RunAlreadyTerminalError(id, run.status);

    // Mark cancelled in the store now so subsequent GETs reflect the cancellation
    // even before the in-flight execution has fully unwound.
    let cancelled: RunReport;
    try {
      cancelled = await this.store.update(id, {
        status: "cancelled",
        completedAt: new Date(this.now()).toISOString(),
        error: {
          code: "RUN_CANCELLED",
          message: "The run was cancelled by request.",
          category: "internal" as const,
          retryable: false,
        },
      });
    } catch (error) {
      if (error instanceof OptimisticConcurrencyError) {
        // Another writer finalized the run first; return the newest persisted
        // report instead of failing the cancellation request.
        const newest = await this.store.get(id);
        if (newest) return newest;
      }
      throw error;
    }

    // Signal the runner's AbortController if it's still active.
    this.#cancelControllers.get(id)?.abort();

    const completedAt = cancelled.completedAt ?? new Date(this.now()).toISOString();
    const totalDurationMs = Math.max(0, Date.parse(completedAt) - Date.parse(cancelled.createdAt));
    const steps = ensureStepsTiming(cancelled.steps, cancelled.createdAt, completedAt, totalDurationMs);
    if (steps !== cancelled.steps) {
      const updated = await this.store.update(id, {
        steps,
        summary: summarize(steps, cancelled.assertions, totalDurationMs),
      });
      this.#emitStatus(updated);
      return updated;
    }
    this.#emitStatus(cancelled);
    return cancelled;
  }

  async execute(id: string, scenario: ValidatedScenario, startedAt = this.now(), requestId?: string): Promise<void> {
    const controller = new AbortController();
    this.#cancelControllers.set(id, controller);
    let progressUpdates = Promise.resolve();
    let outcome: "passed" | "failed" | "cancelled" = "failed";
    let errorCode: string | undefined;
    try {
      const validating = await this.store.update(id, { status: "validating" });
      this.#emitStatus(validating);
      // If drain() was called between start() and this point, abort immediately.
      if (this.#draining) controller.abort();
      const running = await this.store.update(id, { status: "running" });
      this.#emitStatus(running);
      const execution = this.ledger.execute(scenario, {
        signal: controller.signal,
        stepTimeoutMs: this.options.stepTimeoutMs,
        ...(requestId !== undefined && { requestId }),
        onStep: (step) => {
          progressUpdates = progressUpdates.then(async () => {
            const current = await this.store.get(id);
            if (!current || current.status === "passed" || current.status === "failed" || current.status === "cancelled") return;
            const elapsedMs = Math.max(0, this.now() - startedAt);
            const steps = [...current.steps, ensureStepTiming(step, new Date(this.now()).toISOString(), elapsedMs)];
            const updated = await this.store.update(id, { steps, summary: summarize(steps, current.assertions, elapsedMs) });
            this.#emitStatus(updated);
          });
        },
        onAssertion: (assertion) => {
          progressUpdates = progressUpdates.then(async () => {
            const current = await this.store.get(id);
            if (!current || current.status === "passed" || current.status === "failed" || current.status === "cancelled") return;
            const assertions = [...current.assertions, assertion];
            const elapsedMs = Math.max(0, this.now() - startedAt);
            const updated = await this.store.update(id, { assertions, summary: summarize(current.steps, assertions, elapsedMs) });
            this.#emitStatus(updated);
          });
        },
      });
      execution.catch(() => {});
      const result = await withTimeout(
        execution,
        this.options.runTimeoutMs,
        () => new RunTimeoutError(this.options.runTimeoutMs),
        () => controller.abort(),
      );
      await progressUpdates;

      // Check if the run was cancelled while we were executing.
      const currentRun = await this.store.get(id);
      if (currentRun?.status === "cancelled") {
        outcome = "cancelled";
        return;
      }

      const completedAt = new Date(this.now()).toISOString();
      const totalDurationMs = Math.max(0, this.now() - startedAt);
      const steps = ensureStepsTiming(result.steps, new Date(startedAt).toISOString(), completedAt, totalDurationMs);
      const summary = summarize(steps, result.assertions, totalDurationMs);
      const passed = summary.stepsFailed === 0 && summary.assertionsFailed === 0;
      errorCode = passed ? undefined : "ASSERTION_FAILED";
      const finalization = await this.finalize(id, {
        status: passed ? "passed" : "failed",
        completedAt,
        steps,
        assertions: result.assertions,
        summary,
        ...(!passed && {
          error: {
            code: "ASSERTION_FAILED",
            message: "One or more checks failed.",
            category: "stellar" as const,
            retryable: false,
          },
        }),
      });
      if (finalization.outcome === "conflict") {
        // A concurrent writer persisted a terminal state first; keep that
        // newest evidence and reflect its status in our outcome counters.
        const persistedStatus = finalization.report?.status;
        outcome = persistedStatus === "passed" ? "passed" : persistedStatus === "cancelled" ? "cancelled" : "failed";
        return;
      }

      this.#emitStatus(terminal);
      outcome = passed ? "passed" : "failed";
    } catch (error) {
      await progressUpdates;

      // Check if a cancellation already set the terminal state.
      const currentRun = await this.store.get(id);
      if (currentRun?.status === "cancelled") {
        outcome = "cancelled";
        return;
      }

      const now = this.now();
      const steps = ensureStepsTiming(currentRun?.steps ?? [], new Date(startedAt).toISOString(), new Date(now).toISOString(), Math.max(0, now - startedAt));
      const assertions = currentRun?.assertions ?? [];
      const normalizedError = normalizeError(error);
      errorCode = SAFE_RUN_ERROR_CODES.has(normalizedError.code) || isStableStellarErrorCode(normalizedError.code)
        ? normalizedError.code
        : "INTERNAL_ERROR";
      const finalization = await this.finalize(id, {
        status: "failed",
        completedAt: new Date(now).toISOString(),
        steps,
        assertions,
        summary: summarize(steps, assertions, Math.max(0, now - startedAt)),
        error: normalizedError,
      });
      if (finalization.outcome === "conflict") {
        const persistedStatus = finalization.report?.status;
        outcome = persistedStatus === "passed" ? "passed" : persistedStatus === "cancelled" ? "cancelled" : "failed";
        return;
      }
      this.#emitStatus(failed);
    } finally {
      this.#cancelControllers.delete(id);
      this.#statusListeners.delete(id);
      controller.abort();
      this.#activeRuns -= 1;
      if (outcome === "passed") this.#passedRuns += 1;
      else if (outcome === "cancelled") this.#cancelledRuns += 1;
      else this.#failedRuns += 1;
      const durationMs = Math.max(0, this.now() - startedAt);
      this.#runDurationCount += 1;
      this.#runDurationTotalMilliseconds += durationMs;
      this.logger?.info({
        event: outcome === "passed" ? "run.completed" : "run.failed",
        runId: id,
        scenarioId: scenario.id,
        scenarioVersion: scenario.version,
        ...(requestId !== undefined && { requestId }),
        status: outcome,
        durationMs,
        ...(errorCode !== undefined && { errorCode }),
      });
    }
  }

  /**
   * Persist a terminal run state.  If a concurrent writer has already written
   * a newer version, the optimistic-concurrency check rejects this stale write;
   * we then re-read the newest persisted report and return it as a `conflict`
   * result so the caller can keep the newest evidence instead of surfacing an
   * opaque server error.
   */
  private async finalize(id: string, patch: Partial<RunReport>): Promise<RunFinalizationResult> {
    try {
      const report = await this.store.update(id, patch);
      return { outcome: "persisted", report };
    } catch (error) {
      if (error instanceof OptimisticConcurrencyError) {
        const newest = await this.store.get(id);
        return { outcome: "conflict", report: newest };
      }
      throw error;
    }
  }
}

function summarize(steps: RunReport["steps"], assertions: RunReport["assertions"], totalDurationMs: number): RunSummary {
  return {
    stepsPassed: steps.filter((step) => step.status === "passed").length,
    stepsFailed: steps.filter((step) => step.status === "failed").length,
    assertionsPassed: assertions.filter((item) => item.status === "passed").length,
    assertionsFailed: assertions.filter((item) => item.status === "failed").length,
    totalDurationMs,
  };
}

function ensureStepTiming<T extends RunReport["steps"][number]>(
  step: T,
  fallbackStartedAt: string,
  fallbackDurationMs: number,
): T {
  const startedAt = step.startedAt ?? fallbackStartedAt;
  const durationMs = step.durationMs ?? fallbackDurationMs;
  const completedAt = step.completedAt ?? (durationMs === 0
    ? startedAt
    : new Date(Date.parse(startedAt) + durationMs).toISOString());
  return { ...step, startedAt, completedAt, durationMs };
}

function ensureStepsTiming(
  steps: RunReport["steps"],
  fallbackStartedAt: string,
  fallbackCompletedAt: string,
  fallbackDurationMs: number,
): RunReport["steps"] {
  return steps.map((step) => {
    const normalized = ensureStepTiming(step, fallbackStartedAt, fallbackDurationMs);
    return {
      ...normalized,
      completedAt: normalized.completedAt ?? fallbackCompletedAt,
    };
  });
}

function normalizeError(error: unknown): RunError {
  if (error instanceof SafeRunError) return structuredClone(error.report);
  return {
    code: "INTERNAL_ERROR",
    message: "The scenario run failed unexpectedly. Sensitive internal details were removed.",
    category: "internal",
    retryable: false,
  };
}
