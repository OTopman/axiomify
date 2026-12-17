/**
 * Network, header-safety, and client-IP resolution helpers shared across
 * `@axiomify/core`, adapters (`@axiomify/native`, `@axiomify/serverless`),
 * and security plugins (`@axiomify/fingerprint`, `@axiomify/rate-limit`).
 */

/** Rejects CR, LF, and NUL to prevent HTTP response splitting (CWE-113). */
export const HEADER_INJECTION_PATTERN = /[\r\n\0]/;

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
