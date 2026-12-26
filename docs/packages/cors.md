# @axiomify/cors

Standards-compliant Cross-Origin Resource Sharing (CORS) middleware for
Axiomify with fail-closed startup validation, strict preflight handling, and
safe `Vary` header merging.

## Install

```bash
npm install @axiomify/cors
```

## Export

- `useCors(app, options?)`

## Options

| Option                 | Type                                                                                                          | Default                                             | Description                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `origin`               | `boolean \| string \| RegExp \| Array<string \| RegExp> \| ((origin: string) => boolean \| Promise<boolean>)` | `'*'`                                               | Allowed origin rule. **Cannot be `'*'` or `true` when `credentials: true`.**                                  |
| `methods`              | `string \| string[]`                                                                                          | `['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE']` | Allowed HTTP methods returned in `Access-Control-Allow-Methods`.                                              |
| `allowedHeaders`       | `string \| string[]`                                                                                          | reflects `Access-Control-Request-Headers`           | Explicit allowlist of request headers permitted on cross-origin requests.                                     |
| `exposedHeaders`       | `string \| string[]`                                                                                          | `undefined`                                         | Response headers readable by browser JS via `Access-Control-Expose-Headers`.                                  |
| `credentials`          | `boolean`                                                                                                     | `false`                                             | Emits `Access-Control-Allow-Credentials: true` for cookie/Authorization cross-origin requests.                |
| `maxAge`               | `number`                                                                                                      | `undefined`                                         | Preflight cache duration in seconds (`Access-Control-Max-Age`).                                               |
| `preflightContinue`    | `boolean`                                                                                                     | `false`                                             | When `false`, terminates `OPTIONS` preflight requests immediately with `optionsSuccessStatus`.                |
| `optionsSuccessStatus` | `number`                                                                                                      | `204`                                               | HTTP status code returned for handled `OPTIONS` preflight responses.                                          |
| `strictPreflight`      | `boolean`                                                                                                     | `false`                                             | Rejects disallowed origins or methods on preflight instead of silently omitting CORS headers.                 |
| `allowPrivateNetwork`  | `boolean`                                                                                                     | `false`                                             | Responds to `Access-Control-Request-Private-Network: true` with `Access-Control-Allow-Private-Network: true`. |
| `varyOnRequestHeaders` | `boolean`                                                                                                     | `true`                                              | Appends `Access-Control-Request-Headers` to `Vary` when reflecting requested headers.                         |

## Production Example

```ts
import { Axiomify } from '@axiomify/core';
import { useCors } from '@axiomify/cors';

const app = new Axiomify();

useCors(app, {
  origin: ['https://app.example.com', 'https://admin.example.com'],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token'],
  exposedHeaders: ['X-Request-Id', 'X-RateLimit-Remaining'],
  maxAge: 600,
  strictPreflight: true,
});
```

## Security Guarantees & Failure Modes

- **Fail-closed credentials validation:** Combining `credentials: true` with `origin: '*'` or `origin: true` (reflect-all) throws at startup. Credentialed CORS requires an explicit origin allowlist, regex, or predicate function.
- **No `null` origin reflection:** Even when `origin: true` is used for non-credentialed APIs, missing or literal `Origin: null` headers (sandboxed iframes / `file://` pages) are never reflected.
- **Safe `Vary` merging:** Existing `Vary` values (e.g. `Accept-Encoding` from `@axiomify/compress` or `@axiomify/static`) are preserved and deduplicated alongside `Origin` so intermediate CDNs never poison cached responses across origins.
- **Origin header injection prevention:** Untrusted origins containing CR/LF/NUL characters are rejected before calling `res.header()`.
