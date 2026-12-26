import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  serializeValidatedScenario,
  parseSuiteManifest,
  SuiteManifestError,
  MAX_SUITE_TIMEOUT_MS,
  runSuite,
  writeSuiteReport,
  SuiteReportPathError,
} from "../src/cli.js";
import type { ValidatedScenario } from "@sorolink/backend/src/domain.js";

const scenario = {
  schemaVersion: 1,
  id: "xlm-payment",
  version: "1.0.0",
  name: "XLM Payment",
  description: "Send XLM between accounts",
  network: "testnet",
  accounts: [{ id: "alice", generate: true, fund: true }],
  assets: [{ id: "xlm", type: "native" }],
  steps: [],
  assertions: [],
  contentHash: "sha256:test",
} satisfies ValidatedScenario;

describe("#296 serializeValidatedScenario", () => {
  it("serializes to JSON without the content hash", () => {
    const out = serializeValidatedScenario(scenario, "json");
    const parsed = JSON.parse(out);
    expect(parsed.id).toBe("xlm-payment");
    expect(parsed).not.toHaveProperty("contentHash");
  });

  it("serializes to YAML without the content hash, round-tripping the definition", () => {
    const out = serializeValidatedScenario(scenario, "yaml");
    const parsed = parseYaml(out);
    expect(parsed.id).toBe("xlm-payment");
    expect(parsed.accounts).toEqual(scenario.accounts);
    expect(parsed).not.toHaveProperty("contentHash");
  });

  it("keeps JSON and YAML semantically equivalent (round-trip)", () => {
    const json = JSON.parse(serializeValidatedScenario(scenario, "json"));
    const yaml = parseYaml(serializeValidatedScenario(scenario, "yaml"));
    expect(yaml).toEqual(json);
  });
});

describe("#294 parseSuiteManifest", () => {
  it("accepts entries with and without a timeout", () => {
    const entries = parseSuiteManifest([{ scenarioId: "a" }, { scenarioId: "b", timeoutMs: 5000 }]);
    expect(entries).toEqual([{ scenarioId: "a" }, { scenarioId: "b", timeoutMs: 5000 }]);
  });

  it("rejects a non-array manifest", () => {
    expect(() => parseSuiteManifest({})).toThrow(SuiteManifestError);
  });

  it("rejects an empty manifest", () => {
    expect(() => parseSuiteManifest([])).toThrow(SuiteManifestError);
  });

  it("rejects an entry missing scenarioId", () => {
    expect(() => parseSuiteManifest([{ timeoutMs: 1000 }])).toThrow(SuiteManifestError);
  });

  it("rejects a timeout exceeding the documented maximum", () => {
    expect(() => parseSuiteManifest([{ scenarioId: "a", timeoutMs: MAX_SUITE_TIMEOUT_MS + 1 }])).toThrow(SuiteManifestError);
  });

  it("rejects a non-integer or zero timeout", () => {
    expect(() => parseSuiteManifest([{ scenarioId: "a", timeoutMs: 0 }])).toThrow(SuiteManifestError);
    expect(() => parseSuiteManifest([{ scenarioId: "a", timeoutMs: 1.5 }])).toThrow(SuiteManifestError);
  });
});

describe("#293 runSuite fail-fast mode", () => {
  it("continues through the whole suite by default even after a failure", async () => {
    const execute = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(undefined);
    const result = await runSuite([{ scenarioId: "a" }, { scenarioId: "b" }], execute);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("failed");
    expect(result.ran).toBe(2);
    expect(result.results[0]).toMatchObject({ scenarioId: "a", status: "failed" });
    expect(result.results[1]).toMatchObject({ scenarioId: "b", status: "passed" });
  });

  it("stops scheduling after the first non-passing result with failFast", async () => {
    const execute = vi.fn().mockRejectedValueOnce(new Error("boom"));
    const result = await runSuite([{ scenarioId: "a" }, { scenarioId: "b" }], execute, { failFast: true });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.ran).toBe(1);
    expect(result.total).toBe(2);
    expect(result.status).toBe("failed");
  });

  it("reports an all-passing suite as passed", async () => {
    const execute = vi.fn().mockResolvedValue(undefined);
    const result = await runSuite([{ scenarioId: "a" }, { scenarioId: "b" }], execute);
    expect(result.status).toBe("passed");
    expect(result.results.every((r) => r.status === "passed")).toBe(true);
  });

  it("treats an expected-failure scenario the same as any other non-passing result (no special-casing)", async () => {
    const execute = vi.fn().mockRejectedValueOnce(Object.assign(new Error("expected failure"), { expected: true }));
    const result = await runSuite([{ scenarioId: "missing-trustline" }], execute, { failFast: true });
    expect(result.results[0]).toMatchObject({ status: "failed", message: "expected failure" });
  });
});

