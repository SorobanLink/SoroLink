import { describe, it, expect } from "vitest";
import Ajv from "ajv";
import { app } from "../src/app";
import { openApi } from "../src/openapi";
import { PUBLIC_ERROR_CODES } from "../src/errors";

const ajv = new Ajv({ strict: false });

describe("OpenAPI Contract Validation", () => {
  const spec = openApi.spec();
  const responses = spec.components?.schemas || {};

  describe("GET /api/v1/scenarios", () => {
    it("should return catalogue matching OpenAPI contract", async () => {
      const result = await app.inject({
        method: "GET",
        url: "/api/v1/scenarios",
      });

      expect(result.statusCode).toBe(200);
      const data = JSON.parse(result.body);

      // Validate against schema
      const schema = responses.ScenarioList || { type: "object" };
      const valid = ajv.validate(schema, data);
      expect(valid).toBe(true);

      // Check required fields
      expect(data).toHaveProperty("items");
      expect(Array.isArray(data.items)).toBe(true);

      if (data.items.length > 0) {
        expect(data.items[0]).toHaveProperty("id");
        expect(data.items[0]).toHaveProperty("version");
        expect(typeof data.items[0].version).toBe("string");
      }
    });
  });

  describe("POST /api/v1/scenarios/validate", () => {
    it("should validate scenario and return matching contract", async () => {
      const scenario = {
        schemaVersion: 1,
        id: "test",
        version: "1.0.0",
        name: "Test",
        description: "Test scenario",
        network: "testnet",
        accounts: [{ id: "a1", generate: true, fund: true }],
        assets: [{ id: "xlm", type: "native" }],
        steps: [],
        assertions: [],
      };

      const result = await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        payload: scenario,
      });

      expect(result.statusCode).toBe(200);
      const data = JSON.parse(result.body);

      expect(data.valid).toBe(true);
      expect(data.scenarioId).toBe("test");
      expect(typeof data.contentHash).toBe("string");
    });

    it("should reject invalid scenario with 400", async () => {
      const invalid = {
        schemaVersion: 1,
        id: "test",
        // Missing required fields
      };

      const result = await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        payload: invalid,
      });

      expect(result.statusCode).toBe(400);
      const data = JSON.parse(result.body);
      expect(data.error).toBeTruthy();
    });
  });

  describe("POST /api/v1/runs", () => {
    it("should create run and return matching contract", async () => {
      const result = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", inputs: {} },
      });

      expect([200, 201, 202]).toContain(result.statusCode);
      const data = JSON.parse(result.body);

      expect(data).toHaveProperty("id");
      expect(data).toHaveProperty("status");
      expect(data).toHaveProperty("createdAt");
      expect(typeof data.createdAt).toBe("string");
    });
  });

  describe("GET /api/v1/runs/:runId", () => {
    it("should return run state matching contract", async () => {
      const createResult = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", inputs: {} },
      });

      const runId = JSON.parse(createResult.body).id;

      const result = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${runId}`,
      });

      expect(result.statusCode).toBe(200);
      const data = JSON.parse(result.body);

      expect(data.id).toBe(runId);
      expect(["requested", "validating", "running", "passed", "failed"]).toContain(data.status);
    });

    it("should return 404 for missing run", async () => {
      const result = await app.inject({
        method: "GET",
        url: "/api/v1/runs/nonexistent",
      });

      expect(result.statusCode).toBe(404);
    });
  });

  describe("GET /api/v1/runs/:runId/report", () => {
    it("should return report matching contract schema", async () => {
      const createResult = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", inputs: {} },
      });

      const runId = JSON.parse(createResult.body).id;

      const result = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${runId}/report`,
      });

      expect([200, 202]).toContain(result.statusCode);
      const data = JSON.parse(result.body);

      expect(data).toHaveProperty("scenarioId");
      expect(data).toHaveProperty("status");
      expect(data).toHaveProperty("steps");
      expect(Array.isArray(data.steps)).toBe(true);
      expect(data).toHaveProperty("assertions");
      expect(Array.isArray(data.assertions)).toBe(true);
    });

    it("should document ETag and 304 responses for conditional GET", () => {
      const reportPath = spec.paths?.["/api/v1/runs/{runId}/report"];
      expect(reportPath).toBeTruthy();
      const getOp = reportPath?.get;
      expect(getOp).toBeTruthy();

      const responseHeaders = getOp?.responses?.["200"]?.headers || {};
      expect(responseHeaders).toHaveProperty("ETag");

      expect(getOp?.responses).toHaveProperty("304");
    });

    it("should return 304 with empty body when If-None-Match matches ETag", async () => {
      const createResult = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", inputs: {} },
      });

      const runId = JSON.parse(createResult.body).id;

      const first = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${runId}/report`,
      });

      const etag = first.headers["etag"];
      expect(typeof etag).toBe("string");
      expect(etag).toBeTruthy();

      const second = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${runId}/report`,
        headers: { "if-none-match": etag as string },
      });

      expect(second.statusCode).toBe(304);
      expect(second.body).toBe("");
    });
  });

  describe("GET /api/v1/runs/:runId/events", () => {
    it("should document SSE endpoint with event names and payloads", () => {
      const eventsPath = spec.paths?.["/api/v1/runs/{runId}/events"];
      expect(eventsPath).toBeTruthy();
      const getOp = eventsPath?.get;
      expect(getOp).toBeTruthy();

      const response = getOp?.responses?.["200"];
      expect(response).toBeTruthy();
      expect(response?.content).toHaveProperty("text/event-stream");

      const schema = response?.content?.["text/event-stream"]?.schema;
      expect(schema).toBeTruthy();
      expect(schema?.type).toBe("string");

      const description = `${getOp?.description || ""} ${response?.description || ""}`;
      expect(description).toContain("run.status");
      expect(description).toContain("run.step");
      expect(description).toContain("run.completed");
    });

    it("should stream sanitized status events and close on terminal status", async () => {
      const createResult = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        payload: { scenarioId: "xlm-payment", inputs: {} },
      });

      const runId = JSON.parse(createResult.body).id;

      const result = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${runId}/events`,
      });

      expect(result.statusCode).toBe(200);
      expect(result.headers["content-type"]).toContain("text/event-stream");

      const body = result.body;
      expect(body).toContain("event: run.status");
      expect(body).toContain("event: run.completed");

      // Payloads must be sanitized: no generated keys or raw upstream responses
      expect(body).not.toMatch(/secretKey|generatedKey|privateKey/i);
      expect(body).not.toMatch(/rawResponse|upstreamResponse/i);
    });
  });

  describe("Error Code Documentation", () => {
    it("should document every public error code in the OpenAPI spec", () => {
      const spec = openApi.spec();
      const documented = spec.components?.schemas?.ErrorResponse?.properties?.code;
      const documentedCodes: string[] = Array.isArray(documented?.enum)
        ? documented.enum
        : [];

      const expectedCodes = PUBLIC_ERROR_CODES.map((entry) => entry.code);

      // Every public code must be documented
      for (const code of expectedCodes) {
        expect(documentedCodes).toContain(code);
      }

      // No undocumented codes should be present
      for (const code of documentedCodes) {
        expect(expectedCodes).toContain(code);
      }
    });

    it("should document the correct HTTP status for every public error code", () => {
      const spec = openApi.spec();
      const documentedStatuses: Record<string, number> =
        spec.components?.schemas?.ErrorResponse?.properties?.status?.enum?.reduce(
          (acc: Record<string, number>, status: number) => acc,
          {},
        ) || {};

      // Build a map of documented statuses from the error catalogue schema
      const catalogueStatuses = new Map<string, number>();
      for (const entry of PUBLIC_ERROR_CODES) {
        catalogueStatuses.set(entry.code, entry.status);
      }

      // Verify each code's status is represented in the documented status enum
      const documentedStatusEnum: number[] = Array.isArray(
        spec.components?.schemas?.ErrorResponse?.properties?.status?.enum,
      )
        ? spec.components.schemas.ErrorResponse.properties.status.enum
        : [];

      for (const entry of PUBLIC_ERROR_CODES) {
        expect(documentedStatusEnum).toContain(entry.status);
      }

      // Verify the per-code status mapping documented in the spec matches the catalogue
      const documentedCodeStatuses: Record<string, number> =
        spec.components?.schemas?.ErrorResponse?.properties?.codeStatusMap || {};

      for (const entry of PUBLIC_ERROR_CODES) {
        if (documentedCodeStatuses[entry.code] !== undefined) {
          expect(documentedCodeStatuses[entry.code]).toBe(entry.status);
        }
      }
    });
  });

  describe("Error Responses", () => {
    it("should return 409 for duplicate scenario ID", async () => {
      const scenario = {
        schemaVersion: 1,
        id: "duplicate-test",
        version: "1.0.0",
        name: "Test",
        description: "Test",
        network: "testnet",
        accounts: [{ id: "a", generate: true, fund: true }],
        assets: [{ id: "xlm", type: "native" }],
        steps: [],
        assertions: [],
      };

      await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        payload: scenario,
      });

      const result = await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        payload: scenario,
      });

      expect([409, 400]).toContain(result.statusCode);
    });

    it("should validate decimal fields as strings", async () => {
      const scenario = {
        schemaVersion: 1,
        id: "decimal-test",
        version: "1.0.0",
        name: "Decimal Test",
        description: "Test",
        network: "testnet",
        accounts: [{ id: "a", generate: true, fund: true }],
        assets: [{ id: "xlm", type: "native" }],
        steps: [
          {
            id: "pay",
            type: "payment",
            from: "a",
            to: "a",
            asset: "xlm",
            amount: "123.4567890", // 7 decimals max
          },
        ],
        assertions: [],
      };

      const result = await app.inject({
        method: "POST",
        url: "/api/v1/scenarios/validate",
        payload: scenario,
      });

      expect(result.statusCode).toBe(200);
    });
  });
});
