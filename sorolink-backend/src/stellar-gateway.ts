import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type {
  AssertionResult,
  FriendbotRetryConfig,
  LedgerExecution,
  LedgerExecutionOptions,
  LedgerGateway,
  ScenarioAssertion,
  ScenarioAsset,
  ScenarioStep,
  StepResult,
  ValidatedScenario,
} from "./domain.js";
import {
  friendbotTimeoutError,
  horizonRateLimitedError,
  horizonTimeoutError,
  SafeRunError,
  StepTimeoutError,
  withTimeout,
} from "./errors.js";
import { interpretOperationCode, interpretTransactionCode, isHorizonThrottlingError, isStellarErrorRetryable, normalizeStellarResultCode } from "./stellar-error-interpreter.js";
import { isTextMemo } from "./text-memo.js";
import type { CircuitBreaker } from "./circuit-breaker.js";
import { GatewayMetrics, type GatewayOperationClass } from "./gateway-metrics.js";

export type { FriendbotRetryConfig };

export interface StellarGatewayOptions {
  friendbotRetry?: FriendbotRetryConfig;
  horizonRetry?: HorizonRetryConfig;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Issue #82: maximum number of concurrent Friendbot funding requests per run. */
  fundingConcurrency?: number;
  /** Issue #83: injectable clock for deterministic step-timing tests. */
  clock?: Clock;
  /** Circuit breaker shared by every Horizon call; fast-fails with CIRCUIT_OPEN while open. */
  horizonCircuitBreaker?: CircuitBreaker;
  /** Aggregate upstream call timings; pass a shared instance to expose them. */
  metrics?: GatewayMetrics;
  /** Issue #245: abortable timeout for each Horizon or Friendbot request. */
  requestTimeoutMs?: number;
}

/** Issue #245: default timeout for each Horizon or Friendbot request. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

/** Issue #83: a clock abstraction so timing tests can avoid real delays. */
export interface Clock {
  /** Monotonic timestamp (ms) suitable for measuring elapsed duration. */
  monotonicNow: () => number;
  /** Wall-clock ISO-8601 timestamp suitable for display. */
  isoNow: () => string;
}

export const DEFAULT_CLOCK: Clock = {
  monotonicNow: () => performance.now(),
  isoNow: () => new Date().toISOString(),
};

/** Issue #82: default cap on concurrent Friendbot funding requests per run. */
export const DEFAULT_FUNDING_CONCURRENCY = 5;

export interface HorizonRetryConfig {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  /**
   * Issue #31: symmetric jitter applied to each nominal backoff delay, as a
   * fraction of that delay. 0.2 means each delay lands within ±20 % of the
   * nominal 1 s / 2 s / 4 s schedule.
   */
  jitterRatio?: number;
  /**
   * Issue #242: upper bound on the time from the first attempt to the end of the
   * last retry. A wait that would reach it, including one requested by
   * `Retry-After`, ends the retries instead of being shortened.
   */
  maxElapsedMs?: number;
  random?: () => number;
}

export const DEFAULT_FRIENDBOT_RETRY_CONFIG = {
  maxAttempts: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 4_000,
  factor: 2,
} as const;

export const DEFAULT_HORIZON_RETRY_CONFIG = {
  maxRetries: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 4_000,
  factor: 2,
  jitterRatio: 0.2,
  maxElapsedMs: 30_000,
} as const;

export function calculateRetryDelay(
  attempt: number,
  config: FriendbotRetryConfig | HorizonRetryConfig = {},
): number {
  const baseDelayMs = config.baseDelayMs ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.baseDelayMs;
  const maxDelayMs = config.maxDelayMs ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.maxDelayMs;
  const factor = config.factor ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.factor;
  const random = config.random ?? Math.random;

  const exponential = baseDelayMs * Math.pow(factor, Math.max(0, attempt - 1));
  const bounded = Math.min(maxDelayMs, exponential);
  return Math.floor(random() * bounded);
}

/**
 * Issue #31: bounded exponential backoff for Horizon calls. Retry `n` (1-based)
 * waits `baseDelayMs * factor^(n-1)`, capped at `maxDelayMs`, then scaled by a
 * symmetric jitter of ±`jitterRatio`. With the defaults this yields
 * 1 s, 2 s and 4 s, each ±20 %. `random() === 0.5` returns the nominal delay.
 */
export function calculateHorizonRetryDelay(retry: number, config: HorizonRetryConfig = {}): number {
  const baseDelayMs = config.baseDelayMs ?? DEFAULT_HORIZON_RETRY_CONFIG.baseDelayMs;
  const maxDelayMs = config.maxDelayMs ?? DEFAULT_HORIZON_RETRY_CONFIG.maxDelayMs;
  const factor = config.factor ?? DEFAULT_HORIZON_RETRY_CONFIG.factor;
  const jitterRatio = Math.min(1, Math.max(0, config.jitterRatio ?? DEFAULT_HORIZON_RETRY_CONFIG.jitterRatio));
  const random = config.random ?? Math.random;

  const nominal = Math.min(maxDelayMs, baseDelayMs * Math.pow(factor, Math.max(0, retry - 1)));
  const sample = Math.min(1, Math.max(0, random()));
  return Math.max(0, Math.round(nominal * (1 + jitterRatio * (2 * sample - 1))));
}