describe("#294 runSuite per-scenario timeout", () => {
  it("reports a timeout distinctly from an execution failure", async () => {
    const execute = vi.fn().mockImplementation((_id: string, opts: { signal: AbortSignal }) => {
      return new Promise<void>((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    const result = await runSuite([{ scenarioId: "slow", timeoutMs: 20 }], execute);
    expect(result.results[0]).toMatchObject({ scenarioId: "slow", status: "timeout" });
    expect(result.results[0].message).toContain("20ms");
  });

  it("does not time out a scenario that completes before its deadline", async () => {
    const execute = vi.fn().mockResolvedValue(undefined);
    const result = await runSuite([{ scenarioId: "fast", timeoutMs: 10_000 }], execute);
    expect(result.results[0]).toMatchObject({ status: "passed" });
  });

  it("clears its timer so a completed run does not leak a pending timeout", async () => {
    vi.useFakeTimers();
    try {
      const execute = vi.fn().mockResolvedValue(undefined);
      const resultPromise = runSuite([{ scenarioId: "fast", timeoutMs: 10_000 }], execute);
      await vi.runAllTimersAsync();
      const result = await resultPromise;
      expect(result.results[0].status).toBe("passed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("#295 writeSuiteReport", () => {
  let dir: string;

  async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    dir = await mkdtemp(join(tmpdir(), "sorolink-suite-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("writes a report file with a deterministic, safe filename", async () => {
    await withTempDir(async (outputDir) => {
      const path = await writeSuiteReport(outputDir, "xlm-payment", { status: "passed" });
      expect(path).toBe(join(outputDir, "xlm-payment.json"));
      const contents = JSON.parse(await readFile(path, "utf8"));
      expect(contents).toEqual({ status: "passed" });
    });
  });

  it("creates the output directory if it doesn't exist", async () => {
    await withTempDir(async (outputDir) => {
      const nested = join(outputDir, "nested", "reports");
      const path = await writeSuiteReport(nested, "a", { status: "passed" });
      await expect(access(path)).resolves.toBeUndefined();
    });
  });

  it("handles repeated scenario IDs across a suite without colliding unexpectedly", async () => {
    await withTempDir(async (outputDir) => {
      await writeSuiteReport(outputDir, "dup", { run: 1 });
      await expect(writeSuiteReport(outputDir, "dup", { run: 2 })).rejects.toThrow(SuiteReportPathError);
    });
  });

  it("allows an explicit overwrite", async () => {
    await withTempDir(async (outputDir) => {
      await writeSuiteReport(outputDir, "dup", { run: 1 });
      const path = await writeSuiteReport(outputDir, "dup", { run: 2 }, { allowOverwrite: true });
      const contents = JSON.parse(await readFile(path, "utf8"));
      expect(contents).toEqual({ run: 2 });
    });
  });

  it("sanitizes a scenario id attempting path traversal instead of escaping the output directory", async () => {
    await withTempDir(async (outputDir) => {
      const path = await writeSuiteReport(outputDir, "../../etc/passwd", { status: "passed" });
      expect(path.startsWith(outputDir)).toBe(true);
    });
  });

  it("surfaces a filesystem error (e.g. output path is a file, not a directory) clearly", async () => {
    await withTempDir(async (parentDir) => {
      const notADirectory = join(parentDir, "blocker");
      await writeFile(notADirectory, "x");
      await expect(writeSuiteReport(notADirectory, "a", {})).rejects.toThrow();
    });
  });
});
