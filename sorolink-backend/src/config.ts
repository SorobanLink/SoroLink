import { isIP } from "node:net";

export interface AppConfig {
  host: string;
  port: number;
  logLevel: string;
  horizonUrl: string;
  friendbotUrl: string;
  runTimeoutMs: number;
  stepTimeoutMs: number;
  maxConcurrentRuns: number;
  metricsEnabled: boolean;
  /**
   * Issue #82: upper bound on how many Friendbot funding requests may be
   * in flight at once for a single run's "fund-accounts" step. Without
   * this, funding all of a scenario's accounts via Promise.all could burst
   * up to SCENARIO_LIMITS.accounts (10) concurrent requests per run.
   */
  maxConcurrentFriendbotRequests: number;
  maxStoredRuns: number;
  runRetentionMs: number;
  /**
   * Issue #235: how long persisted idempotency records (durable retry keys)
   * are retained before they may be pruned. Default 24 h (86_400_000 ms).
   * Records older than this no longer deduplicate requests; run reports are
   * unaffected by this setting.
   */
  idempotencyRetentionMs: number;
  rateLimitMax: number;
  runRateLimitMax: number;
  rateLimitWindowMs: number;
  bodyLimitBytes: number;
  scenarioDirectory?: string;
  persistenceMode: "disabled" | "published";
  runPersistenceEnabled: boolean;
  databaseUrl?: string;
  databasePoolMax: number;
  databaseConnectionTimeoutMs: number;
  databaseQueryTimeoutMs: number;
  databaseIdleTimeoutMs: number;
  /** How long SIGTERM waits for active runs before cancelling them. Default 30 s. */
  shutdownDrainTimeoutMs?: number;
  /** Cooldown before an open Horizon circuit allows a half-open probe. Default 30 s. */
  horizonCircuitCooldownMs?: number;
  /** Timeout for each individual Horizon or Friendbot request. Default 20 s. */
  stellarRequestTimeoutMs?: number;
  /** Timeout for each dependency probe performed by GET /ready. Default 3 s. */
  readinessTimeoutMs?: number;
  /**
   * Proxy addresses, CIDR ranges, or named ranges whose X-Forwarded-For header
   * may set the client address. Unset trusts no forwarding headers.
   */
  trustedProxies?: string[];
  /** HMAC key for run-export cursors. A random per-process key is used when unset. */
  exportCursorSecret?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number(env.PORT ?? "3001");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  const horizonUrl = env.STELLAR_HORIZON_URL ?? "https://horizon-testnet.stellar.org";
  const friendbotUrl = env.STELLAR_FRIENDBOT_URL ?? "https://friendbot.stellar.org";
  requireHttpsUrl("STELLAR_HORIZON_URL", horizonUrl);
  requireHttpsUrl("STELLAR_FRIENDBOT_URL", friendbotUrl);

  if (!horizonUrl.includes("testnet") || friendbotUrl !== "https://friendbot.stellar.org") {
    throw new Error("SoroLink MVP is locked to the official Stellar Testnet services");
  }

  const persistenceMode = env.PERSISTENCE_MODE ?? "disabled";
  if (persistenceMode !== "disabled" && persistenceMode !== "published") {
    throw new Error("PERSISTENCE_MODE must be disabled or published");
  }
  if (persistenceMode === "published" && !env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required when PERSISTENCE_MODE=published");
  }
  const runPersistenceEnabled = env.RUN_PERSISTENCE_ENABLED === "true";
  if (env.RUN_PERSISTENCE_ENABLED !== undefined && env.RUN_PERSISTENCE_ENABLED !== "true" && env.RUN_PERSISTENCE_ENABLED !== "false") {
    throw new Error("RUN_PERSISTENCE_ENABLED must be true or false");
  }
  if (runPersistenceEnabled && persistenceMode !== "published") {
    throw new Error("RUN_PERSISTENCE_ENABLED=true requires PERSISTENCE_MODE=published");
  }

  const trustedProxies = trustedProxiesEnv(env);
  const exportCursorSecret = env.EXPORT_CURSOR_SECRET;
  if (exportCursorSecret && exportCursorSecret.length < 32) {
    throw new Error("EXPORT_CURSOR_SECRET must be at least 32 characters");
  }