const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Issue #242: parse a `Retry-After` header into a delay in milliseconds. Only
 * the two RFC 9110 forms are accepted: whole seconds and an HTTP date. Anything
 * else returns undefined, so the normal backoff schedule applies.
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  const text = value?.trim() ?? "";
  if (/^\d{1,10}$/.test(text)) return Number(text) * 1_000;
  if (!HTTP_DATE.test(text)) return undefined;
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function signalSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("The operation was aborted."));
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      cleanup();
      reject(signal?.reason ?? new Error("The operation was aborted."));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
  });
}

interface StepOutcome {
  result: StepResult;
  transactionCode?: string;
  operationCodes?: string[];
  succeeded: boolean;
}

export class StellarTestnetGateway implements LedgerGateway {
  readonly #options: StellarGatewayOptions;
  readonly #metrics: GatewayMetrics;

  constructor(
    private readonly horizonUrl: string,
    private readonly friendbotUrl: string,
    options: StellarGatewayOptions = {},
  ) {
    this.#options = options;
    this.#metrics = options.metrics ?? new GatewayMetrics();
  }

  get #requestTimeoutMs(): number {
    return this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async execute(scenario: ValidatedScenario, options: LedgerExecutionOptions = {}): Promise<LedgerExecution> {
    const accounts = new Map(scenario.accounts.map((account) => [account.id, Keypair.random()]));
    const assets = new Map(scenario.assets.map((asset) => [asset.id, this.resolveAsset(asset, accounts)]));
    const steps: StepResult[] = [];
    const assertions: AssertionResult[] = [];
    const outcomes = new Map<string, StepOutcome>();

    const funded = scenario.accounts.filter((account) => account.fund);
    if (funded.length) {
      await this.performRequiredStep("fund-accounts", "fundAccounts", options, steps, async (signal) => {
        await this.fundAll(funded.map((account) => required(accounts, account.id)), signal, options.friendbotRetry);
        return basicStep("fund-accounts", "fundAccounts", "Test accounts funded.");
      });
    }

    const initialBalances = new Map<string, string>();
    for (const assertion of scenario.assertions) {
      if (assertion.type !== "balanceChangedBy" && assertion.type !== "balanceChangedWithin" && assertion.type !== "feeAwareNativeBalanceDelta") continue;
      const key = balanceKey(assertion.account, assertion.asset);
      if (!initialBalances.has(key)) {
        initialBalances.set(key, await this.readBalanceOrZero(required(accounts, assertion.account).publicKey(), required(assets, assertion.asset), options, `initial-${assertion.account}-${assertion.asset}`));
      }
    }

    const clock = this.#options.clock ?? DEFAULT_CLOCK;
    for (const definition of scenario.steps) {
      const expectedFailure = scenario.assertions.find((assertion): assertion is Extract<ScenarioAssertion, { type: "stepFailedWith" }> => assertion.type === "stepFailedWith" && assertion.step === definition.id);
      const startedAt = clock.isoNow();
      const startMark = clock.monotonicNow();
      try {
        const result = await executeBounded(definition.id, options, async (signal) => this.executeOperation(definition, accounts, assets, signal));
        const timed = withTiming(result, startedAt, startMark, clock);
        const outcome = { result: timed, succeeded: true } satisfies StepOutcome;
        outcomes.set(definition.id, outcome);
        recordStep(steps, timed, options);
      } catch (error) {
        const safe = normalizeStellarError(error, definition.id);
        const exactExpectedFailure = expectedFailure && matchesFailure(safe, expectedFailure.transactionCode, expectedFailure.operationCodes);
        const failed = withTiming(failureStep(definition, safe, Boolean(exactExpectedFailure)), startedAt, startMark, clock);
        outcomes.set(definition.id, {
          result: failed,
          succeeded: false,
          ...(safe.report.stellarTransactionCode && { transactionCode: safe.report.stellarTransactionCode }),
          ...(safe.report.stellarOperationCodes && { operationCodes: safe.report.stellarOperationCodes }),
        });
        recordStep(steps, failed, options);
        if (!exactExpectedFailure) throw safe;
      }
    }

    for (const definition of scenario.assertions) {
      try {
        const result = withSubjectRefs(await this.evaluateAssertion(definition, accounts, assets, outcomes, initialBalances, steps, options), definition);
        recordAssertion(assertions, result, options);
      } catch (error) {
        throw normalizeStellarError(error, `assert-${definition.type}`);
      }
    }
    return { steps, assertions };
  }

  private resolveAsset(definition: ScenarioAsset, accounts: Map<string, Keypair>): Asset {
    return definition.type === "native"
      ? Asset.native()
      : new Asset(definition.code, required(accounts, definition.issuer).publicKey());
  }

