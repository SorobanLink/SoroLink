import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  PUBLIC_ERROR_CODES,
  StepTimeoutError,
  createDatabasePoolExhaustedError,
  validateErrorCodeDocumentation,
  withTimeout,
} from "../src/errors.js";
import { buildOpenApiDocument } from "../src/openapi.js";

const here = dirname(fileURLToPath(import.meta.url));
const docsPath = resolve(here, "../../sorolink-docs/API.md");

describe("withTimeout", () => {
  it("fails a stalled step with a structured timeout", async () => {
    vi.useFakeTimers();
    const promise = withTimeout(
      new Promise<void>(() => undefined),
      100,
      () => new StepTimeoutError("send-xlm", 100),
    );
    const expectation = expect(promise).rejects.toMatchObject({
      report: { code: "STEP_TIMEOUT", failedStepId: "send-xlm", category: "timeout" },
    });
    await vi.advanceTimersByTimeAsync(100);
    await expectation;
    vi.useRealTimers();
  });
});

describe("public error code catalogue", () => {
  it("is the single source of truth for the OpenAPI document", () => {
    const openApi = buildOpenApiDocument();
    const documented = openApi.components?.schemas?.ErrorCode?.enum ?? [];

    expect([...documented].sort()).toEqual([...PUBLIC_ERROR_CODES].sort());
  });

  it("is the single source of truth for sorolink-docs/API.md", () => {
    const markdown = readFileSync(docsPath, "utf8");
    const result = validateErrorCodeDocumentation({
      codes: PUBLIC_ERROR_CODES,
      openApi: buildOpenApiDocument(),
      markdown,
    });

    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
  });

  it("reports every public code with the same HTTP status in OpenAPI and API.md", () => {
    const openApi = buildOpenApiDocument();
    const markdown = readFileSync(docsPath, "utf8");

    for (const entry of PUBLIC_ERROR_CODES) {
      const openApiStatus = openApi.components?.schemas?.ErrorCodeStatus?.properties?.[entry.code]?.enum?.[0];
      expect(openApiStatus, `OpenAPI status for ${entry.code}`).toBe(entry.status);

      const rowPattern = new RegExp(`\\|\\s*\`${entry.code}\`\\s*\\|\\s*${entry.status}\\s*\\|`);
      expect(rowPattern.test(markdown), `API.md row for ${entry.code}`).toBe(true);
    }
  });

  it("detects a code missing from the OpenAPI document", () => {
    const openApi = buildOpenApiDocument();
    const enumValues: string[] = openApi.components?.schemas?.ErrorCode?.enum ?? [];
    const mutated = {
      ...openApi,
      components: {
        ...openApi.components,
        schemas: {
          ...openApi.components?.schemas,
          ErrorCode: {
            ...openApi.components?.schemas?.ErrorCode,
            enum: enumValues.filter((code) => code !== PUBLIC_ERROR_CODES[0].code),
          },
        },
      },
    };

    const result = validateErrorCodeDocumentation({
      codes: PUBLIC_ERROR_CODES,
      openApi: mutated,
      markdown: readFileSync(docsPath, "utf8"),
    });

    expect(result.ok).toBe(false);
    expect(result.problems).toContainEqual(
      expect.objectContaining({ code: PUBLIC_ERROR_CODES[0].code, source: "openapi" }),
    );
  });

  it("detects a code missing from API.md", () => {
    const markdown = readFileSync(docsPath, "utf8");
    const missing = PUBLIC_ERROR_CODES[0].code;
    const mutated = markdown
      .split("\n")
      .filter((line) => !line.includes(`\`${missing}\``))
      .join("\n");

    const result = validateErrorCodeDocumentation({
      codes: PUBLIC_ERROR_CODES,
      openApi: buildOpenApiDocument(),
      markdown: mutated,
    });

    expect(result.ok).toBe(false);
    expect(result.problems).toContainEqual(
      expect.objectContaining({ code: missing, source: "markdown" }),
    );
  });

  it("detects a mismatched HTTP status in API.md", () => {
    const markdown = readFileSync(docsPath, "utf8");
    const entry = PUBLIC_ERROR_CODES[0];
    const wrongStatus = entry.status === 500 ? 503 : 500;
    const mutated = markdown.replace(
      new RegExp(`(\\|\\s*\`${entry.code}\`\\s*\\|\\s*)${entry.status}(\\s*\\|)`),
      `$1${wrongStatus}$2`,
    );

    const result = validateErrorCodeDocumentation({
      codes: PUBLIC_ERROR_CODES,
      openApi: buildOpenApiDocument(),
      markdown: mutated,
    });

    expect(result.ok).toBe(false);
    expect(result.problems).toContainEqual(
      expect.objectContaining({ code: entry.code, source: "markdown" }),
    );
  });
});

describe("createDatabasePoolExhaustedError", () => {
  it("produces a retryable SafeRunError without raw driver details", () => {
    const error = createDatabasePoolExhaustedError({
      cause: new Error("timeout exceeded when trying to connect to postgres://user:secret@db:5432/app"),
    });

    expect(error).toBeInstanceOf(Error);
    expect(error.report).toMatchObject({
      code: "DATABASE_POOL_EXHAUSTED",
      category: "service",
      retryable: true,
      status: 503,
    });

    const serialized = JSON.stringify({
      message: error.message,
      report: error.report,
      publicMessage: error.publicMessage,
    });

    expect(serialized).not.toContain("postgres://");
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("timeout exceeded when trying to connect");
  });
});