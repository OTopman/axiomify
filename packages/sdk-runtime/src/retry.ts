
export interface RetryConfig {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  retryableStatusCodes: number[];
  retryNonIdempotent?: boolean;
}

export interface RetryExecutionContext {
  method?: string;
  headers?: Headers | Record<string, string>;
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelayMs: 500,
  maxDelayMs: 5000,
  retryableStatusCodes: [408, 429, 500, 502, 503, 504],
};

function hasIdempotencyKey(
  headers?: Headers | Record<string, string>,
): boolean {
  if (!headers) return false;
  if (typeof (headers as Headers).get === 'function') {
    return Boolean((headers as Headers).get('idempotency-key'));
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'idempotency-key' && v) {
      return true;
    }
  }
  return false;
}

export async function withRetry<T>(
  requestFn: () => Promise<T>,
  config: Partial<RetryConfig> = {},
  context?: RetryExecutionContext,
): Promise<T> {
  const mergedConfig = { ...DEFAULT_RETRY_CONFIG, ...config };
  const method = context?.method?.toUpperCase();
  const canRetryMethod =
    !method ||
    mergedConfig.retryNonIdempotent === true ||
    IDEMPOTENT_METHODS.has(method) ||
    hasIdempotencyKey(context?.headers);

  let attempts = 0;

  while (true) {
    try {
      return await requestFn();
    } catch (err: any) {
      attempts++;
      if (!canRetryMethod || attempts > mergedConfig.maxRetries) {
        throw err;
      }

      const status = err.status || err.response?.status;
      if (status && !mergedConfig.retryableStatusCodes.includes(status)) {
        throw err; // Not retryable
      }

      // Exponential backoff with full jitter
      const delay = Math.min(
        mergedConfig.maxDelayMs,
        mergedConfig.baseDelayMs * Math.pow(2, attempts - 1),
      );
      const jitter = Math.random() * delay;

      await new Promise((resolve) => setTimeout(resolve, jitter));
    }
  }
}
