# @axiomify/helmet

Security response headers for Axiomify apps, with startup-precompiled static
headers, structured CSP with per-request cryptographic nonces, structured
`Permissions-Policy`, `Reporting-Endpoints`, and late header stripping.

## Install

```bash
npm install @axiomify/helmet
```

## Export

- `useHelmet(app, options?)`

## Options

| Option                          | Type                                                     | Default                                                                 | Description                                                                                                            |
| ------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `contentSecurityPolicy`         | `string \| false \| ContentSecurityPolicyConfig`         | `"default-src 'self'; base-uri 'self'; frame-ancestors 'none'"`         | Static CSP string, `false` to disable, or structured `{ directives, reportOnly?, useNonce?, nonceDirectives? }`.       |
| `hsts`                          | `boolean \| { maxAge?, includeSubDomains?, preload? }`   | `true` (`max-age=15552000; includeSubDomains`)                          | `Strict-Transport-Security` header.                                                                                    |
| `permissionsPolicy`             | `string \| false \| Record<string, string[] \| boolean>` | `'geolocation=(), microphone=(), camera=()'`                            | `Permissions-Policy` header string or structured feature-to-allowlist map.                                             |
| `reportingEndpoints`            | `Record<string, string>`                                 | `undefined`                                                             | Emits standard `Reporting-Endpoints` header (`endpoint="https://..."`), validated against CR/LF/quote injection.       |
| `xContentTypeOptions`           | `boolean \| string`                                      | `'nosniff'`                                                             | `X-Content-Type-Options` header.                                                                                       |
| `xFrameOptions`                 | `boolean \| string`                                      | `'DENY'`                                                                | `X-Frame-Options` header.                                                                                              |
| `xXssProtection`                | `boolean \| string`                                      | `'0'`                                                                   | Disables legacy buggy browser XSS auditors in favor of CSP.                                                            |
| `referrerPolicy`                | `boolean \| string`                                      | `'no-referrer'`                                                         | `Referrer-Policy` header.                                                                                              |
| `crossOriginEmbedderPolicy`     | `string \| false`                                        | `'require-corp'`                                                        | `Cross-Origin-Embedder-Policy` header.                                                                                 |
| `crossOriginOpenerPolicy`       | `string \| false`                                        | `'same-origin'`                                                         | `Cross-Origin-Opener-Policy` header.                                                                                   |
| `crossOriginResourcePolicy`     | `string \| false`                                        | `'same-origin'`                                                         | `Cross-Origin-Resource-Policy` header.                                                                                 |
| `originAgentCluster`            | `boolean`                                                | `true`                                                                  | Emits `Origin-Agent-Cluster: ?1`.                                                                                      |
| `xRobotsTag`                    | `string \| false`                                        | `'noindex, nofollow'`                                                   | `X-Robots-Tag` header (recommended for APIs; set `false` for public HTML sites).                                       |
| `xDownloadOptions`              | `boolean \| string`                                      | `'noopen'`                                                              | `X-Download-Options` header.                                                                                           |
| `xPermittedCrossDomainPolicies` | `boolean \| string`                                      | `'none'`                                                                | `X-Permitted-Cross-Domain-Policies` header.                                                                            |
| `xDnsPrefetchControl`           | `boolean \| string`                                      | `'off'`                                                                 | `X-DNS-Prefetch-Control` header.                                                                                       |
| `removeHeaders`                 | `string[]`                                               | `['X-Powered-By', 'Server', 'X-AspNet-Version', 'X-AspNetMvc-Version']` | Headers removed during `onRequest` and again immediately before response commit (`send`/`sendRaw`/`stream`/`sseInit`). |
| `removePoweredBy`               | `boolean`                                                | `true`                                                                  | Ensures `X-Powered-By` is always included in `removeHeaders`.                                                          |

## Structured CSP with Nonces & Reporting

```ts
import { Axiomify } from '@axiomify/core';
import { useHelmet } from '@axiomify/helmet';

const app = new Axiomify();

useHelmet(app, {
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  contentSecurityPolicy: {
    directives: {
      'default-src': ["'self'"],
      'script-src': ["'self'"],
      'report-to': 'csp-endpoint',
      'upgrade-insecure-requests': true,
    },
    useNonce: true,
    nonceDirectives: ['script-src'],
    reportOnly: false,
  },
  permissionsPolicy: {
    camera: [],
    microphone: [],
    geolocation: ['self', 'https://maps.example.com'],
  },
  reportingEndpoints: {
    'csp-endpoint': 'https://reports.example.com/csp',
  },
});

app.route({
  method: 'GET',
  path: '/page',
  handler: (req, res) => {
    const nonce = req.state.cspNonce;
    res.sendRaw(
      `<script nonce="${nonce}">console.log('trusted')</script>`,
      'text/html; charset=utf-8',
    );
  },
});
```

## Reverse Proxy `Server` Header Note (Nginx / Caddy / Cloudflare)

`@axiomify/helmet` strips `Server` and `X-Powered-By` emitted by your Node.js
application (including headers added inside route handlers right before commit).
However, **an upstream reverse proxy cannot be prevented from injecting its own
`Server: nginx` header by application code alone** — the proxy appends or
overwrites that header after Axiomify's response leaves the process.

To hide or minimize the `Server` header behind Nginx:

```nginx
# 1. Built-in Nginx directive — removes the version number (`Server: nginx` instead of `Server: nginx/1.26.2`)
server_tokens off;

# 2. To remove the `Server` header completely, use the `headers-more` module (`ngx_http_headers_more_filter_module`):
more_clear_headers Server;
```

## Performance & Failure Modes

- All static header strings (including structured `permissionsPolicy`, `reportingEndpoints`, and non-nonce CSP) are serialized **once at startup** — zero per-request string concatenation on the default path.
- Per-request `randomBytes(16)` allocation only executes when `contentSecurityPolicy.useNonce` is `true`.
- Invalid directive names, quotes in `reportingEndpoints`, or CR/LF/NUL characters throw synchronously at startup rather than failing mid-request.