  return {
    host: env.HOST ?? "127.0.0.1",
    port,
    logLevel: env.LOG_LEVEL ?? "info",
    horizonUrl,
    friendbotUrl,
    runTimeoutMs: integerEnv(env, "RUN_TIMEOUT_MS", 120_000, 1_000, 600_000),
    stepTimeoutMs: integerEnv(env, "STEP_TIMEOUT_MS", 30_000, 500, 120_000),
    maxConcurrentRuns: integerEnv(env, "MAX_CONCURRENT_RUNS", 2, 1, 20),
    metricsEnabled: booleanEnv(env, "METRICS_ENABLED", false),
    maxConcurrentFriendbotRequests: integerEnv(env, "MAX_CONCURRENT_FRIENDBOT_REQUESTS", 5, 1, 50),
    maxStoredRuns: integerEnv(env, "MAX_STORED_RUNS", 500, 10, 10_000),
    runRetentionMs: integerEnv(env, "RUN_RETENTION_MS", 3_600_000, 60_000, 86_400_000),
    idempotencyRetentionMs: integerEnv(env, "IDEMPOTENCY_RETENTION_MS", 86_400_000, 60_000, 2_592_000_000),
    rateLimitMax: integerEnv(env, "RATE_LIMIT_MAX", 120, 1, 10_000),
    runRateLimitMax: integerEnv(env, "RUN_RATE_LIMIT_MAX", 10, 1, 1_000),
    rateLimitWindowMs: integerEnv(env, "RATE_LIMIT_WINDOW_MS", 60_000, 1_000, 3_600_000),
    bodyLimitBytes: integerEnv(env, "BODY_LIMIT_BYTES", 16_384, 1_024, 1_048_576),
    persistenceMode,
    runPersistenceEnabled,
    databasePoolMax: integerEnv(env, "DATABASE_POOL_MAX", 5, 1, 20),
    databaseConnectionTimeoutMs: integerEnv(env, "DATABASE_CONNECTION_TIMEOUT_MS", 5_000, 500, 30_000),
    databaseQueryTimeoutMs: integerEnv(env, "DATABASE_QUERY_TIMEOUT_MS", 5_000, 100, 30_000),
    databaseIdleTimeoutMs: integerEnv(env, "DATABASE_IDLE_TIMEOUT_MS", 10_000, 1_000, 60_000),
    shutdownDrainTimeoutMs: integerEnv(env, "SHUTDOWN_DRAIN_TIMEOUT_MS", 30_000, 0, 600_000),
    horizonCircuitCooldownMs: integerEnv(env, "HORIZON_CIRCUIT_COOLDOWN_MS", 30_000, 1_000, 600_000),
    stellarRequestTimeoutMs: integerEnv(env, "STELLAR_REQUEST_TIMEOUT_MS", 20_000, 500, 30_000),
    readinessTimeoutMs: integerEnv(env, "READINESS_TIMEOUT_MS", 3_000, 100, 30_000),
    ...(env.DATABASE_URL && { databaseUrl: env.DATABASE_URL }),
    ...(env.SCENARIO_DIRECTORY && { scenarioDirectory: env.SCENARIO_DIRECTORY }),
    ...(trustedProxies && { trustedProxies }),
    ...(exportCursorSecret && { exportCursorSecret }),
  };
}

/** Address ranges named by Fastify's proxy matcher. */
const NAMED_PROXY_RANGES = new Set(["loopback", "linklocal", "uniquelocal"]);

function trustedProxiesEnv(env: NodeJS.ProcessEnv): string[] | undefined {
  const value = env.TRUSTED_PROXIES?.trim();
  if (!value) return undefined;
  const entries = value.split(",").map((entry) => entry.trim());
  if (!entries.every(isProxyRange)) {
    throw new Error("TRUSTED_PROXIES must be a comma-separated list of IP addresses, CIDR ranges, loopback, linklocal, or uniquelocal");
  }
  return entries;
}

function isProxyRange(entry: string): boolean {
  if (NAMED_PROXY_RANGES.has(entry)) return true;
  const [address = "", prefix, ...rest] = entry.split("/");
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  // A /0 range would trust every peer, which makes forwarding headers spoofable.
  return /^[1-9][0-9]{0,2}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

function booleanEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function integerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const value = Number(env[name] ?? fallback);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function requireHttpsUrl(name: string, value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${name} must use HTTPS`);
  }
}
