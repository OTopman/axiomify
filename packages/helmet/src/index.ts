import {
  HEADER_INJECTION_PATTERN,
  isValidHeaderName,
  type Axiomify,
  type AxiomifyRequest,
  type AxiomifyResponse,
} from '@axiomify/core';
import { randomBytes } from 'node:crypto';

export interface ContentSecurityPolicyConfig {
  /**
   * Map of CSP directive names to values, e.g.
   * `{ 'default-src': ["'self'"], 'script-src': ["'self'"], 'upgrade-insecure-requests': true }`.
   */
  directives: Record<string, string | string[] | boolean>;
  /**
   * When true, emit `Content-Security-Policy-Report-Only` instead of enforcing.
   * @default false
   */
  reportOnly?: boolean;
  /**
   * Generate a cryptographically random 128-bit base64 nonce per request,
   * store it on `req.state.cspNonce`, and inject `'nonce-<value>'` into
   * `nonceDirectives` (defaults to `['script-src']`).
   * @default false
   */
  useNonce?: boolean;
  /**
   * Directives that receive `'nonce-<value>'` when `useNonce` is enabled.
   * @default ['script-src']
   */
  nonceDirectives?: string[];
}

export type PermissionsPolicyConfig = Record<string, string[] | boolean>;

export interface HelmetOptions {
  hsts?:
    | boolean
    | { maxAge?: number; includeSubDomains?: boolean; preload?: boolean };
  contentSecurityPolicy?: string | false | ContentSecurityPolicyConfig;
  xContentTypeOptions?: boolean | string;
  xFrameOptions?: boolean | string;
  xXssProtection?: boolean | string;
  referrerPolicy?: boolean | string;
  permissionsPolicy?: string | false | PermissionsPolicyConfig;
  /**
   * Emit the standard `Reporting-Endpoints` header (RFC 8941 / Reporting API),
   * e.g. `{ 'csp-endpoint': 'https://reports.example.com/csp' }`.
   */
  reportingEndpoints?: Record<string, string>;
  xDownloadOptions?: boolean | string;
  xPermittedCrossDomainPolicies?: boolean | string;
  xDnsPrefetchControl?: boolean | string;
  crossOriginEmbedderPolicy?: string | false;
  crossOriginOpenerPolicy?: string | false;
  crossOriginResourcePolicy?: string | false;
  originAgentCluster?: boolean;
  xRobotsTag?: string | false;
  removeHeaders?: string[];
  removePoweredBy?: boolean;
}

const VALID_DIRECTIVE_NAME = /^[a-zA-Z0-9-]+$/;
const VALID_ENDPOINT_NAME = /^[a-zA-Z0-9_-]+$/;
const NONCE_PLACEHOLDER = '__AXIOMIFY_CSP_NONCE__';

function assertSafeHeaderFragment(label: string, value: string): void {
  if (HEADER_INJECTION_PATTERN.test(value)) {
    throw new Error(
      `[@axiomify/helmet] Rejected CR/LF/NUL characters in ${label}.`,
    );
  }
}

function serializeCspDirectives(
  directives: Record<string, string | string[] | boolean>,
  nonceDirectives?: Set<string>,
): string {
  const parts: string[] = [];
  const seen = new Set<string>();

  for (const [rawKey, rawVal] of Object.entries(directives)) {
    const key = rawKey.trim().toLowerCase();
    if (!VALID_DIRECTIVE_NAME.test(key)) {
      throw new Error(
        `[@axiomify/helmet] Invalid CSP directive name: "${rawKey}"`,
      );
    }
    if (rawVal === false) continue;
    seen.add(key);

    if (rawVal === true) {
      if (nonceDirectives?.has(key)) {
        parts.push(`${key} 'nonce-${NONCE_PLACEHOLDER}'`);
      } else {
        parts.push(key);
      }
      continue;
    }

    const tokens = Array.isArray(rawVal) ? [...rawVal] : [rawVal];
    for (const token of tokens) {
      assertSafeHeaderFragment(`CSP directive "${key}"`, token);
    }
    if (nonceDirectives?.has(key)) {
      tokens.push(`'nonce-${NONCE_PLACEHOLDER}'`);
    }
    const serialized = tokens.join(' ').trim();
    parts.push(serialized ? `${key} ${serialized}` : key);
  }

  if (nonceDirectives) {
    for (const dir of nonceDirectives) {
      if (!seen.has(dir)) {
        parts.push(`${dir} 'nonce-${NONCE_PLACEHOLDER}'`);
      }
    }
  }

  return parts.join('; ');
}

