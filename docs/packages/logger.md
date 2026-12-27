# @axiomify/logger

Structured request/response logging for Axiomify with recursive key-based PII
masking and value-shape secret redaction.

## Install

```bash
npm install @axiomify/logger
```

## Export

- `useLogger(app, options?)`

## Options

| Option                   | Type                                                           | Default                                                                                    | Description                                                                                        |
| ------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `level`                  | `'trace' \| 'debug' \| 'info' \| 'warn' \| 'error' \| 'fatal'` | `'info'`                                                                                   | Minimum log level emitted; entries below this rank are dropped before formatting.                  |
| `beautify`               | `boolean`                                                      | `false`                                                                                    | Human-readable colored terminal output for local development (keep `false` for JSON logs in prod). |
| `sensitiveFields`        | `string[]`                                                     | built-in deny-list (`password`, `token`, `authorization`, `cookie`, `secret`, `apiKey`, …) | Additional field names recursively masked via `maskify-ts`.                                        |
| `includeHeaders`         | `boolean`                                                      | `false`                                                                                    | Include sanitized request headers in log records.                                                  |
| `includeParams`          | `boolean`                                                      | `false`                                                                                    | Include matched route parameters (`req.params`).                                                   |
| `includeQuery`           | `boolean`                                                      | `false`                                                                                    | Include parsed query parameters (`req.query`).                                                     |
| `includeBody`            | `boolean`                                                      | `false`                                                                                    | Include sanitized request body (`req.body`).                                                       |
| `includeResponseHeaders` | `boolean`                                                      | `false`                                                                                    | Include selected response headers in post-handler logs.                                            |
| `includeResponsePayload` | `boolean`                                                      | `false`                                                                                    | Include sanitized response payload (alias: `includePayload`).                                      |
| `includeState`           | `boolean`                                                      | `false`                                                                                    | Include sanitized `req.state` snapshot.                                                            |

## Production Example

```ts
import { Axiomify } from '@axiomify/core';
import { useLogger } from '@axiomify/logger';

const app = new Axiomify();

useLogger(app, {
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  beautify: process.env.NODE_ENV !== 'production',
  includeHeaders: false,
  includeParams: true,
  includeQuery: true,
  includeBody: false, // avoid logging raw user payloads in production
  sensitiveFields: ['password', 'token', 'authorization', 'ssn', 'creditCard'],
});
```

## Lifecycle & Redaction Defense-in-Depth

1. **`onRequest`** — records start time and logs request metadata (`requestId`, `method`, `path`, `ip`).
2. **`onPostHandler`** — computes duration in milliseconds and logs status code and response metadata.
3. **`onError`** — logs structured error details without emitting raw stack traces to HTTP clients.
4. **Two-layer PII & secret redaction:**
   - **Key-name deny-list** via `maskify-ts` masks configured and default sensitive field names recursively.
   - **Value-shape redaction** scans logged strings for JWT tokens (`eyJ...`), `Bearer <token>` values, ≥ 32-char hex secrets, and ≥ 40-char base64 blobs as defense-in-depth when credentials appear under unexpected keys.

## Pairing with External Loggers (Pino / Winston)

`@axiomify/core` accepts a custom `logger` implementing `{ debug, info, warn, error }` in `new Axiomify({ logger })` for framework-level diagnostics (route conflicts, validation fallbacks, hook errors). You can pass a Pino child logger directly to `new Axiomify({ logger: pinoInstance })` while using `useLogger()` for standardized HTTP access logging.
