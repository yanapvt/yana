const RETRYABLE_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
  '57P01', '57P02', '57P03', '08000', '08001', '08003', '08004', '08006', '08007',
]);

export interface TransientReadRetryOptions {
  attempts?: number;
  delay?: (attempt: number) => Promise<void>;
}

/** Retry only idempotent reads that failed at the database connection boundary. */
export async function retryTransientDatabaseRead<T>(
  read: () => Promise<T>,
  options: TransientReadRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 5));
  const delay = options.delay ?? ((attempt: number) => new Promise<void>(resolve => {
    const backoff = 100 * 2 ** (attempt - 1);
    // Authoritative state loading can issue several independent reads at once.
    // Jitter their retries so a brief database/network stall does not cause all
    // workflows to reconnect in lockstep.
    setTimeout(resolve, Math.ceil(backoff / 2 + Math.random() * backoff / 2));
  }));

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= attempts || !isTransientConnectionError(error)) throw error;
      await delay(attempt);
    }
  }
}

function isTransientConnectionError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current = error;
  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    const value = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof value.code === 'string' && RETRYABLE_CODES.has(value.code.toUpperCase())) return true;
    if (typeof value.message === 'string' && /connection terminated unexpectedly|connection terminated due to connection timeout/i.test(value.message)) return true;
    current = value.cause;
  }
  return false;
}
