import { describe, expect, it, vi } from "vitest";
import {
  checkApiUrlConfig,
  checkNodeVersion,
  checkScenarioDirectory,
  formatDoctorReport,
  runDoctorChecks,
  runDoctorCommand,
} from "../src/cli.js";

describe("checkNodeVersion", () => {
  it("passes when the running major version meets the minimum", () => {
    const check = checkNodeVersion("v20.11.0", ">=20");
    expect(check.pass).toBe(true);
  });

  it("fails when the running major version is below the minimum", () => {
    const check = checkNodeVersion("v18.19.0", ">=20");
    expect(check.pass).toBe(false);
    expect(check.detail).toMatch(/does not satisfy/);
  });
});

describe("checkApiUrlConfig", () => {
  it("passes and does not require SOROLINK_API_URL to be set", () => {
    const check = checkApiUrlConfig({});
    expect(check.pass).toBe(true);
    expect(check.required).toBe(false);
  });

  it("passes when SOROLINK_API_URL is a valid URL and never prints its value", () => {
    const check = checkApiUrlConfig({ SOROLINK_API_URL: "https://secret-host.example:9999" });
    expect(check.pass).toBe(true);
    expect(check.detail).not.toContain("secret-host");
  });

  it("fails when SOROLINK_API_URL is set but not a valid URL", () => {
    const check = checkApiUrlConfig({ SOROLINK_API_URL: "not a url" });
    expect(check.pass).toBe(false);
  });
});

describe("checkScenarioDirectory", () => {
  it("passes when the directory is readable", async () => {
    const readDir = vi.fn(async () => ["a.yaml"]);
    const check = await checkScenarioDirectory("./scenarios", readDir);
    expect(check.pass).toBe(true);
  });

  it("fails when the directory cannot be read", async () => {
    const readDir = vi.fn(async () => {
      throw new Error("ENOENT: no such file or directory");
    });
    const check = await checkScenarioDirectory("./missing", readDir);
    expect(check.pass).toBe(false);
    expect(check.detail).toMatch(/ENOENT/);
  });
});

describe("runDoctorChecks / runDoctorCommand", () => {
  const healthyFetch = vi.fn(async () => ({ ok: true, status: 200 }) as unknown as Response) as unknown as typeof fetch;
  const unhealthyFetch = vi.fn(async () => ({ ok: false, status: 503 }) as unknown as Response) as unknown as typeof fetch;

  it("returns exit code 0 when every required check passes", async () => {
    const readDir = vi.fn(async () => ["a.yaml"]);
    const code = await runDoctorCommand(
      {
        env: {},
        nodeVersion: "v20.11.0",
        scenariosDir: "./scenarios",
        readDir,
        connectivity: { fetchImpl: healthyFetch },
      },
      vi.fn(),
    );
    expect(code).toBe(0);
  });

  it("returns a nonzero exit code when a required check fails", async () => {
    const readDir = vi.fn(async () => ["a.yaml"]);
    const code = await runDoctorCommand(
      {
        env: {},
        nodeVersion: "v18.0.0",
        scenariosDir: "./scenarios",
        readDir,
        connectivity: { fetchImpl: healthyFetch },
      },
      vi.fn(),
    );
    expect(code).toBe(1);
  });

  it("fails when the backend is unreachable", async () => {
    const readDir = vi.fn(async () => ["a.yaml"]);
    const checks = await runDoctorChecks({
      env: {},
      nodeVersion: "v20.11.0",
      scenariosDir: "./scenarios",
      readDir,
      connectivity: { fetchImpl: unhealthyFetch },
    });
    const backendCheck = checks.find((c) => c.name === "backend-health");
    expect(backendCheck?.pass).toBe(false);
  });

  it("formats a readable multi-line report", () => {
    const report = formatDoctorReport([
      { name: "node-version", pass: true, required: true, detail: "ok" },
      { name: "api-url-config", pass: false, required: true, detail: "bad" },
    ]);
    expect(report).toContain("PASS  node-version");
    expect(report).toContain("FAIL  api-url-config");
  });
});
