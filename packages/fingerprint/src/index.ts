import type {
  Axiomify,
  AxiomifyRequest,
  AxiomifyResponse,
} from '@axiomify/core';
import {
  parseCookieHeader,
  resolveClientIp,
  serializeCookie,
  signCookieValue,
  unsignCookieValue,
} from '@axiomify/core';
import { createHash, getHashes, randomBytes, randomUUID } from 'node:crypto';

export interface FingerprintData {
  version: string;
  ip: string;
  serverId?: string;
  ja3?: string;
  userAgent?: string;
  accept?: string;
  acceptLanguage?: string;
  acceptEncoding?: string;
  secChUa?: string;
  secChUaMobile?: string;
  secChUaPlatform?: string;
  secChUaFullVersionList?: string;
  secChUaModel?: string;
  secChUaArch?: string;
  secChUaBitness?: string;
  timezone?: string;
  dnt?: string;
  connection?: string;
  platform?: string;
  host?: string;
  deviceId?: string;
}

export interface FingerprintOptions {
  /**
   * The cryptographic hash algorithm used to generate the fingerprint.
   * @default 'sha256'
   * @example 'sha256', 'sha512'
   */
  algorithm?: 'sha256' | 'sha512' | string;

  /**
   * A secret string appended to the payload before hashing to prevent
   * reverse-engineering of the fingerprint generation.
   * @default ''
   */
  salt?: string;

  /**
   * Includes the client's IP address in the entropy payload.
   * Set to `false` for strict privacy compliance.
   * @default true
   */
  includeIp?: boolean;

  /**
   * Includes the requested URL path in the fingerprint hash.
   * Useful for creating path-specific rate limit identifiers.
   * @default false
   */
  includePath?: boolean;

  /**
   * When `true`, extracts the IP from `X-Forwarded-For`/`X-Real-IP` and automatically
   * sweeps for infrastructure-injected TLS hashes (e.g., `X-JA3-Fingerprint`).
   * @default false
   */
  trustProxyHeaders?: boolean;

  /**
   * Optional allowlist predicate passed to `@axiomify/core`'s `resolveClientIp()`
   * when `trustProxyHeaders` is `true`. Prevents spoofing of `X-Forwarded-For` /
   * `X-Real-IP` when direct connections bypass the edge proxy.
   */
  isTrustedProxy?: (ip: string) => boolean;

  /**
   * Enables native device deduplication by locking an HMAC-signed UUID in an
   * `HttpOnly` cookie. Accepts a boolean or a custom configuration object.
   * @default true
   */
  statefulCookie?:
    | boolean
    | { name?: string; maxAge?: number; secret?: string; secure?: boolean };

  /**
   * Secret key used to HMAC-sign the stateful fingerprint cookie (`ax_fp_id`).
   * Defaults to an ephemeral per-process secret (rotates on restart) if omitted.
   */
  cookieSecret?: string;

  /**
   * An array of custom HTTP headers to append as extra entropy sources.
   * @example ['x-tenant-id', 'x-app-version']
   * @default []
   */
  additionalHeaders?: string[];
}

const BASE_HEADER_MAP: Record<string, keyof FingerprintData> = {
  'user-agent': 'userAgent',
  accept: 'accept',
  'accept-language': 'acceptLanguage',
  'accept-encoding': 'acceptEncoding',
  'sec-ch-ua': 'secChUa',
  'sec-ch-ua-mobile': 'secChUaMobile',
  'sec-ch-ua-platform': 'secChUaPlatform',
  'sec-ch-ua-full-version-list': 'secChUaFullVersionList',
  'sec-ch-ua-model': 'secChUaModel',
  'sec-ch-ua-arch': 'secChUaArch',
  'sec-ch-ua-bitness': 'secChUaBitness',
  'x-timezone': 'timezone',
  dnt: 'dnt',
  connection: 'connection',
  host: 'host',
  // Auto-Capture Infrastructure Signatures
  'x-ja3-fingerprint': 'ja3',
  'cf-bot-management-ja3-hash': 'ja3',
  'x-device-id': 'deviceId',
};

const SIGNAL_WEIGHTS: Partial<Record<keyof FingerprintData, number>> = {
  serverId: 40,
  ja3: 20,
  userAgent: 12,
  acceptLanguage: 8,
  secChUaFullVersionList: 8,
  secChUaModel: 6,
  timezone: 6,
  ip: 8,
};

function normalizeHeader(
  value: string | string[] | undefined,
): string | undefined {
  if (!value) return undefined;
  const merged = Array.isArray(value) ? value.join(',') : value;
  return merged.trim().toLowerCase();
}

function normalizeIp(ip: string): string {
  if (!ip) return '0.0.0.0';
  if (ip.startsWith('::ffff:')) return ip.replace('::ffff:', '');
  if (ip === '::1') return '127.0.0.1';
  return ip;
}

function computeConfidence(data: FingerprintData): number {
  const base = 32;
  const score = Object.entries(SIGNAL_WEIGHTS).reduce((acc, [key, weight]) => {
    if (data[key as keyof FingerprintData]) return acc + (weight ?? 0);
    return acc;
  }, base);

  return Math.max(0, Math.min(98, score)); // Caps at 98%
}

