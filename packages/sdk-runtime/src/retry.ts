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
  signal?: AbortSignal;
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

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(
    typeof signal?.reason === 'string'
      ? signal.reason
      : 'The operation was aborted',
  );
  err.name = 'AbortError';
  return err;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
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
  const signal = context?.signal;

  let attempts = 0;

  while (true) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    try {
      return await requestFn();
    } catch (err: any) {
      // Never retry when the caller's AbortSignal cancelled the request.
      if (signal?.aborted) {
        throw err;
      }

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

      await sleepWithAbort(jitter, signal);
    }
  }
}
