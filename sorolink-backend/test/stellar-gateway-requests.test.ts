import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ValidatedScenario } from "../src/domain.js";
import { parseRetryAfter, StellarTestnetGateway, type StellarGatewayOptions } from "../src/stellar-gateway.js";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const PUBLIC_KEY = "GA2C5RFPE6GCKMY3US5PAB6UZLKIGAHWKXX2GJRZB2USWJY3CDTDNO5D";

const scenario: ValidatedScenario = {
  schemaVersion: 1,
  id: "horizon-requests",
  version: "1.0.0",
  name: "Horizon requests",
  description: "Exercises Horizon request bounds",
  network: "testnet",
  contentHash: "sha256:requests",
  accounts: [{ id: "alice", generate: true, fund: false }],
  assets: [{ id: "xlm", type: "native" }],
  steps: [],
  assertions: [{ type: "accountExists", account: "alice" }],
};

function accountResponse(url: string): Response {
  const accountId = new URL(url).pathname.split("/").at(-1);
  return Response.json({ id: accountId, account_id: accountId, sequence: "1", balances: [] });
}

function errorResponse(status: number, retryAfter?: string): Response {
  return Response.json({ status, title: "Error" }, { status, headers: retryAfter === undefined ? {} : { "retry-after": retryAfter } });
}

/** A request that never answers, but rejects when its signal aborts. */
function stalled(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
}

