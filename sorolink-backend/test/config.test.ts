import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("uses safe Testnet defaults", () => {
    const config = loadConfig({});
    expect(config.horizonUrl).toContain("testnet");
    expect(config.friendbotUrl).toBe("https://friendbot.stellar.org");
    expect(config.metricsEnabled).toBe(false);
  });

  it("enables metrics only for an explicit boolean setting", () => {
    expect(loadConfig({ METRICS_ENABLED: "true" }).metricsEnabled).toBe(true);
    expect(loadConfig({ METRICS_ENABLED: "false" }).metricsEnabled).toBe(false);
    expect(() => loadConfig({ METRICS_ENABLED: "yes" })).toThrow(/METRICS_ENABLED/);
  });

  it("trusts no proxies unless they are listed explicitly", () => {
    expect(loadConfig({})).not.toHaveProperty("trustedProxies");
    expect(loadConfig({ TRUSTED_PROXIES: " " })).not.toHaveProperty("trustedProxies");
    expect(loadConfig({ TRUSTED_PROXIES: "loopback, 10.0.0.0/8,203.0.113.7, fd00::/8" }).trustedProxies)
      .toEqual(["loopback", "10.0.0.0/8", "203.0.113.7", "fd00::/8"]);
  });

  it.each(["true", "*", "1", "proxy.internal", "10.0.0.0/33", "0.0.0.0/0", "::/0", "10.0.0.1,", "10.0.0.0/8/8"])("rejects the unsafe or malformed trusted proxy list %s", (value) => {
    expect(() => loadConfig({ TRUSTED_PROXIES: value })).toThrow(/TRUSTED_PROXIES/);
  });

  it("rejects a short export cursor secret", () => {
    expect(loadConfig({})).not.toHaveProperty("exportCursorSecret");
    expect(loadConfig({ EXPORT_CURSOR_SECRET: "x".repeat(32) }).exportCursorSecret).toBe("x".repeat(32));
    expect(() => loadConfig({ EXPORT_CURSOR_SECRET: "short" })).toThrow(/EXPORT_CURSOR_SECRET/);
  });

  it("rejects Mainnet configuration", () => {
    expect(() => loadConfig({ STELLAR_HORIZON_URL: "https://horizon.stellar.org" })).toThrow(/Testnet/);
  });

  it("rejects unsafe resource-limit configuration", () => {
    expect(() => loadConfig({ MAX_CONCURRENT_RUNS: "0" })).toThrow(/MAX_CONCURRENT_RUNS/);
    expect(() => loadConfig({ BODY_LIMIT_BYTES: "99999999" })).toThrow(/BODY_LIMIT_BYTES/);
  });

  it("bounds the Stellar request timeout", () => {
    expect(loadConfig({}).stellarRequestTimeoutMs).toBe(20_000);
    expect(loadConfig({ STELLAR_REQUEST_TIMEOUT_MS: "5000" }).stellarRequestTimeoutMs).toBe(5_000);
    expect(() => loadConfig({ STELLAR_REQUEST_TIMEOUT_MS: "0" })).toThrow(/STELLAR_REQUEST_TIMEOUT_MS/);
    expect(() => loadConfig({ STELLAR_REQUEST_TIMEOUT_MS: "30001" })).toThrow(/STELLAR_REQUEST_TIMEOUT_MS/);
  });

  it("keeps persistence explicitly disabled unless configured", () => {
    expect(loadConfig({}).persistenceMode).toBe("disabled");
    expect(loadConfig({}).runPersistenceEnabled).toBe(false);
    expect(() => loadConfig({ PERSISTENCE_MODE: "published" })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ PERSISTENCE_MODE: "automatic" })).toThrow(/PERSISTENCE_MODE/);
  });

  it("requires published PostgreSQL persistence to enable run history", () => {
    expect(loadConfig({
      PERSISTENCE_MODE: "published",
      DATABASE_URL: "postgres://localhost/sorolink",
      RUN_PERSISTENCE_ENABLED: "true",
    }).runPersistenceEnabled).toBe(true);
    expect(() => loadConfig({ RUN_PERSISTENCE_ENABLED: "true" })).toThrow(/PERSISTENCE_MODE=published/);
    expect(() => loadConfig({
      PERSISTENCE_MODE: "published",
      DATABASE_URL: "postgres://localhost/sorolink",
      RUN_PERSISTENCE_ENABLED: "yes",
    })).toThrow(/RUN_PERSISTENCE_ENABLED/);
  });
});