  private async executeOperation(definition: ScenarioStep, accounts: Map<string, Keypair>, assets: Map<string, Asset>, signal: AbortSignal): Promise<StepResult> {
    if (definition.type === "changeTrust") {
      const response = await this.submit(required(accounts, definition.account), [Operation.changeTrust({ asset: required(assets, definition.asset), ...(definition.limit && { limit: definition.limit }) })], signal);
      return transactionStep(definition.id, definition.type, response);
    }
    if (definition.type === "payment") {
      const response = await this.submit(required(accounts, definition.from), [Operation.payment({
        destination: required(accounts, definition.to).publicKey(),
        asset: required(assets, definition.asset),
        amount: definition.amount,
      })], signal, definition.memo);
      return transactionStep(definition.id, definition.type, response);
    }
    if (definition.type === "manageSellOffer") {
      const response = await this.submit(required(accounts, definition.account), [Operation.manageSellOffer({
        selling: required(assets, definition.sellingAsset),
        buying: required(assets, definition.buyingAsset),
        amount: definition.amount,
        price: definition.price,
      })], signal);
      return transactionStep(definition.id, definition.type, response);
    }
    if (definition.type === "manageBuyOffer") {
      const response = await this.submit(required(accounts, definition.account), [Operation.manageBuyOffer({
        selling: required(assets, definition.sellingAsset),
        buying: required(assets, definition.buyingAsset),
        buyAmount: definition.buyAmount,
        price: definition.price,
      })], signal);
      return transactionStep(definition.id, definition.type, response);
    }

    const path = definition.path.map((assetId) => required(assets, assetId));
    const operation = definition.type === "pathPaymentStrictReceive"
      ? Operation.pathPaymentStrictReceive({
        sendAsset: required(assets, definition.sendAsset),
        sendMax: definition.sendMax,
        destination: required(accounts, definition.to).publicKey(),
        destAsset: required(assets, definition.destAsset),
        destAmount: definition.destAmount,
        path,
      })
      : Operation.pathPaymentStrictSend({
        sendAsset: required(assets, definition.sendAsset),
        sendAmount: definition.sendAmount,
        destination: required(accounts, definition.to).publicKey(),
        destAsset: required(assets, definition.destAsset),
        destMin: definition.destMin,
        path,
      });
    const response = await this.submit(required(accounts, definition.from), [operation], signal);
    return transactionStep(definition.id, definition.type, response);
  }

  private async evaluateAssertion(
    definition: ScenarioAssertion,
    accounts: Map<string, Keypair>,
    assets: Map<string, Asset>,
    outcomes: Map<string, StepOutcome>,
    initialBalances: Map<string, string>,
    steps: StepResult[],
    options: LedgerExecutionOptions,
  ): Promise<AssertionResult> {
    switch (definition.type) {
      case "transactionMemoEquals": {
        const outcome = required(outcomes, definition.step);
        let actual: string | null = null;
        if (outcome.succeeded && outcome.result.transactionHash && outcome.result.ledger) {
          const hash = outcome.result.transactionHash;
          const transaction = await executeBounded(`assert-${definition.type}`, options, async (signal) =>
            this.withHorizonRetry((server) => server.transactions().transaction(hash).call(), "transaction lookup", signal));
          // Only bounded text from the matching successful transaction enters a report.
          if (transaction.hash === hash && transaction.successful && transaction.memo_type === "text" && isTextMemo(transaction.memo)) actual = transaction.memo;
        }
        return comparison(definition.type, definition.memo, actual, `Text memo for step ${definition.step} matched the confirmed transaction.`);
      }
      case "balanceEquals": {
        const actual = await this.readBalanceOrZero(required(accounts, definition.account).publicKey(), required(assets, definition.asset), options, `assert-${definition.type}`);
        return comparison(definition.type, canonicalDecimal(definition.amount), canonicalDecimal(actual), `Balance for ${definition.account}/${definition.asset} matched.`);
      }
      case "balanceChangedBy": {
        const before = required(initialBalances, balanceKey(definition.account, definition.asset));
        const after = await this.readBalanceOrZero(required(accounts, definition.account).publicKey(), required(assets, definition.asset), options, `assert-${definition.type}`);
        return balanceDeltaAssertion(before, after, definition.amount, `Balance for ${definition.account}/${definition.asset} changed by ${canonicalDecimal(definition.amount)}.`);
      }
      case "balanceChangedWithin": {
        const before = required(initialBalances, balanceKey(definition.account, definition.asset));
        const after = await this.readBalanceOrZero(required(accounts, definition.account).publicKey(), required(assets, definition.asset), options, `assert-${definition.type}`);
        return balanceDeltaRangeAssertion(before, after, definition.min, definition.max, `Balance for ${definition.account}/${definition.asset} changed within [${canonicalDecimal(definition.min)}, ${canonicalDecimal(definition.max)}].`);
      }
      case "stepSucceeded": {
        const actual = required(outcomes, definition.step).succeeded;
        return comparison(definition.type, true, actual, `Step ${definition.step} succeeded.`);
      }
      case "stepFailedWith": {
        const outcome = required(outcomes, definition.step);
        const expected = failureCode(definition.transactionCode, definition.operationCodes);
        const actual = outcome.succeeded ? "transaction_succeeded" : failureCode(outcome.transactionCode, outcome.operationCodes);
        return comparison(definition.type, expected, actual, `Step ${definition.step} failed with ${expected} as expected.`);
      }
      case "transactionConfirmed": {
        const outcome = required(outcomes, definition.step);
        const actual = Boolean(outcome.succeeded && outcome.result.transactionHash && outcome.result.ledger);
        return comparison(definition.type, true, actual, `Transaction for step ${definition.step} was confirmed.`);
      }
      case "accountExists": {
        const actual = await executeBounded(`assert-${definition.type}`, options, async (signal) => this.accountExists(required(accounts, definition.account).publicKey(), signal));
        return comparison(definition.type, true, actual, `Account ${definition.account} exists on Testnet.`);
      }
      case "accountMissing": {
        const result = await executeBounded(`assert-${definition.type}`, options, async (signal) => this.accountLookupResult(required(accounts, definition.account).publicKey(), signal));
        if (result === "not_found") return comparison(definition.type, true, true, `Account ${definition.account} is absent on Testnet as expected.`);
        if (result === "found") return comparison(definition.type, true, false, `Account ${definition.account} exists on Testnet but was expected to be absent.`);
        throw result;
      }
      case "trustlineExists":
      case "trustlineMissing": {
        const exists = await executeBounded(`assert-${definition.type}`, options, async (signal) => this.trustlineExists(required(accounts, definition.account).publicKey(), required(assets, definition.asset), signal));
        const expected = definition.type === "trustlineExists";
        return comparison(definition.type, expected, exists, `Trustline ${definition.account}/${definition.asset} is ${expected ? "present" : "absent"}.`);
      }
      case "trustlineLimitEquals": {
        const actual = await executeBounded(`assert-${definition.type}`, options, async (signal) => this.trustlineLimit(required(accounts, definition.account).publicKey(), required(assets, definition.asset), signal));
        if (actual === null) {
          return { type: definition.type, status: "failed", expected: canonicalDecimal(definition.limit), actual: null, message: `Trustline ${definition.account}/${definition.asset} does not exist; expected limit ${canonicalDecimal(definition.limit)}.` };
        }
        return comparison(definition.type, canonicalDecimal(definition.limit), canonicalDecimal(actual), `Trustline limit for ${definition.account}/${definition.asset} matched ${canonicalDecimal(definition.limit)}.`);
      }
      case "feeAwareNativeBalanceDelta": {
        const before = required(initialBalances, balanceKey(definition.account, definition.asset));
        const after = await this.readBalanceOrZero(required(accounts, definition.account).publicKey(), required(assets, definition.asset), options, `assert-${definition.type}`);
        const stepResult = steps.find((s) => s.id === definition.step);
        const feeCharged = stepResult?.feeCharged;
        const feeStroops = feeCharged !== undefined ? BigInt(feeCharged) : undefined;
        const amountStroops = decimalToStroops(definition.amount);
        const expectedTotalStroops = feeStroops !== undefined ? amountStroops - feeStroops : amountStroops;
        const actualDeltaStroops = decimalToStroops(after) - decimalToStroops(before);
        const expectedEvidence: Record<string, unknown> = { amount: canonicalDecimal(definition.amount), fee: feeStroops !== undefined ? stroopsToDecimal(feeStroops) : null, total: stroopsToDecimal(expectedTotalStroops) };
        const actualEvidence: Record<string, unknown> = { delta: stroopsToDecimal(actualDeltaStroops), fee: feeStroops !== undefined ? stroopsToDecimal(feeStroops) : null };
        const passed = actualDeltaStroops === expectedTotalStroops;
        return { type: definition.type, status: passed ? "passed" : "failed", expected: expectedEvidence, actual: actualEvidence, message: passed ? `Fee-aware native balance delta for ${definition.account}/${definition.asset} matched.` : `Expected delta ${stroopsToDecimal(expectedTotalStroops)} (amount ${canonicalDecimal(definition.amount)}, fee ${feeStroops !== undefined ? stroopsToDecimal(feeStroops) : "unknown"}), received ${stroopsToDecimal(actualDeltaStroops)}.` };
      }
    }
  }