/** Let mocked responses be read without moving the fake clock. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
}

async function advance(ms: number): Promise<void> {
  await settle();
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

function createGateway(options: StellarGatewayOptions = {}) {
  return new StellarTestnetGateway("https://horizon.example", "https://friendbot.example", {
    ...options,
    horizonRetry: { random: () => 0.5, ...options.horizonRetry },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("parseRetryAfter (issue #242)", () => {
  it.each([
    ["0", 0],
    ["7", 7_000],
    [" 7 ", 7_000],
    ["Thu, 01 Jan 2026 00:00:05 GMT", 5_000],
    ["Wed, 31 Dec 2025 23:59:00 GMT", 0],
  ])("accepts %j", (value, expected) => {
    expect(parseRetryAfter(value, NOW)).toBe(expected);
  });

  it.each([null, undefined, "", "-1", "1.5", "1e3", "soon", "99999999999", "2026-01-01T00:00:05Z", "Thu, 99 Jan 2026 00:00:05 GMT"])("ignores %j", (value) => {
    expect(parseRetryAfter(value, NOW)).toBeUndefined();
  });
});

describe("Horizon Retry-After (issue #242)", () => {
  it.each([429, 503])("waits as long as an HTTP %i response asks", async (status) => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(errorResponse(status, "7"))
      .mockImplementation(async (url) => accountResponse(String(url)));
    const execution = createGateway().execute(scenario);

    await advance(6_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(1);

    expect((await execution).assertions[0]).toMatchObject({ type: "accountExists", status: "passed" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("honors the header on a non-JSON 503 from a proxy", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("<html>unavailable</html>", { status: 503, headers: { "retry-after": "3" } }))
      .mockImplementation(async (url) => accountResponse(String(url)));
    const sleep = vi.fn(async (_ms: number) => {});

    await createGateway({ sleep }).execute(scenario);

    expect(sleep).toHaveBeenCalledExactlyOnceWith(3_000);
  });

  it.each(["soon", "-5", "0"])("keeps the normal backoff for %j", async (retryAfter) => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(errorResponse(429, retryAfter))
      .mockImplementation(async (url) => accountResponse(String(url)));
    const sleep = vi.fn(async (_ms: number) => {});

    await createGateway({ sleep }).execute(scenario);

    expect(sleep).toHaveBeenCalledExactlyOnceWith(1_000);
  });

  it("stops instead of retrying early when the wait exceeds the retry budget", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => errorResponse(429, "3600"));
    const sleep = vi.fn(async (_ms: number) => {});

    await expect(createGateway({ sleep }).execute(scenario)).rejects.toMatchObject({
      report: { code: "HORIZON_UNAVAILABLE", category: "network", retryable: true },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("keeps the total number of attempts bounded", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => errorResponse(503, "1"));
    const sleep = vi.fn(async (_ms: number) => {});

    await expect(createGateway({ sleep, horizonRetry: { maxRetries: 2 } }).execute(scenario)).rejects.toMatchObject({
      report: { code: "HORIZON_UNAVAILABLE", message: expect.stringContaining("failed after 2 retries") },
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry a non-retryable response that carries the header", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => errorResponse(400, "1"));
    const sleep = vi.fn(async (_ms: number) => {});

    await expect(createGateway({ sleep }).execute(scenario)).rejects.toMatchObject({ name: "SafeRunError" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("Stellar request timeouts (issue #245)", () => {
  it("aborts a stalled Horizon request and reports a safe error", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => stalled(init));
    const outcome = createGateway({ requestTimeoutMs: 1_000, horizonRetry: { maxRetries: 0 } })
      .execute(scenario).catch((error: unknown) => error);

    await advance(999);
    expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(false);
    await advance(1);

    expect(await outcome).toMatchObject({
      report: {
        code: "HORIZON_UNAVAILABLE",
        message: "Horizon account loading timed out. This may be a temporary Testnet issue. Try again.",
        category: "network",
        retryable: true,
      },
    });
    expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it("ignores a Horizon response that arrives after its timeout", async () => {
    let respondLate!: (response: Response) => void;
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => new Promise((resolve) => { respondLate = resolve; }))
      .mockImplementation(async (url) => accountResponse(String(url)));
    const execution = createGateway({ requestTimeoutMs: 1_000 }).execute(scenario);

    await advance(1_000);
    respondLate(errorResponse(404));
    await advance(1_000);

    expect((await execution).assertions[0]).toMatchObject({ status: "passed" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("limits the last attempt to what is left of the retry budget", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => stalled(init));
    let settled = false;
    const outcome = createGateway({ requestTimeoutMs: 1_000, horizonRetry: { baseDelayMs: 100, maxElapsedMs: 1_500 } })
      .execute(scenario).catch((error: unknown) => error).finally(() => { settled = true; });

    await advance(1_000);
    await advance(499);
    expect(settled).toBe(false);
    await advance(1);

    expect(await outcome).toMatchObject({ report: { code: "HORIZON_UNAVAILABLE" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("aborts the request and stops retrying once the step times out", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => stalled(init));
    const outcome = createGateway({ requestTimeoutMs: 1_000 })
      .execute(scenario, { stepTimeoutMs: 500 }).catch((error: unknown) => error);

    await advance(500);
    expect(await outcome).toMatchObject({ report: { code: "STEP_TIMEOUT" } });
    expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true);

    await advance(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts stalled Friendbot requests and reports a safe error", async () => {
    const fetchMock = vi.fn<typeof fetch>((_url, init) => stalled(init));
    const outcome = createGateway({ fetch: fetchMock, sleep: async () => {}, requestTimeoutMs: 1_000, friendbotRetry: { maxAttempts: 2 } })
      .fundAccount(PUBLIC_KEY).catch((error: unknown) => error);

    await advance(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advance(1_000);

    expect(await outcome).toMatchObject({ report: { code: "FRIENDBOT_UNAVAILABLE", category: "network", retryable: true } });
    expect(fetchMock.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
  });

  it("ignores a Friendbot response that arrives after its timeout", async () => {
    let respondLate!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>(() => new Promise((resolve) => { respondLate = resolve; }));
    const outcome = createGateway({ fetch: fetchMock, requestTimeoutMs: 1_000, friendbotRetry: { maxAttempts: 1 } })
      .fundAccount(PUBLIC_KEY).catch((error: unknown) => error);

    await advance(1_000);
    respondLate(new Response(null, { status: 200 }));

    expect(await outcome).toMatchObject({ report: { code: "FRIENDBOT_UNAVAILABLE" } });
  });
});
