import { describe, expect, it } from "vitest";
import { Database, DatabasePoolExhaustedError, DatabaseUnavailableError } from "../src/database.js";
import type { AppConfig } from "../src/config.js";

describe("database outage handling", () => {
  it("classifies connection failures without exposing driver details", async () => {
    const database = new Database(config());
    try {
      await expect(database.readiness()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      await expect(database.readiness()).rejects.toMatchObject({ message: "Database operation unavailable" });
    } finally { await database.close(); }
  });
});

describe("database pool saturation handling", () => {
  it("reports a stable retryable error when connection acquisition times out", async () => {
    const adapter = new ControlledAdapter();
    adapter.failNextAcquire(new Error("timeout exceeded when trying to connect (pool max=1, host=db.internal)"));
    const database = new Database(config(), adapter);
    try {
      const error = await database.readiness().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DatabasePoolExhaustedError);
      expect(error).toMatchObject({
        code: "DATABASE_POOL_EXHAUSTED",
        statusCode: 503,
        retryable: true,
        message: "Database pool exhausted",
      });
      expect(JSON.stringify(error)).not.toContain("db.internal");
      expect(JSON.stringify(error)).not.toContain("pool max=1");
      expect(String((error as Error).message)).not.toContain("timeout exceeded");
    } finally { await database.close(); }
  });

  it("recovers after pool saturation clears", async () => {
    const adapter = new ControlledAdapter();
    adapter.failNextAcquire(new Error("timeout exceeded when trying to connect"));
    const database = new Database(config(), adapter);
    try {
      await expect(database.readiness()).rejects.toBeInstanceOf(DatabasePoolExhaustedError);
      await expect(database.readiness()).resolves.toBeUndefined();
    } finally { await database.close(); }
  });

  it("keeps raw driver details out of public logs", async () => {
    const adapter = new ControlledAdapter();
    adapter.failNextAcquire(new Error("timeout exceeded when trying to connect (password=secret)"));
    const logged: string[] = [];
    const database = new Database(config(), adapter, { log: (line: string) => logged.push(line) });
    try {
      await expect(database.readiness()).rejects.toBeInstanceOf(DatabasePoolExhaustedError);
      const output = logged.join("\n");
      expect(output).not.toContain("password=secret");
      expect(output).not.toContain("timeout exceeded");
    } finally { await database.close(); }
  });
});

class ControlledAdapter {
  private failures: Error[] = [];

  failNextAcquire(error: Error): void {
    this.failures.push(error);
  }

  async acquire(): Promise<{ query: (sql: string) => Promise<unknown[]>; release: () => void }> {
    const failure = this.failures.shift();
    if (failure) throw failure;
    return {
      query: async () => [{ ok: 1 }],
      release: () => {},
    };
  }

  async close(): Promise<void> {}
}

function config(): AppConfig {
  return {
    host: "127.0.0.1", port: 3001, logLevel: "silent", horizonUrl: "https://horizon-testnet.stellar.org", friendbotUrl: "https://friendbot.stellar.org",
    runTimeoutMs: 5_000, stepTimeoutMs: 1_000, maxConcurrentRuns: 2, metricsEnabled: false, maxConcurrentFriendbotRequests: 5, maxStoredRuns: 100, runRetentionMs: 60_000,
    runPersistenceEnabled: false,
    rateLimitMax: 100, runRateLimitMax: 50, rateLimitWindowMs: 60_000, bodyLimitBytes: 16_384,
    persistenceMode: "published", databaseUrl: "postgresql://invalid:invalid@127.0.0.1:1/sorolink",
    databasePoolMax: 1, databaseConnectionTimeoutMs: 500, databaseQueryTimeoutMs: 500, databaseIdleTimeoutMs: 1_000,
  };
}