  private async performRequiredStep(id: string, type: string, options: LedgerExecutionOptions, steps: StepResult[], action: (signal: AbortSignal) => Promise<StepResult>): Promise<void> {
    const clock = this.#options.clock ?? DEFAULT_CLOCK;
    const startedAt = clock.isoNow();
    const startMark = clock.monotonicNow();
    try {
      const result = await executeBounded(id, options, action);
      recordStep(steps, withTiming(result, startedAt, startMark, clock), options);
    } catch (error) {
      const safe = normalizeStellarError(error, id);
      const failed = withTiming(failureStep({ id, type } as ScenarioStep, safe, false), startedAt, startMark, clock);
      recordStep(steps, failed, options);
      throw safe;
    }
  }

  /**
   * Issue #82: fund every account requiring Friendbot funding using a
   * bounded work queue instead of an unbounded Promise.all. At most
   * `fundingConcurrency` (default DEFAULT_FUNDING_CONCURRENCY) requests
   * are in flight at once for this run. If any required funding operation
   * fails, remaining siblings are cancelled (via an internal AbortSignal)
   * rather than left to fund accounts that will never be used, and no
   * promise is left unhandled: every worker is awaited through
   * Promise.all.
   */
  private async fundAll(keypairs: Keypair[], signal: AbortSignal, retryOverrides?: FriendbotRetryConfig): Promise<void> {
    if (!keypairs.length) return;
    const concurrency = Math.max(1, this.#options.fundingConcurrency ?? DEFAULT_FUNDING_CONCURRENCY);
    const queue = [...keypairs];
    const controller = new AbortController();
    const combinedSignal = signal.aborted ? signal : AbortSignal.any([signal, controller.signal]);
    let firstError: unknown;

    const worker = async (): Promise<void> => {
      while (!combinedSignal.aborted) {
        const keypair = queue.shift();
        if (!keypair) return;
        try {
          await this.fund(keypair, combinedSignal, retryOverrides);
        } catch (error) {
          if (firstError === undefined) firstError = error;
          controller.abort();
          return;
        }
      }
    };

    const workerCount = Math.min(concurrency, keypairs.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (firstError !== undefined) throw firstError;
    // An external abort (not caused by a sibling failure) may have stopped
    // dequeuing before every account was funded. Surface that explicitly
    // rather than silently reporting a successful funding step.
    if (signal.aborted && queue.length) throw signal.reason ?? new Error("The operation was aborted.");
  }

  async fundAccount(
    publicKey: string,
    signal?: AbortSignal,
    retryOverrides?: FriendbotRetryConfig,
  ): Promise<void> {
    const url = new URL(this.friendbotUrl);
    url.searchParams.set("addr", publicKey);

    const retryConfig = {
      maxAttempts: Math.max(1, retryOverrides?.maxAttempts ?? this.#options.friendbotRetry?.maxAttempts ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.maxAttempts),
      baseDelayMs: retryOverrides?.baseDelayMs ?? this.#options.friendbotRetry?.baseDelayMs ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.baseDelayMs,
      maxDelayMs: retryOverrides?.maxDelayMs ?? this.#options.friendbotRetry?.maxDelayMs ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.maxDelayMs,
      factor: retryOverrides?.factor ?? this.#options.friendbotRetry?.factor ?? DEFAULT_FRIENDBOT_RETRY_CONFIG.factor,
      random: retryOverrides?.random ?? this.#options.friendbotRetry?.random ?? Math.random,
    };

    const fetchFn = this.#options.fetch ?? fetch;
    const sleepFn = this.#options.sleep ?? signalSleep;

    let attempt = 0;
    while (attempt < retryConfig.maxAttempts) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("The operation was aborted.");
      }
      attempt += 1;

      let response: Response;
      try {
        response = await this.#metrics.measure("friendbot_funding", () =>
          boundedRequest(this.#requestTimeoutMs, signal, (requestSignal) => fetchFn(url, { signal: requestSignal })));
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt >= retryConfig.maxAttempts) {
          if (isTimeoutError(error)) throw friendbotTimeoutError("fund-accounts");
          throw new SafeRunError({
            code: "FRIENDBOT_UNAVAILABLE",
            message: "Friendbot could not be reached.",
            category: "network",
            retryable: true,
            failedStepId: "fund-accounts",
          });
        }
        const delay = calculateRetryDelay(attempt, retryConfig);
        await sleepFn(delay, signal);
        continue;
      }

      if (response.ok) {
        return;
      }

      const isRetryable = response.status === 429 || response.status >= 500;
      if (!isRetryable || attempt >= retryConfig.maxAttempts) {
        if (response.status === 408 || response.status === 504) {
          throw friendbotTimeoutError("fund-accounts");
        }
        throw new SafeRunError({
          code: "FRIENDBOT_UNAVAILABLE",
          message: `Friendbot rejected the funding request with HTTP ${response.status}.`,
          category: "network",
          retryable: isRetryable,
          failedStepId: "fund-accounts",
        });
      }

      const delay = calculateRetryDelay(attempt, retryConfig);
      await sleepFn(delay, signal);
    }
  }

  private async fund(keypair: Keypair, signal: AbortSignal, retryOverrides?: FriendbotRetryConfig): Promise<void> {
    return this.fundAccount(keypair.publicKey(), signal, retryOverrides);
  }


  private async submit(source: Keypair, operations: Array<
    ReturnType<typeof Operation.payment> |
    ReturnType<typeof Operation.changeTrust> |
    ReturnType<typeof Operation.manageSellOffer> |
    ReturnType<typeof Operation.manageBuyOffer> |
    ReturnType<typeof Operation.pathPaymentStrictReceive> |
    ReturnType<typeof Operation.pathPaymentStrictSend>
  >, signal: AbortSignal, memo?: string, baseFeeStroops?: number) {
    const buildAndSign = async () => {
      const account = await this.withHorizonRetry((server) => server.loadAccount(source.publicKey()), "account loading", signal);
      const timebounds = await this.withHorizonRetry((server) => server.fetchTimebounds(60), "transaction submission", signal, false);
      const builder = new TransactionBuilder(account, { fee: baseFeeStroops !== undefined ? String(baseFeeStroops) : BASE_FEE, networkPassphrase: Networks.TESTNET, timebounds });
      if (memo !== undefined) builder.addMemo(Memo.text(memo));
      for (const operation of operations) builder.addOperation(operation);
      const transaction = builder.build();
      transaction.sign(source);
      return transaction;
    };
    const transaction = await buildAndSign();
    try {
      return await this.withHorizonRetry((server) => server.submitTransaction(transaction), "transaction submission", signal);
    } catch (error) {
      // tx_bad_seq: sequence number conflict under concurrent runs; refresh and retry once
      const codes = extractStellarResultCodes(error);
      if (codes?.transactionCode === "tx_bad_seq") {
        const retryTx = await buildAndSign();
        return this.withHorizonRetry((server) => server.submitTransaction(retryTx), "transaction submission", signal);
      }
      throw error;
    }
  }

  private async readBalanceOrZero(publicKey: string, asset: Asset, options: LedgerExecutionOptions, stepId: string): Promise<string> {
    try {
      return await executeBounded(stepId, options, async (signal) => {
        try { return await this.balance(publicKey, asset, signal); }
        catch (error) { if (isNotFound(error)) return "0"; throw error; }
      });
    } catch (error) {
      throw normalizeStellarError(error, stepId);
    }
  }

  private async balance(publicKey: string, asset: Asset, signal: AbortSignal): Promise<string> {
    const account = await this.withHorizonRetry((server) => server.loadAccount(publicKey), "account loading", signal);
    const found = account.balances.find((balance) => asset.isNative()
      ? balance.asset_type === "native"
      : "asset_code" in balance && balance.asset_code === asset.getCode() && "asset_issuer" in balance && balance.asset_issuer === asset.getIssuer());
    return found?.balance ?? "0";
  }

  private async accountExists(publicKey: string, signal: AbortSignal): Promise<boolean> {
    try { await this.withHorizonRetry((server) => server.loadAccount(publicKey), "account loading", signal); return true; }
    catch (error) { if (isNotFound(error)) return false; throw error; }
  }

  /** Returns "found", "not_found", or rethrows if the error is not a 404. */
  private async accountLookupResult(publicKey: string, signal: AbortSignal): Promise<"found" | "not_found" | Error> {
    try { await this.withHorizonRetry((server) => server.loadAccount(publicKey), "account loading", signal); return "found"; }
    catch (error) { if (isNotFound(error)) return "not_found"; throw error; }
  }

  private async trustlineExists(publicKey: string, asset: Asset, signal: AbortSignal): Promise<boolean> {
    const account = await this.withHorizonRetry((server) => server.loadAccount(publicKey), "account loading", signal);
    return account.balances.some((balance) => "asset_code" in balance && balance.asset_code === asset.getCode() && "asset_issuer" in balance && balance.asset_issuer === asset.getIssuer());
  }

  /** Returns the trustline limit as a decimal string, or null if the trustline does not exist. */
  private async trustlineLimit(publicKey: string, asset: Asset, signal: AbortSignal): Promise<string | null> {
    try {
      const account = await this.withHorizonRetry((server) => server.loadAccount(publicKey), "account loading", signal);
      const found = account.balances.find((balance) => "asset_code" in balance && balance.asset_code === asset.getCode() && "asset_issuer" in balance && balance.asset_issuer === asset.getIssuer());
      if (!found || !("limit" in found)) return null;
      return (found as { limit: string }).limit;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  private async withHorizonRetry<T>(
    operation: (server: Horizon.Server) => Promise<T>,
    request: "transaction submission" | "account loading" | "transaction lookup",
    signal: AbortSignal,
    /** Pass false for calls the SDK normally answers from its cached server time. */
    measure = true,
  ): Promise<T> {
    const config = {
      maxRetries: Math.max(0, this.#options.horizonRetry?.maxRetries ?? DEFAULT_HORIZON_RETRY_CONFIG.maxRetries),
      baseDelayMs: this.#options.horizonRetry?.baseDelayMs ?? DEFAULT_HORIZON_RETRY_CONFIG.baseDelayMs,
      maxDelayMs: this.#options.horizonRetry?.maxDelayMs ?? DEFAULT_HORIZON_RETRY_CONFIG.maxDelayMs,
      factor: this.#options.horizonRetry?.factor ?? DEFAULT_HORIZON_RETRY_CONFIG.factor,
      jitterRatio: this.#options.horizonRetry?.jitterRatio ?? DEFAULT_HORIZON_RETRY_CONFIG.jitterRatio,
      maxElapsedMs: this.#options.horizonRetry?.maxElapsedMs ?? DEFAULT_HORIZON_RETRY_CONFIG.maxElapsedMs,
      random: this.#options.horizonRetry?.random ?? Math.random,
    };
    const sleepFn = this.#options.sleep ?? ((ms: number) => signalSleep(ms, signal));
    const clock = this.#options.clock ?? DEFAULT_CLOCK;
    const startMark = clock.monotonicNow();
    const elapsedMs = () => Math.max(0, clock.monotonicNow() - startMark);
    // Measured inside the breaker so calls rejected by an open circuit are not counted.
    const operationClass: GatewayOperationClass = request === "transaction submission" ? "transaction_submission" : "horizon_read";
    let retries = 0;

    while (true) {
      const failure: HorizonFailure = { retryAfter: null };
      // A retry may only use what is left of the elapsed-time budget.
      const timeoutMs = retries === 0
        ? this.#requestTimeoutMs
        : Math.max(1, Math.min(this.#requestTimeoutMs, config.maxElapsedMs - elapsedMs()));
      const send = () => boundedRequest(timeoutMs, signal, (requestSignal) =>
        operation(createHorizonServer(this.horizonUrl, requestSignal, failure)));
      const measured = measure ? () => this.#metrics.measure(operationClass, send) : send;
      try {
        const breaker = this.#options.horizonCircuitBreaker;
        return await (breaker ? breaker.execute(measured, isHorizonServiceFailure, () => signal.aborted) : measured());
      } catch (error) {
        // The step or run already ended, so its requests must not be retried.
        if (signal.aborted) throw signal.reason;
        // An open circuit must fail fast — never retry against it.
        if (error instanceof SafeRunError && error.report.code === "CIRCUIT_OPEN") throw error;
        if (!isRetryableHorizonError(error)) {
          if (isTimeoutError(error)) throw horizonTimeoutError(request);
          throw error;
        }
        const delay = Math.max(
          calculateHorizonRetryDelay(retries + 1, config),
          parseRetryAfter(failure.retryAfter) ?? 0,
        );
        if (retries >= config.maxRetries || elapsedMs() + delay >= config.maxElapsedMs) {
          if (isHorizonThrottlingError(error)) throw horizonRateLimitedError(request, retries);
          if (isTimeoutError(error)) throw horizonTimeoutError(request, retries);
          throw new SafeRunError({
            code: "HORIZON_UNAVAILABLE",
            message: `Horizon ${request} failed after ${retries} retries.`,
            category: "network",
            retryable: true,
          });
        }
        retries += 1;
        await sleepFn(delay);
      }
    }
  }
}

/**
 * Issue #245: run one request under its own timeout. The signal given to
 * `action` aborts on that timeout or with `signal`. The timeout also settles the
 * result, so a late response is ignored even if the transport misses the abort.
 */
async function boundedRequest<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  action: (requestSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  return withTimeout(
    action(signal ? AbortSignal.any([signal, controller.signal]) : controller.signal),
    timeoutMs,
    () => new DOMException("The Stellar request timed out.", "TimeoutError"),
    () => controller.abort(),
  );
}

/** Details of a failed Horizon response that the SDK drops from its own errors. */
interface HorizonFailure { retryAfter: string | null }

/**
 * Horizon client for a single attempt. The SDK takes no AbortSignal and drops
 * response headers from its errors, so both are handled with interceptors.
 */
function createHorizonServer(horizonUrl: string, signal: AbortSignal, failure: HorizonFailure): Horizon.Server {
  const server = new Horizon.Server(horizonUrl);
  server.httpClient.interceptors.request.use((config) => {
    failure.retryAfter = null;
    const own = (config as typeof config & { signal?: AbortSignal }).signal;
    return Object.assign(config, { signal: own ? AbortSignal.any([own, signal]) : signal });
  });
  server.httpClient.interceptors.response.use((response) => response, (error: unknown) => {
    const response = isRecord(error) && isRecord(error.response) ? error.response : undefined;
    if (response && (response.status === 429 || response.status === 503)) {
      if (response.headers instanceof Headers) failure.retryAfter = response.headers.get("retry-after");
      // The SDK reads the status from the body, which a proxy may send as HTML.
      if (!isRecord(response.data) || typeof response.data.status !== "number") response.data = { status: response.status };
    }
    throw error;
  });
  return server;
}

async function executeBounded<T>(stepId: string, options: LedgerExecutionOptions, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (options.signal?.aborted) throw new SafeRunError({ code: "RUN_TIMEOUT", message: "The run was cancelled after reaching its execution limit.", category: "timeout", retryable: true, failedStepId: stepId });
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  return withTimeout(action(signal), options.stepTimeoutMs ?? 30_000, () => new StepTimeoutError(stepId, options.stepTimeoutMs ?? 30_000), () => controller.abort());
}

function recordStep(steps: StepResult[], result: StepResult, options: LedgerExecutionOptions): void { steps.push(result); options.onStep?.(structuredClone(result)); }

/** Issue #83: attach start/completion timestamps and monotonic elapsed duration to a step result. */
function withTiming(result: StepResult, startedAt: string, startMark: number, clock: Clock): StepResult {
  const completedAt = clock.isoNow();
  const durationMs = Math.max(0, clock.monotonicNow() - startMark);
  return { ...result, startedAt, completedAt, durationMs };
}
function recordAssertion(assertions: AssertionResult[], result: AssertionResult, options: LedgerExecutionOptions): void { assertions.push(result); options.onAssertion?.(structuredClone(result)); }
function basicStep(id: string, type: string, message: string): StepResult { return { id, type, status: "passed", message }; }
function transactionStep(id: string, type: string, response: Horizon.HorizonApi.SubmitTransactionResponse): StepResult {
  const responseRecord = response as unknown as Record<string, unknown>;
  const feeCharged = typeof responseRecord.fee_charged === "string" ? responseRecord.fee_charged : undefined;
  return { id, type, status: "passed", transactionHash: response.hash, ledger: response.ledger, ...(feeCharged !== undefined && { feeCharged }), message: "Transaction confirmed on Stellar Testnet." };
}

function failureStep(definition: Pick<ScenarioStep, "id" | "type">, safe: SafeRunError, expected: boolean): StepResult {
  return {
    id: definition.id, type: definition.type, status: expected ? "passed" : "failed",
    ...(safe.report.stellarTransactionCode && { stellarTransactionCode: safe.report.stellarTransactionCode }),
    ...(safe.report.stellarOperationCodes && { stellarOperationCodes: safe.report.stellarOperationCodes }),
    message: expected ? `Operation failed with ${failureCode(safe.report.stellarTransactionCode, safe.report.stellarOperationCodes)} as expected.` : safe.report.message,
  };
}

function comparison(type: AssertionResult["type"], expected: AssertionResult["expected"], actual: AssertionResult["actual"], success: string): AssertionResult {
  const passed = JSON.stringify(actual) === JSON.stringify(expected);
  return { type, status: passed ? "passed" : "failed", expected, actual, message: passed ? success : `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}.` };
}

/**
 * Issue #84: attach bounded optional subject references from the assertion
 * definition onto the result so clients can identify what was tested.
 */
function withSubjectRefs(result: AssertionResult, definition: ScenarioAssertion): AssertionResult {
  const refs: { account?: string; asset?: string; step?: string } = {};
  if ("account" in definition) refs.account = definition.account;
  if ("asset" in definition) refs.asset = definition.asset;
  if ("step" in definition) refs.step = definition.step;
  return Object.keys(refs).length ? { ...result, ...refs } : result;
}

export function balanceDeltaAssertion(before: string, after: string, expectedDelta: string, success: string): AssertionResult {
  const actual = stroopsToDecimal(decimalToStroops(after) - decimalToStroops(before));
  return comparison("balanceChangedBy", canonicalDecimal(expectedDelta), actual, success);
}

export function balanceDeltaRangeAssertion(before: string, after: string, min: string, max: string, success: string): AssertionResult {
  const actual = stroopsToDecimal(decimalToStroops(after) - decimalToStroops(before));
  const low = canonicalDecimal(min);
  const high = canonicalDecimal(max);
  const passed = decimalToStroops(actual) >= decimalToStroops(low) && decimalToStroops(actual) <= decimalToStroops(high);
  return {
    type: "balanceChangedWithin",
    status: passed ? "passed" : "failed",
    expected: { min: low, max: high },
    actual,
    message: passed ? success : `Expected a delta within [${low}, ${high}], received ${actual}.`,
  };
}

export function matchesFailure(error: unknown, transactionCode: string, operationCodes: string[]): boolean {
  if (!(error instanceof SafeRunError)) return false;
  return error.report.stellarTransactionCode === transactionCode && JSON.stringify(error.report.stellarOperationCodes ?? []) === JSON.stringify(operationCodes);
}

export function isExpectedMissingTrustlineError(error: unknown): boolean { return matchesFailure(error, "tx_failed", ["op_no_trust"]); }

export function normalizeStellarError(error: unknown, failedStepId: string): SafeRunError {
  if (error instanceof SafeRunError) { if (!error.report.failedStepId) error.report.failedStepId = failedStepId; return error; }
  const codes = extractStellarResultCodes(error);
  if (codes) {
    const txInterpretation = interpretTransactionCode(codes.transactionCode);
    const retryable = isStellarErrorRetryable(codes.transactionCode, codes.operationCodes);
    const firstOpCode = codes.operationCodes[0];
    const opSummary = firstOpCode ? ` ${interpretOperationCode(firstOpCode).summary}.` : "";
    const message = `Stellar rejected step ${failedStepId}: ${txInterpretation.summary}.${opSummary}`;
    return new SafeRunError({ code: normalizeStellarResultCode(codes.transactionCode, codes.operationCodes), message, category: "stellar", retryable, failedStepId, stellarTransactionCode: codes.transactionCode, stellarOperationCodes: codes.operationCodes });
  }
  if (isHorizonThrottlingError(error)) {
    const throttled = horizonRateLimitedError("request");
    throttled.report.failedStepId = failedStepId;
    return throttled;
  }
  return new SafeRunError({ code: "NETWORK_UNAVAILABLE", message: `Stellar network execution failed during step ${failedStepId}. Internal details were removed.`, category: "network", retryable: true, failedStepId });
}

function extractStellarResultCodes(error: unknown): { transactionCode: string; operationCodes: string[] } | undefined {
  if (!isRecord(error)) return undefined;
  const response = isRecord(error.response) ? error.response : undefined;
  const data = response && isRecord(response.data) ? response.data : undefined;
  const extras = data && isRecord(data.extras) ? data.extras : undefined;
  const resultCodes = extras && isRecord(extras.result_codes) ? extras.result_codes : undefined;
  const transactionCode = resultCodes && safeCode(resultCodes.transaction);
  if (!transactionCode) return undefined;
  const operationCodes = Array.isArray(resultCodes?.operations) ? resultCodes.operations.map(safeCode).filter((value): value is string => Boolean(value)).slice(0, 100) : [];
  return { transactionCode, operationCodes };
}

function required<K, V>(map: Map<K, V>, key: K): V { const value = map.get(key); if (value === undefined) throw new Error(`Validated reference was unavailable: ${String(key)}`); return value; }
function balanceKey(account: string, asset: string): string { return `${account}\u0000${asset}`; }
function failureCode(transaction?: string, operations?: string[]): string { return `${transaction ?? "no_transaction_code"}/${operations?.join(",") || "no_operation_code"}`; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null; }
function safeCode(value: unknown): string | undefined { return typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value) ? value : undefined; }
function isNotFound(error: unknown): boolean { return isRecord(error) && isRecord(error.response) && error.response.status === 404; }
function isTimeoutError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const response = isRecord(error.response) ? error.response : undefined;
  if (response?.status === 408 || response?.status === 504) return true;
  const code = typeof error.code === "string" ? error.code.toUpperCase() : "";
  const name = typeof error.name === "string" ? error.name.toLowerCase() : "";
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return ["ECONNABORTED", "ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(code)
    || name === "timeouterror"
    || name === "aborterror"
    || message.includes("timeout")
    || message.includes("timed out");
}
/**
 * Errors that indicate Horizon itself is degraded (network failures, timeouts,
 * 429 and 5xx). Ordinary 4xx responses such as 404 or a 400 tx_failed prove
 * Horizon is answering and therefore do not count against the circuit.
 */
export function isHorizonServiceFailure(error: unknown): boolean {
  if (!isRecord(error)) return true;
  const status = isRecord(error.response) ? error.response.status : undefined;
  if (typeof status === "number") return status === 429 || status >= 500 || status === 408;
  return true;
}
function isRetryableHorizonError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const response = isRecord(error.response) ? error.response : undefined;
  const status = response?.status;
  if (status === 429 || status === 503) return true;
  if (typeof status === "number") return false;
  const code = typeof error.code === "string" ? error.code.toUpperCase() : "";
  const name = typeof error.name === "string" ? error.name.toLowerCase() : "";
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  return ["ECONNABORTED", "ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(code)
    || name === "timeouterror"
    || message.includes("timeout")
    || message.includes("timed out");
}

export function canonicalDecimal(value: string): string {
  const [integer = "0", fraction = ""] = value.split(".");
  const normalizedInteger = integer.replace(/^0+(?=\d)/, "");
  const normalizedFraction = fraction.replace(/0+$/, "");
  return normalizedFraction ? `${normalizedInteger}.${normalizedFraction}` : normalizedInteger;
}
function decimalToStroops(value: string): bigint { if (!/^-?\d+(?:\.\d{1,7})?$/.test(value)) throw new Error("Balance must be a decimal with at most seven places"); const negative = value.startsWith("-"); const absolute = negative ? value.slice(1) : value; const [integer = "0", fraction = ""] = absolute.split("."); const stroops = BigInt(integer) * 10_000_000n + BigInt(fraction.padEnd(7, "0")); return negative ? -stroops : stroops; }
function stroopsToDecimal(value: bigint): string { const sign = value < 0n ? "-" : ""; const absolute = value < 0n ? -value : value; const integer = absolute / 10_000_000n; const fraction = (absolute % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, ""); return `${sign}${integer}${fraction ? `.${fraction}` : ""}`; }
