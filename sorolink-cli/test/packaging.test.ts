import { execFile, execFileSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const cliPath = resolve(__dirname, "../dist/cli.js");

describe("Packaging and distribution smoke tests (#58)", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "sorolink-pkg-test-"));
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("node dist/cli.js list --help works without tsx or typescript source imports", async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, "list", "--help"], {
      cwd: tempDir,
    });
    expect(stderr).toBe("");
    expect(stdout).toContain("sorolink - Stellar Testnet scenario testing toolkit");
    expect(stdout).toContain("init <file>");
    expect(stdout).toContain("--report-file");
    expect(stdout).toContain("--junit");
  });

  it("node dist/cli.js --version displays correct version", async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, "--version"], {
      cwd: tempDir,
    });
    expect(stderr).toBe("");
    expect(stdout.trim()).toBe("sorolink v0.1.0");
  });

  it("node dist/cli.js list resolves bundled scenarios from outside the source checkout", async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, "list"], {
      cwd: tempDir,
    });
    expect(stderr).toBe("");
    expect(stdout).toContain("Bundled Scenarios (11):");
    expect(stdout).toContain("xlm-payment");
    expect(stdout).toContain("basic-payment-with-checks");
  });

  it("node dist/cli.js list --output json returns valid JSON catalogue from outside checkout", async () => {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliPath, "list", "--output", "json"],
      { cwd: tempDir },
    );
    expect(stderr).toBe("");
    const parsed = JSON.parse(stdout);
    expect(Array.isArray(parsed.scenarios)).toBe(true);
    expect(parsed.scenarios.length).toBe(11);
    expect(parsed.scenarios.some((s: { id: string }) => s.id === "xlm-payment")).toBe(true);
  });

  it("node dist/cli.js validate works from outside checkout on local files", async () => {
    const scenarioPath = join(tempDir, "sample.json");
    await writeFile(
      scenarioPath,
      JSON.stringify({
        schemaVersion: 1,
        id: "sample-scenario",
        version: "1.0.0",
        name: "Sample Scenario",
        description: "A test scenario for packaging validation",
        network: "testnet",
        accounts: [{ id: "alice", generate: true, fund: true }],
        assets: [{ id: "xlm", type: "native" }],
        steps: [],
        assertions: [{ type: "accountExists", account: "alice" }],
      }),
      "utf-8",
    );

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliPath, "validate", scenarioPath],
      { cwd: tempDir },
    );
    expect(stderr).toBe("");
    expect(stdout).toContain("Scenario is valid");
    expect(stdout).toContain("sample-scenario");
  });

  it("npm pack contains only compiled dist files and excludes ts source and tests", () => {
    const tarball = execFileSync("npm", ["pack"], {
      cwd: resolve(__dirname, ".."),
      encoding: "utf-8",
    }).trim();
    try {
      const contents = execFileSync("tar", ["-tf", tarball], {
        cwd: resolve(__dirname, ".."),
        encoding: "utf-8",
      });
      expect(contents).toContain("package/dist/cli.js");
      expect(contents).not.toContain("package/src/cli.ts");
      expect(contents).not.toContain("package/test/cli.test.ts");
    } finally {
      try {
        unlinkSync(resolve(__dirname, "..", tarball));
      } catch {}
    }
  });

  it("packed tarball ships required files and dependency metadata", async () => {
    const cliRoot = resolve(__dirname, "..");
    const tarball = execFileSync("npm", ["pack"], { cwd: cliRoot, encoding: "utf-8" })
      .trim()
      .split("\n")
      .pop() as string;
    const tarballPath = resolve(cliRoot, tarball);
    try {
      const contents = execFileSync("tar", ["-tf", tarballPath], { encoding: "utf-8" });
      expect(contents).toContain("package/package.json");
      expect(contents).toContain("package/dist/cli.js");
      expect(contents).toContain("package/README.md");

      const extractDir = await mkdtemp(join(tmpdir(), "sorolink-pack-meta-"));
      try {
        execFileSync("tar", ["-xf", tarballPath, "-C", extractDir]);
        const manifest = JSON.parse(
          await readFile(join(extractDir, "package", "package.json"), "utf-8"),
        );
        expect(manifest.name).toBe("@sorolink/cli");
        expect(manifest.bin).toEqual({ sorolink: "./dist/cli.js" });
        expect(manifest.files).toEqual(["dist"]);
        expect(manifest.dependencies).toMatchObject({
          "@sorolink/backend": "file:../sorolink-backend",
          yaml: expect.any(String),
        });
        expect(manifest.devDependencies).toBeDefined();
      } finally {
        await rm(extractDir, { recursive: true, force: true });
      }
    } finally {
      try {
        unlinkSync(tarballPath);
      } catch {}
    }
  });

  it("installs the packed tarball into a temporary consumer project and runs --help and list", async () => {
    const cliRoot = resolve(__dirname, "..");
    const tarball = execFileSync("npm", ["pack"], { cwd: cliRoot, encoding: "utf-8" })
      .trim()
      .split("\n")
      .pop() as string;
    const tarballPath = resolve(cliRoot, tarball);
    const consumerDir = await mkdtemp(join(tmpdir(), "sorolink-consumer-"));
    try {
      await writeFile(
        join(consumerDir, "package.json"),
        JSON.stringify({ name: "sorolink-consumer", private: true, version: "1.0.0" }),
        "utf-8",
      );
      await execFileAsync(
        "npm",
        [
          "install",
          "--offline",
          "--no-audit",
          "--no-fund",
          "--ignore-scripts",
          tarballPath,
        ],
        { cwd: consumerDir },
      );

      const binPath = join(consumerDir, "node_modules", ".bin", "sorolink");
      const help = await execFileAsync(binPath, ["--help"], { cwd: consumerDir });
      expect(help.stderr).toBe("");
      expect(help.stdout).toContain("sorolink - Stellar Testnet scenario testing toolkit");

      const list = await execFileAsync(binPath, ["list"], { cwd: consumerDir });
      expect(list.stderr).toBe("");
      expect(list.stdout).toContain("Bundled Scenarios");
    } finally {
      await rm(consumerDir, { recursive: true, force: true });
      try {
        unlinkSync(tarballPath);
      } catch {}
    }
  });
});
