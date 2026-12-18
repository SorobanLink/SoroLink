import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { PersistenceCoordinator } from "../src/persistence.js";
import { PostgresRunStore } from "../src/run-store.js";
import { createScenarioRegistry } from "../src/scenarios.js";

// Issue #32: the in-memory run store stays the default; PostgreSQL run history
// is only wired in when RUN_PERSISTENCE_ENABLED=true is set explicitly.
describe("PersistenceCoordinator run store selection", () => {
  const coordinators: PersistenceCoordinator[] = [];
  const create = (env: NodeJS.ProcessEnv) => {
    const coordinator = new PersistenceCoordinator(loadConfig(env), createScenarioRegistry());
    coordinators.push(coordinator);
    return coordinator;
  };

  afterEach(async () => {
    await Promise.all(coordinators.splice(0).map((coordinator) => coordinator.close()));
  });

  it("does not create a PostgreSQL run store by default", () => {
    expect(create({}).runStore).toBeUndefined();
  });

  it("keeps run reports in memory when only scenario persistence is enabled", () => {
    expect(create({ PERSISTENCE_MODE: "published", DATABASE_URL: "postgres://localhost/sorolink" }).runStore).toBeUndefined();
  });

  it("uses PostgresRunStore when RUN_PERSISTENCE_ENABLED=true", () => {
    const coordinator = create({
      PERSISTENCE_MODE: "published",
      DATABASE_URL: "postgres://localhost/sorolink",
      RUN_PERSISTENCE_ENABLED: "true",
    });
    expect(coordinator.runStore).toBeInstanceOf(PostgresRunStore);
  });
});

// Issue #249: catalogue integrity failures must fail closed at startup instead
// of silently serving a partial scenario list.
describe("PersistenceCoordinator catalogue integrity failures", () => {
  const tempDirs: string[] = [];
  const coordinators: PersistenceCoordinator[] = [];

  const createTempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "sorolink-catalogue-"));
    tempDirs.push(dir);
    return dir;
  };

  const createCoordinator = (env: NodeJS.ProcessEnv, registry = createScenarioRegistry()) => {
    const coordinator = new PersistenceCoordinator(loadConfig(env), registry);
    coordinators.push(coordinator);
    return coordinator;
  };

  afterEach(async () => {
    await Promise.all(coordinators.splice(0).map((coordinator) => coordinator.close()));
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const assertFailsClosed = async (coordinator: PersistenceCoordinator) => {
    await expect(coordinator.initialize()).rejects.toThrow();
    expect(coordinator.isReady()).toBe(false);
    await expect(coordinator.startRun({ scenarioId: "any-scenario" })).rejects.toThrow();
  };

  it("fails closed on duplicate scenario identifiers", async () => {
    const dir = createTempDir();
    const registry = createScenarioRegistry();
    const scenario = registry.list()[0];
    expect(scenario).toBeDefined();
    registry.register({ ...scenario });
    const coordinator = createCoordinator({ PERSISTENCE_MODE: "published", CATALOGUE_DIR: dir }, registry);
    await assertFailsClosed(coordinator);
  });

  it("fails closed on invalid version history", async () => {
    const dir = createTempDir();
    const registry = createScenarioRegistry();
    const scenario = registry.list()[0];
    expect(scenario).toBeDefined();
    registry.register({ ...scenario, version: "not-a-valid-version" });
    const coordinator = createCoordinator({ PERSISTENCE_MODE: "published", CATALOGUE_DIR: dir }, registry);
    await assertFailsClosed(coordinator);
  });

  it("fails closed on content-hash mismatch", async () => {
    const dir = createTempDir();
    const registry = createScenarioRegistry();
    const scenario = registry.list()[0];
    expect(scenario).toBeDefined();
    registry.register({ ...scenario, contentHash: "0".repeat(64) });
    const coordinator = createCoordinator({ PERSISTENCE_MODE: "published", CATALOGUE_DIR: dir }, registry);
    await assertFailsClosed(coordinator);
  });
});