function getTrustedIp(
  req: AxiomifyRequest,
  trustProxyHeaders: boolean,
  isTrustedProxy?: (ip: string) => boolean,
): string {
  const directIp = req.ip || '127.0.0.1';
  if (!trustProxyHeaders) return normalizeIp(directIp);

  if (isTrustedProxy) {
    if (!isTrustedProxy(directIp)) return normalizeIp(directIp);
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      return normalizeIp(resolveClientIp(directIp, xff, isTrustedProxy));
    }
    const realIp = normalizeHeader(req.headers['x-real-ip']);
    return normalizeIp(realIp || directIp);
  }

  const forwardedFor = normalizeHeader(req.headers['x-forwarded-for']);
  if (forwardedFor) {
    // M7 (CWE-290): X-Forwarded-For is appended left-to-right, so the
    // LEFT-MOST entry is the client-supplied (and therefore spoofable)
    // value. The RIGHT-MOST entry is the address seen by the closest
    // trusted hop, which is the only value a client cannot forge. Use it.
    const parts = forwardedFor
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const rightMost = parts[parts.length - 1];
    return normalizeIp(rightMost || directIp);
  }

  const realIp = normalizeHeader(req.headers['x-real-ip']);
  return normalizeIp(realIp || directIp);
}

function stableSortObject(
  input: Record<string, unknown>,
): Record<string, unknown> {
  return Object.keys(input)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = input[key];
      return acc;
    }, {});
}

export function useFingerprint(
  app: Axiomify,
  options: FingerprintOptions = {},
): void {
  const {
    algorithm = 'sha256',
    salt = '',
    includeIp = true,
    includePath = false,
    additionalHeaders = [],
    trustProxyHeaders = false,
    isTrustedProxy,
    statefulCookie = true,
    cookieSecret,
  } = options;

  if (!getHashes().includes(algorithm.toLowerCase())) {
    throw new Error(
      `[@axiomify/fingerprint] Unsupported hash algorithm "${algorithm}".`,
    );
  }

  const secretOption =
    (typeof statefulCookie === 'object' ? statefulCookie.secret : undefined) ??
    cookieSecret;
  if (
    !secretOption &&
    statefulCookie &&
    process.env.NODE_ENV === 'production'
  ) {
    console.warn(
      '[@axiomify/fingerprint] No cookieSecret provided; using an ephemeral process secret. ' +
        'Fingerprint cookies will not survive server restarts.',
    );
  }
  const hmacSecret = secretOption || randomBytes(32).toString('hex');

  app.addHook('onRequest', (req: AxiomifyRequest, res: AxiomifyResponse) => {
    let serverId: string | undefined;

    if (statefulCookie) {
      const cookieName =
        typeof statefulCookie === 'object' && statefulCookie.name
          ? statefulCookie.name
          : 'ax_fp_id';
      const maxAge =
        typeof statefulCookie === 'object' && statefulCookie.maxAge
          ? statefulCookie.maxAge
          : 31536000;

      const rawCookie = req.headers.cookie;
      const cookies = Array.isArray(rawCookie)
        ? rawCookie.join('; ')
        : (rawCookie ?? '');
      const rawCookieVal = parseCookieHeader(cookies)[cookieName];
      if (rawCookieVal) {
        const verified = unsignCookieValue(rawCookieVal, hmacSecret);
        if (verified.valid && verified.value) {
          serverId = verified.value;
        }
      }

      if (!serverId && res) {
        serverId = randomUUID();
        const signed = signCookieValue(serverId, hmacSecret);
        const forwardedProto = trustProxyHeaders
          ? normalizeHeader(req.headers['x-forwarded-proto'])
          : undefined;
        const isHttps =
          forwardedProto === 'https' || process.env.NODE_ENV === 'production';
        const secure =
          typeof statefulCookie === 'object' &&
          statefulCookie.secure !== undefined
            ? statefulCookie.secure
            : isHttps;
        const cookieOpts = {
          httpOnly: true,
          secure,
          sameSite: 'strict' as const,
          maxAge,
          path: '/',
        };
        if (typeof res.cookie === 'function') {
          res.cookie(cookieName, signed, cookieOpts);
        } else if (typeof res.header === 'function') {
          res.header(
            'Set-Cookie',
            serializeCookie(cookieName, signed, cookieOpts),
          );
        }
      }
    }

    const data: FingerprintData = {
      version: 'fp-v4',
      ip: includeIp
        ? getTrustedIp(req, trustProxyHeaders, isTrustedProxy)
        : 'ip-omitted',
      ...(serverId && { serverId }),
    };

    for (const [header, key] of Object.entries(BASE_HEADER_MAP)) {
      if (!trustProxyHeaders && (key === 'ja3' || key === 'deviceId')) continue;
      const normalized = normalizeHeader(req.headers[header]);
      if (normalized && !data[key]) {
        data[key] = normalized;
      }
    }

    for (const header of additionalHeaders) {
      const normalized = normalizeHeader(req.headers[header.toLowerCase()]);
      if (normalized) {
        (data as any)[header.toLowerCase()] = normalized;
      }
    }

    const payload = stableSortObject({
      ...data,
      ...(includePath ? { path: req.path } : {}),
      salt,
    });

    const fingerprint = createHash(algorithm)
      .update(JSON.stringify(payload))
      .digest('hex');

    req.state.fingerprint = fingerprint;
    req.state.fingerprintData = data;
    req.state.fingerprintConfidence = computeConfidence(data);
  });
}
