import { PruneExpiredIdempotencyOptions, pruneExpiredIdempotencyRecords } from '../src/idempotency-store';

interface CliOptions {
  dryRun: boolean;
  batchSize?: number;
}

const DEFAULT_BATCH_SIZE = 500;

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { dryRun: false };

  for (const arg of argv) {
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }

    if (arg.startsWith('--batch-size=')) {
      const raw = arg.slice('--batch-size='.length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --batch-size value: ${raw}`);
      }
      options.batchSize = parsed;
      continue;
    }

    if (arg === '--batch-size') {
      throw new Error('--batch-size requires a value, e.g. --batch-size=500');
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

function redactError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgres://[REDACTED]')
    .replace(/(password|passwd|pwd|secret|token|apikey|api_key)\s*[=:]\s*[^\s,;'"]+/gi, '$1=[REDACTED]')
    .replace(/\/\/[^:@\s]+:[^@\s]+@/g, '//[REDACTED]@');
}

async function main(): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[prune-expired-idempotency] ${redactError(error)}`);
    return 2;
  }

  const pruneOptions: PruneExpiredIdempotencyOptions = {
    dryRun: options.dryRun,
    batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
  };

  try {
    const result = await pruneExpiredIdempotencyRecords(pruneOptions);
    console.log(
      `[prune-expired-idempotency] ${options.dryRun ? 'dry-run ' : ''}complete: ` +
        `batches=${result.batches} scanned=${result.scanned} deleted=${result.deleted}`,
    );
    return 0;
  } catch (error) {
    console.error(`[prune-expired-idempotency] failed: ${redactError(error)}`);
    return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`[prune-expired-idempotency] unexpected failure: ${redactError(error)}`);
    process.exitCode = 1;
  });
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>