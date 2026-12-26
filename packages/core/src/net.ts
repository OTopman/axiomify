/**
 * Network, header-safety, and client-IP resolution helpers shared across
 * `@axiomify/core`, adapters (`@axiomify/native`, `@axiomify/serverless`),
 * and security plugins (`@axiomify/fingerprint`, `@axiomify/rate-limit`).
 */

/** Rejects CR, LF, and NUL to prevent HTTP response splitting (CWE-113). */
export const HEADER_INJECTION_PATTERN = /[\r\n\0]/;

/** RFC 9110 §5.6.2 HTTP header field-name token pattern. */
export const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isValidHeaderName(name: string): boolean {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    HEADER_NAME_PATTERN.test(name)
  );
}

/** Rejects CR/LF/NUL in SSE event field names to prevent SSE frame injection. */
export function assertSafeSseEventName(event: string): string {
  if (HEADER_INJECTION_PATTERN.test(event)) {
    throw new Error(
      '[@axiomify/core] SSE event name rejected CR/LF/NUL (frame injection prevention).',
    );
  }
  return event;
}

/**
 * Formats a single Server-Sent Events (SSE) frame with strict field-framing
 * and CR/LF/NUL rejection on the `event:` and `id:` fields.
 */
export function formatSseFrame(
  data: unknown,
  event?: string,
  meta?: { id?: string; retry?: number },
): string {
  const parts: string[] = [];
  if (meta?.id !== undefined) {
    if (HEADER_INJECTION_PATTERN.test(meta.id)) {
      throw new Error(
        '[@axiomify/core] SSE id field rejected CR/LF/NUL (frame injection prevention).',
      );
    }
    parts.push('id: ', meta.id, '\n');
  }
  if (meta?.retry !== undefined) {
    if (!Number.isInteger(meta.retry) || meta.retry < 0) {
      throw new Error(
        '[@axiomify/core] SSE retry field must be a non-negative integer.',
      );
    }
    parts.push('retry: ', String(meta.retry), '\n');
  }
  if (event) {
    assertSafeSseEventName(event);
    parts.push('event: ', event, '\n');
  }
  if (data !== undefined && data !== null) {
    const serialized = typeof data === 'string' ? data : JSON.stringify(data);
    for (const line of serialized.split(/\r?\n|\r/)) {
      parts.push('data: ', line, '\n');
    }
  }
  parts.push('\n');
  return parts.join('');
}

/**
 * Pumps an `AsyncIterable<SseEvent>` through an SSE-capable `AxiomifyResponse`
 * (`sseInit` + `sseSend`), automatically stopping iteration and invoking
 * `iterator.return?.()` when the client disconnects (`signal` aborts or
 * `res.aborted` becomes true).
 */
export async function streamSseAsyncIterable(
  res: {
    sseInit?(heartbeatMs?: number): void;
    sseSend?(
      data: unknown,
      event?: string,
      meta?: { id?: string; retry?: number },
    ): void;
    aborted?: boolean;
  },
  source: AsyncIterable<{
    data: unknown;
    event?: string;
    id?: string;
    retry?: number;
  }>,
  options?: { heartbeatMs?: number },
  signal?: AbortSignal,
): Promise<void> {
  if (typeof res.sseInit !== 'function' || typeof res.sseSend !== 'function') {
    throw new Error(
      '[Axiomify] The active adapter does not implement SSE responses.',
    );
  }
  if (signal?.aborted || res.aborted) return;

  res.sseInit(options?.heartbeatMs);

  const iterator = source[Symbol.asyncIterator]();
  let aborted = Boolean(signal?.aborted || res.aborted);
  let abortResolve: (() => void) | null = null;
  const abortPromise = signal
    ? new Promise<'__aborted__'>((resolve) => {
        if (signal.aborted) {
          resolve('__aborted__');
          return;
        }
        abortResolve = () => {
          aborted = true;
          resolve('__aborted__');
        };
        signal.addEventListener('abort', abortResolve, { once: true });
      })
    : null;

  let finishedNormally = false;
  try {
    while (!aborted && !res.aborted) {
      const step = abortPromise
        ? await Promise.race([iterator.next(), abortPromise])
        : await iterator.next();
      if (step === '__aborted__' || aborted || res.aborted) break;
      if (step.done) {
        finishedNormally = true;
        break;
      }
      const item = step.value;
      const meta =
        item.id !== undefined || item.retry !== undefined
          ? { id: item.id, retry: item.retry }
          : undefined;
      res.sseSend(item.data, item.event, meta);
    }
  } finally {
    if (abortResolve && signal) {
      signal.removeEventListener('abort', abortResolve);
    }
    if (!finishedNormally && typeof iterator.return === 'function') {
      try {
        await iterator.return();
      } catch {
        // Ignore cleanup errors on aborted generators.
      }
    }
  }
}

// RFC 9110 §5.6.2 token characters (safe in headers, logs, and correlation IDs).
const REQUEST_ID_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_REQUEST_ID_LENGTH = 128;

/**
 * Validates and normalizes an inbound `X-Request-Id` header value.
 * Rejects multi-value arrays (takes element 0), oversized strings, or
 * characters outside the RFC token set (preventing CRLF/log injection),
 * falling back to `fallback()` when invalid or absent.
 */
export function sanitizeRequestId(
  raw: string | string[] | undefined,
  fallback: () => string,
): string {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (
    typeof candidate === 'string' &&
    candidate.length > 0 &&
    candidate.length <= MAX_REQUEST_ID_LENGTH &&
    REQUEST_ID_PATTERN.test(candidate)
  ) {
    return candidate;
  }
  return fallback();
}

/**
 * Resolves the true client IP when behind reverse proxies (RFC 7239 / XFF).
 *
 * Walks `X-Forwarded-For` right-to-left and returns the rightmost hop that
 * does NOT satisfy `isTrustedProxy` — preventing client-side XFF spoofing
 * when only trusted edge proxies are allowlisted. Fails closed to `directIp`
 * if `isTrustedProxy` is missing or rejects `directIp`.
 */
export function resolveClientIp(
  directIp: string,
  forwardedForHeader: string | string[] | undefined,
  isTrustedProxy?: (ip: string) => boolean,
): string {
  if (!isTrustedProxy || !directIp || !isTrustedProxy(directIp)) {
    return directIp;
  }
  if (!forwardedForHeader) {
    return directIp;
  }
  const raw = Array.isArray(forwardedForHeader)
    ? forwardedForHeader.join(',')
    : forwardedForHeader;
  if (!raw) return directIp;

  const hops = raw.split(',');
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i].trim();
    if (!hop) continue;
    if (!isTrustedProxy(hop)) {
      return hop;
    }
  }
  return directIp;
}
