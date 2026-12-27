---
'@axiomify/auth': minor
'@axiomify/cache': minor
'@axiomify/cli': minor
'@axiomify/compress': minor
'@axiomify/core': minor
'@axiomify/cors': minor
'@axiomify/db': minor
'@axiomify/fingerprint': minor
'@axiomify/graphql': minor
'@axiomify/helmet': minor
'@axiomify/jobs': minor
'@axiomify/logger': minor
'@axiomify/metrics': minor
'@axiomify/native': minor
'@axiomify/observability': minor
'@axiomify/openapi': minor
'@axiomify/rate-limit': minor
'@axiomify/sdk-runtime': minor
'@axiomify/security': minor
'@axiomify/serverless': minor
'@axiomify/session': minor
'@axiomify/socket.io': minor
'@axiomify/static': minor
'@axiomify/studio-ui': minor
'@axiomify/testing': minor
'@axiomify/upload': minor
'@axiomify/vault': minor
'@axiomify/ws': minor
---

Deliver the Axiomify 7.3 release with full-workspace security hardening, core plugin encapsulation, native transport and ecosystem extensions, OpenTelemetry v3 support, and zero-compromise hot-path performance optimizations.

### Features & Ecosystem Enhancements

- **Core Plugin Encapsulation (`app.register`):** Scoped DI containers (`encapsulate: true/false`), route prefixes, and exact hook isolation (`onRequest`, `onPreHandler`, `onPostHandler`, `onError`, `onClose`) with zero hot-path overhead when unused.
- **Native Transport Enhancements (`@axiomify/native`):** Unix domain socket (`socketPath`) binding with safe stale-socket cleanup, rolling worker restarts (`SIGUSR2`), HTTP/2 trailing headers (`res.setTrailer()`), and typed async-iterable SSE streaming (`res.sse()`).
- **Auth & Security Extensions (`@axiomify/auth`, `@axiomify/security`, `@axiomify/helmet`):** Password hashing helpers (`scrypt` / PBKDF2), RBAC permission guards, TOTP 2FA, Redis-backed auth store, signed double-submit cookie CSRF protection (`useCsrf`), structured CSP directives with per-request cryptographic nonces, Permissions-Policy object configs, and `Reporting-Endpoints`.
- **Uploads, Static, GraphQL, OpenAPI & Testing:** Pluggable upload storage backends (`MemoryUploadStorage`, `StreamUploadStorage`, `DiskUploadStorage`), precompressed Brotli/Gzip serving in `@axiomify/static`, GraphQL Automatic Persisted Queries (APQ) and `graphql-transport-ws` subscriptions, OpenAPI 3.1 response examples/header schemas, WebSocket & streaming test helpers in `@axiomify/testing`, SDK `AbortSignal` / injectable `fetch` / Node `ws` header support, OpenTelemetry v3 & v2 dual compatibility in `@axiomify/core`, and new `graphql-api`, `realtime-api`, and `saas-api` starter kits.

### Performance Optimizations (Zero Security Compromises)

- **Zero-Promise Sync Fast-Path (`@axiomify/core`, `@axiomify/native`):** Synchronous-first `HookManager` with cached snapshots, straight-line `RequestDispatcher.handleMatchedRouteFast`, lazy `AbortController` creation, and direct sync uWS writes inside uWS's auto-corked `onHttp` callback.
- **Allocation-Minimal Request/Response (`@axiomify/native`):** Truly lazy `stream`, `state`, `headers`, `ip`, `query`, `params`, and `raw` accessors; callback-based single-chunk JSON body parsing preserving `maxBodySize` 413 enforcement; lazy `O(1)` header map with bounded validated header-name cache and fast CR/LF/NUL validation.
- **Single-Pass AJV & Stackless 400 Fast-Path (`@axiomify/core`):** Lazy AJV loading, allowlisted single-pass compiled AJV (`removeAdditional: true`) for pure-structural Zod v4 schemas, precomputed coercion plans, and stackless `400` responses when no `onError` hooks are registered.
- **Zero-Deopt Security Middleware (`@axiomify/helmet`, `@axiomify/security`):** Native `_applyHelmetFast` + late-header blocking (replacing per-request `Object.defineProperty` wrappers), synchronous `useSecurity` hook, combined default bot-UA regex, linear-time `<script>` / SVG sanitizers, and sound trigger-character guards.

### Security & Reliability Fixes

- Full-workspace security hardening across core, adapters, vault, studio, CLI, and SDK codegen, plus linear-time ReDoS fixes across `@axiomify/security` and `@axiomify/upload` and bundled self-contained worker sandboxing in `@axiomify/studio-ui`.
- Added Wycheproof JWT tests, cookie/query/body/static fuzzers, HTTP request-smuggling tests, and aligned `@axiomify/ws` room-authorization wire frames, tests, and docs to `{ event: 'error', message: 'Unauthorized', code: 'ROOM_JOIN_FORBIDDEN' }`.
