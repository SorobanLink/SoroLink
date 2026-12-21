/**
 * Fixed classes of upstream calls made by the Stellar gateway. Metric
 * dimensions are limited to this list so that cardinality stays bounded and no
 * hash, account, or request identifier can become a label.
 */
export const GATEWAY_OPERATION_CLASSES = ["friendbot_funding", "horizon_read", "transaction_submission"] as const;

export type GatewayOperationClass = (typeof GATEWAY_OPERATION_CLASSES)[number];

export interface GatewayOperationTiming {
  count: number;
  totalMilliseconds: number;
}

export type GatewayMetricsSnapshot = Record<GatewayOperationClass, GatewayOperationTiming>;

/**
 * Process-local call counts and total durations per operation class. Every
 * attempt is recorded, whether it succeeds or fails; retry backoff is not.
 */
export class GatewayMetrics {
  readonly #timings: GatewayMetricsSnapshot = {
    friendbot_funding: { count: 0, totalMilliseconds: 0 },
    horizon_read: { count: 0, totalMilliseconds: 0 },
    transaction_submission: { count: 0, totalMilliseconds: 0 },
  };

  /** `now` is a monotonic clock in milliseconds, injectable for deterministic tests. */
  constructor(private readonly now: () => number = () => performance.now()) {}

  async measure<T>(operationClass: GatewayOperationClass, operation: () => Promise<T>): Promise<T> {
    const startedAt = this.now();
    try {
      return await operation();
    } finally {
      const timing = this.#timings[operationClass];
      timing.count += 1;
      timing.totalMilliseconds += Math.max(0, this.now() - startedAt);
    }
  }

  snapshot(): GatewayMetricsSnapshot {
    return structuredClone(this.#timings);
  }
}
