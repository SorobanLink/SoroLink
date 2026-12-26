import type { RunError } from "./domain.js";
import { HORIZON_THROTTLED_STATUS } from "./stellar-error-interpreter.js";

export class SafeRunError extends Error {
  constructor(readonly report: RunError) {
    super(report.message);
    this.name = "SafeRunError";
  }
}

const TESTNET_RETRY_SUGGESTION = "This may be a temporary Testnet issue. Try again.";

export interface PublicErrorCodeEntry {
  readonly code: string;
  readonly status: number;
}

/**
 * Authoritative catalogue of public API error codes and their HTTP status.
 * OpenAPI and API documentation must include every entry here.
 */
export const PUBLIC_ERROR_CODES: readonly PublicErrorCodeEntry[] = Object.freeze([
  Object.freeze({ code: "INVALID_REQUEST", status: 400 }),
  Object.freeze({ code: "INVALID_SCENARIO", status: 400 }),
  Object.freeze({ code: "SCENARIO_NOT_FOUND", status: 404 }),
  Object.freeze({ code: "RUN_NOT_FOUND", status: 404 }),
  Object.freeze({ code: "RUN_NOT_COMPLETE", status: 409 }),
  Object.freeze({ code: "NETWORK_UNAVAILABLE", status: 503 }),
  Object.freeze({ code: "FRIENDBOT_UNAVAILABLE", status: 503 }),
  Object.freeze({ code: "HORIZON_UNAVAILABLE", status: 503 }),
  Object.freeze({ code: "TRANSACTION_FAILED", status: 422 }),
  Object.freeze({ code: "ASSERTION_FAILED", status: 422 }),
  Object.freeze({ code: "RATE_LIMITED", status: 429 }),
  Object.freeze({ code: "SCENARIO_VERSION_NOT_FOUND", status: 404 }),
  Object.freeze({ code: "SCENARIO_VERSION_MISMATCH", status: 409 }),
  Object.freeze({ code: "IDEMPOTENCY_CONFLICT", status: 409 }),
  Object.freeze({ code: "IDEMPOTENCY_CAPACITY", status: 503 }),
  Object.freeze({ code: "RUNNER_AT_CAPACITY", status: 503 }),
  Object.freeze({ code: "STEP_TIMEOUT", status: 504 }),
  Object.freeze({ code: "RUN_TIMEOUT", status: 504 }),
  Object.freeze({ code: "OPTIMISTIC_CONCURRENCY_CONFLICT", status: 409 }),
  Object.freeze({ code: "SERVER_SHUTDOWN", status: 503 }),
  Object.freeze({ code: "PERSISTENCE_REQUIRED", status: 503 }),
  Object.freeze({ code: "UNSUPPORTED_MEDIA_TYPE", status: 415 }),
  Object.freeze({ code: "INTERNAL_ERROR", status: 500 }),
  Object.freeze({ code: "DATABASE_POOL_EXHAUSTED", status: 503 }),
]);

export function publicErrorStatus(code: string): number | undefined {
  return PUBLIC_ERROR_CODES.find((entry) => entry.code === code)?.status;
}

export function friendbotTimeoutError(failedStepId: string): SafeRunError {
  return new SafeRunError({
    code: "FRIENDBOT_UNAVAILABLE",
    message: `Friendbot did not respond in time. ${TESTNET_RETRY_SUGGESTION}`,
    category: "network",
    retryable: true,
    failedStepId,
  });
}

export function horizonTimeoutError(
  request: "transaction submission" | "account loading" | "transaction lookup",
  retries = 0,
): SafeRunError {
  const service = request === "transaction submission"
    ? "Horizon transaction submission"
    : request === "transaction lookup" ? "Horizon transaction lookup" : "Horizon account loading";
  // Issue #31: once bounded retries are exhausted, the final error states how
  // many retries were attempted so CI logs distinguish a one-off timeout from
  // a persistently slow Testnet.
  const outcome = retries > 0 ? `timed out and failed after ${retries} retries` : "timed out";
  return new SafeRunError({
    code: "HORIZON_UNAVAILABLE",
    message: `${service} ${outcome}. ${TESTNET_RETRY_SUGGESTION}`,
    category: "network",
    retryable: true,
  });
}

export class DatabasePoolExhaustedError extends SafeRunError {
  constructor() {
    super({
      code: "DATABASE_POOL_EXHAUSTED",
      message: "The service is temporarily unable to acquire a database connection. Try again later.",
      category: "capacity",
      retryable: true,
    });
    this.name = "DatabasePoolExhaustedError";
  }
}

/** Horizon throttled the request; the raw status is reported only in `horizonStatus`. */
export function horizonRateLimitedError(
  request: "transaction submission" | "account loading" | "transaction lookup" | "request",
  retries = 0,
): SafeRunError {
  const outcome = retries > 0 ? ` and failed after ${retries} retries` : "";
  return new SafeRunError({
    code: "HORIZON_RATE_LIMITED",
    message: `Horizon ${request} was rate limited${outcome}. Wait before running the scenario again.`,
    category: "network",
    retryable: true,
    horizonStatus: HORIZON_THROTTLED_STATUS,
  });
}

export class RunCapacityError extends SafeRunError {
  constructor(message = "The runner is at capacity. Try again later.") {
    super({ code: "RUNNER_AT_CAPACITY", message, category: "capacity", retryable: true });
    this.name = "RunCapacityError";
  }
}

export class StepTimeoutError extends SafeRunError {
  constructor(stepId: string, timeoutMs: number) {
    super({
      code: "STEP_TIMEOUT",
      message: `Step ${stepId} exceeded its ${timeoutMs}ms execution limit.`,
      category: "timeout",
      retryable: true,
      failedStepId: stepId,
    });
    this.name = "StepTimeoutError";
  }
}

export class RunTimeoutError extends SafeRunError {
  constructor(timeoutMs: number) {
    super({
      code: "RUN_TIMEOUT",
      message: `The run exceeded its ${timeoutMs}ms execution limit.`,
      category: "timeout",
      retryable: true,
    });
    this.name = "RunTimeoutError";
  }
}

export class OptimisticConcurrencyError extends SafeRunError {
  constructor(runId: string) {
    super({
      code: "OPTIMISTIC_CONCURRENCY_CONFLICT",
      message: `Run ${runId} was modified by another writer; the update was rejected.`,
      category: "internal",
      retryable: true,
    });
    this.name = "OptimisticConcurrencyError";
  }
}

export class ShutdownError extends SafeRunError {
  constructor() {
    super({
      code: "SERVER_SHUTDOWN",
      message: "The server is shutting down. The run was cancelled.",
      category: "internal",
      retryable: true,
    });
    this.name = "ShutdownError";
  }
}

export class RunAlreadyTerminalError extends Error {
  constructor(readonly runId: string, readonly status: string) {
    super(`Run ${runId} is already terminal with status ${status}.`);
    this.name = "RunAlreadyTerminalError";
  }
}

export class RunNotFoundError extends Error {
  constructor(readonly runId: string) {
    super(`Run ${runId} does not exist.`);
    this.name = "RunNotFoundError";
  }
}

export async function withTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error,
  onTimeout?: () => void,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(timeoutError());
      onTimeout?.();
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