function serializePermissionsPolicy(policy: PermissionsPolicyConfig): string {
  const entries: string[] = [];
  for (const [feature, allow] of Object.entries(policy)) {
    const key = feature.trim().toLowerCase();
    if (!VALID_DIRECTIVE_NAME.test(key)) {
      throw new Error(
        `[@axiomify/helmet] Invalid Permissions-Policy feature name: "${feature}"`,
      );
    }
    if (allow === false) {
      entries.push(`${key}=()`);
    } else if (allow === true) {
      entries.push(`${key}=*`);
    } else {
      const items = allow.map((origin) => {
        const trimmed = origin.trim();
        assertSafeHeaderFragment(`Permissions-Policy "${key}"`, trimmed);
        if (trimmed === 'self' || trimmed === '*' || trimmed === 'src') {
          return trimmed;
        }
        if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
          return trimmed;
        }
        return `"${trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      });
      entries.push(`${key}=(${items.join(' ')})`);
    }
  }
  return entries.join(', ');
}

function serializeReportingEndpoints(
  endpoints: Record<string, string>,
): string {
  const entries: string[] = [];
  for (const [name, url] of Object.entries(endpoints)) {
    if (!VALID_ENDPOINT_NAME.test(name)) {
      throw new Error(
        `[@axiomify/helmet] Invalid Reporting-Endpoints key: "${name}"`,
      );
    }
    assertSafeHeaderFragment(`Reporting-Endpoints "${name}"`, url);
    if (url.includes('"') || url.includes('\\')) {
      throw new Error(
        `[@axiomify/helmet] Invalid Reporting-Endpoints URL for "${name}": quotes and backslashes are not permitted.`,
      );
    }
    entries.push(`${name}="${url}"`);
  }
  return entries.join(', ');
}

function resolveOption(
  value: boolean | string | undefined,
  fallback: string,
): string | null {
  if (!value) return null;
  return typeof value === 'string' ? value : fallback;
}

export function useHelmet(app: Axiomify, options: HelmetOptions = {}): void {
  const {
    hsts = true,
    contentSecurityPolicy = "default-src 'self'; base-uri 'self'; frame-ancestors 'none'",
    xContentTypeOptions = 'nosniff',
    xFrameOptions = 'DENY',
    xXssProtection = '0',
    referrerPolicy = 'no-referrer',
    permissionsPolicy = 'geolocation=(), microphone=(), camera=()',
    reportingEndpoints,
    xDownloadOptions = 'noopen',
    xPermittedCrossDomainPolicies = 'none',
    xDnsPrefetchControl = 'off',
    crossOriginEmbedderPolicy = 'require-corp',
    crossOriginOpenerPolicy = 'same-origin',
    crossOriginResourcePolicy = 'same-origin',
    originAgentCluster = true,
    xRobotsTag = 'noindex, nofollow',
    removePoweredBy = true,
    removeHeaders = [
      'X-Powered-By',
      'Server',
      'X-AspNet-Version',
      'X-AspNetMvc-Version',
    ],
  } = options;

  // Precompute all static header tuples once at startup so the per-request
  // hot path performs simple loops with zero string building or allocations.
  const staticHeaders: Array<[string, string]> = [];

  const pushIf = (name: string, val: string | null | false | undefined) => {
    if (val) staticHeaders.push([name, val]);
  };

  pushIf(
    'X-Content-Type-Options',
    resolveOption(xContentTypeOptions, 'nosniff'),
  );
  pushIf('X-Frame-Options', resolveOption(xFrameOptions, 'DENY'));
  pushIf('X-XSS-Protection', resolveOption(xXssProtection, '0'));
  pushIf('Referrer-Policy', resolveOption(referrerPolicy, 'no-referrer'));
  pushIf('X-Download-Options', resolveOption(xDownloadOptions, 'noopen'));
  pushIf(
    'X-Permitted-Cross-Domain-Policies',
    resolveOption(xPermittedCrossDomainPolicies, 'none'),
  );
  pushIf('X-DNS-Prefetch-Control', resolveOption(xDnsPrefetchControl, 'off'));
  pushIf('Cross-Origin-Embedder-Policy', crossOriginEmbedderPolicy);
  pushIf('Cross-Origin-Opener-Policy', crossOriginOpenerPolicy);
  pushIf('Cross-Origin-Resource-Policy', crossOriginResourcePolicy);

  if (permissionsPolicy) {
    const serialized =
      typeof permissionsPolicy === 'string'
        ? permissionsPolicy.trim()
        : serializePermissionsPolicy(permissionsPolicy);
    if (serialized) staticHeaders.push(['Permissions-Policy', serialized]);
  }

  if (reportingEndpoints && Object.keys(reportingEndpoints).length > 0) {
    staticHeaders.push([
      'Reporting-Endpoints',
      serializeReportingEndpoints(reportingEndpoints),
    ]);
  }

  if (originAgentCluster) staticHeaders.push(['Origin-Agent-Cluster', '?1']);
  pushIf('X-Robots-Tag', xRobotsTag);

  if (hsts) {
    if (typeof hsts === 'boolean') {
      staticHeaders.push([
        'Strict-Transport-Security',
        'max-age=15552000; includeSubDomains',
      ]);
    } else {
      const maxAge = hsts.maxAge ?? 15552000;
      const includeSub =
        hsts.includeSubDomains !== false ? '; includeSubDomains' : '';
      const preload = hsts.preload ? '; preload' : '';
      staticHeaders.push([
        'Strict-Transport-Security',
        `max-age=${maxAge}${includeSub}${preload}`,
      ]);
    }
  }

  // CSP: static string OR structured directive object with optional per-request nonce
  let dynamicCspHeaderName: string | null = null;
  let dynamicCspTemplate: string | null = null;

  if (typeof contentSecurityPolicy === 'string') {
    if (contentSecurityPolicy) {
      staticHeaders.push(['Content-Security-Policy', contentSecurityPolicy]);
    }
  } else if (
    contentSecurityPolicy &&
    typeof contentSecurityPolicy === 'object'
  ) {
    const headerName = contentSecurityPolicy.reportOnly
      ? 'Content-Security-Policy-Report-Only'
      : 'Content-Security-Policy';
    if (contentSecurityPolicy.useNonce) {
      const rawDirs = contentSecurityPolicy.nonceDirectives ?? ['script-src'];
      const normalizedDirs = new Set<string>();
      for (const dir of rawDirs) {
        const clean = dir.trim().toLowerCase();
        if (!VALID_DIRECTIVE_NAME.test(clean)) {
          throw new Error(
            `[@axiomify/helmet] Invalid CSP nonce directive name: "${dir}"`,
          );
        }
        normalizedDirs.add(clean);
      }
      dynamicCspHeaderName = headerName;
      dynamicCspTemplate = serializeCspDirectives(
        contentSecurityPolicy.directives,
        normalizedDirs,
      );
    } else {
      const serialized = serializeCspDirectives(
        contentSecurityPolicy.directives,
      );
      if (serialized) staticHeaders.push([headerName, serialized]);
    }
  }

  const headersToRemove = removePoweredBy
    ? Array.from(new Set([...removeHeaders, 'X-Powered-By']))
    : [...removeHeaders];

  // Validate all static startup headers ONCE at registration time (fail-fast
  // against CR/LF/NUL or invalid RFC 9110 header names) and precompute both
  // the immutable tuple list and lookup map for zero-allocation adapter fast-paths.
  const prevalidatedTuples: Array<readonly [string, string, string]> = [];
  const staticHeaderMap: Record<string, string> = Object.create(null);
  for (let i = 0; i < staticHeaders.length; i++) {
    const [name, val] = staticHeaders[i];
    if (!isValidHeaderName(name) || HEADER_INJECTION_PATTERN.test(val)) {
      throw new Error(
        `[@axiomify/helmet] Rejected invalid header name or CR/LF/NUL value for "${name}".`,
      );
    }
    const lower = name.toLowerCase();
    prevalidatedTuples.push([lower, name, val]);
    staticHeaderMap[lower] = val;
  }

  const blockedHeaderSet: ReadonlySet<string> | null =
    headersToRemove.length > 0
      ? new Set(headersToRemove.map((h) => h.toLowerCase()))
      : null;

  app.addHook('onRequest', (req: AxiomifyRequest, res: AxiomifyResponse) => {
    const applyFast = (
      res as unknown as {
        _applyHelmetFast?: (
          tuples: readonly (readonly [string, string, string])[],
          map: Record<string, string>,
          blocked: ReadonlySet<string> | null,
        ) => void;
      }
    )._applyHelmetFast;

    if (typeof applyFast === 'function') {
      // Adapter fast-path (e.g. NativeResponse): two pointer assignments,
      // zero per-request regex validation on startup constants, zero
      // Object.defineProperty V8 hidden-class deopts, zero closure allocations,
      // while preserving 100% identical late-header-stripping semantics on
      // send/sendRaw/stream/sseInit.
      applyFast.call(
        res,
        prevalidatedTuples,
        staticHeaderMap,
        blockedHeaderSet,
      );

      if (dynamicCspHeaderName && dynamicCspTemplate) {
        const nonce = randomBytes(16).toString('base64');
        if (req.state) {
          req.state.cspNonce = nonce;
        }
        res.header(
          dynamicCspHeaderName,
          dynamicCspTemplate.replaceAll(NONCE_PLACEHOLDER, nonce),
        );
      }
      return;
    }

    // Generic fallback for custom / mock AxiomifyResponse implementations.
    for (let i = 0; i < staticHeaders.length; i++) {
      res.header(staticHeaders[i][0], staticHeaders[i][1]);
    }

    if (dynamicCspHeaderName && dynamicCspTemplate) {
      const nonce = randomBytes(16).toString('base64');
      if (req.state) {
        req.state.cspNonce = nonce;
      }
      res.header(
        dynamicCspHeaderName,
        dynamicCspTemplate.replaceAll(NONCE_PLACEHOLDER, nonce),
      );
    }

    if (headersToRemove.length === 0) return;

    const stripHeaders = () => {
      for (let i = 0; i < headersToRemove.length; i++) {
        res.removeHeader(headersToRemove[i]);
      }
    };

    stripHeaders();

    for (const method of ['send', 'sendRaw', 'stream', 'sseInit'] as const) {
      const original = res[method];
      if (typeof original !== 'function') continue;
      Object.defineProperty(res, method, {
        configurable: true,
        value: function helmetStrippedMethod(
          this: AxiomifyResponse,
          ...args: unknown[]
        ) {
          stripHeaders();
          return (original as (...values: unknown[]) => unknown).apply(
            this,
            args,
          );
        },
      });
    }
  });
}
