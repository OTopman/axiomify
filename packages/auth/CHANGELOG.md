# @axiomify/auth

## 7.3.0

### Minor Changes

- 29af4c1: Deliver the Axiomify 7.3 release with full-workspace security hardening, core plugin encapsulation, native transport and ecosystem extensions, OpenTelemetry v3 support, and zero-compromise hot-path performance optimizations.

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

### Patch Changes

- Updated dependencies [29af4c1]
  - @axiomify/core@7.3.0

## 7.2.0

### Minor Changes

- dd7faa4: Deliver the Axiomify 7.2 release featuring Studio script IntelliSense, pre-request execution sandbox, collection batch runner, and full mobile responsiveness.

  ### Studio UI enhancements
  - **Script Sandbox & IntelliSense**: Pre-request and test script execution in a secure sandbox with infinite loop timeout guards, and autocompletion for `$` and `axiomify` APIs.
  - **Dedicated Pre-Request Timeline**: Dedicated output inspection pane displaying execution duration, console logs, and real-time mutated headers/params/env variables.
  - **Environment Variables IntelliSense**: Interactive `{{variable}}` autocomplete popup across URL, header, and parameter inputs with live substitution previews.
  - **Collection Batch Runner**: Modal runner to execute all requests in a collection folder sequentially with progress tracking, assertion pass/fail summaries, and latency timelines.
  - **Sidebar Collapsed Tooltips**: Accessible floating tooltip badges displaying route categories and navigation labels on mouse hover and keyboard focus.
  - **Full Mobile Responsiveness**: Off-canvas slide-out navigation drawer with backdrop overlay for screens `<= 768px`, compact 32×32px header search trigger, 3-pane mobile segmented control (`Routes | Request | Response`) for Request Tester and WebSocket Tester (`Routes | Composer | Traffic`), and touch-scrolling data tables.

  ### Framework & Runtime updates
  - **Core Route Groups**: Inherit and thread scoped middleware/plugins onto nested WebSocket route definitions (`group.ws(...)`).
  - **CLI & Studio Server**: Support Next.js content-hashed bundles (`/_next/`), font MIME types (`.woff2`, `.woff`, `.ttf`), and strict 404s for missing chunks.
  - **SDK Runtime**: Exposed `BaseClient.prototype.request` as public to facilitate custom client extensions and contract testing without network binding.

  ### Documentation & Starters
  - Added recipes for **Tenant-Scoped Routes** and **Webhook Signature Validation**.
  - Added standalone **Serverless API Starter** (`starters/serverless-api/`) for Fetch/WinterCG runtimes.
  - Added contract testing guidelines for generated SDK integration testing with `@axiomify/testing`.

### Patch Changes

- Updated dependencies [dd7faa4]
  - @axiomify/core@7.2.0

## 7.1.0

### Minor Changes

- e8bc6ff: Deliver the Axiomify 7.1 feature and release-readiness update across the workspace.

  ### Compatibility and migration notes
  - Drop Node.js 20 support and require an active Node 22 or Node 24 release.
  - Return `UploadedFile[]` when multiple uploads use the same field instead of replacing earlier files; consumers of `req.files[field]` must handle `UploadedFile | UploadedFile[]`.

  ### Features and fixes
  - Add `@axiomify/observability` with incoming W3C trace-context propagation, request-scoped custom timings, and browser-visible `Server-Timing` instrumentation.
  - Add the cache, compression, database, session, and testing packages, including Redis-backed integrations, HTTP cache controls, transaction helpers, signed sessions, request injection, streaming assertions, and cookie-aware test clients.
  - Expand authentication with PBKDF2 API keys, asymmetric RS/ES JWT support, remote JWKS verification, OAuth 2.0/OIDC discovery, and PKCE flows.
  - Extend core with signed and unsigned cookie primitives, group-scoped hooks, deprecation utilities, safer dispatch and validation behavior, and correct defaulted optional-field schema handling.
  - Add native HTTP/2 with ALPN fallback, request timeouts, response/header hardening, RFC 9110 range responses, and cross-process WebSocket room delivery through Redis.
  - Expand the CLI with database manifest commands, OpenAPI 3.1 validation, route snapshots and diffs, SDK generation improvements, richer diagnostics, and substantially smaller packed artifacts.
  - Upgrade Studio with request building and collections, playground intelligence, traffic recording and replay, contracts, profiling, tracing, logs, metrics, jobs, WebSocket tooling, privacy controls, and improved lazy-loaded bundles.
  - Add serverless cookie and SSE parity, streaming cleanup, and correct HEAD/null-body behavior; isolate SDK caches and in-flight GETs by effective headers; report OpenAPI conversion and security-reference warnings; and prevent job workers from exceeding concurrency while acquisitions are pending.
  - Preserve every file submitted to a multi-file upload field, expose repeated files as arrays, and clean partial uploads when request streams abort.
  - Clarify explicit jobs-worker startup and accurately document the Node compatibility requirements of the Fetch-based serverless adapter.
  - Source the Studio report version from the CLI package, render the sidebar badge from the current workspace release instead of stale hard-coded v1 values, and make documentation-link and package-policy validation portable in CI environments without ripgrep.
  - Encode Playground base URLs with JSON string serialization so quotes, backslashes, and control characters cannot produce malformed or injectable generated code.
  - Expand Studio and cross-package regression coverage for traffic profiling, request state and cookies, multipart uploads, streamed and SSE responses, OTLP retention, replay migration, runtime events, privacy controls, lifecycle reloads, OpenAPI fallbacks, SDK cache isolation, and database shutdown behavior.
  - Add starters, recipes, examples, migration guidance, package documentation, API-versioning and contract-testing guides, and community contribution templates; remove tracked Playground scratch files and generated example SDK output that should be recreated on demand.
  - Harden CI, CodeQL, release provenance, dependency policy, package validation, documentation-link checks, package-size limits, supported Node.js 22/24 verification, and strict test coverage gates.
  - Align internal dependency ranges and coordinated Changesets behavior so peer updates remain on the 7.x release line and publish consistently as 7.1.0.
  - Validate Studio's content-hashed production bundle before serving it and return a real asset 404 instead of falling through to HTML with an invalid JavaScript MIME type.

### Patch Changes

- Updated dependencies [e8bc6ff]
  - @axiomify/core@7.1.0

## 7.0.1

### Patch Changes

- af39365: Maintenance & Security Patch: Security audit hardening, header removal options, documentation reconciliation, and framework stability improvements.
- Updated dependencies [af39365]
  - @axiomify/core@7.0.1

## 7.0.0

### Major Changes

- Ten-feature expansion: first-class cookies + group-scoped hooks in core, five new packages (testing, compress, cache, session, db), asymmetric JWT/JWKS/API-key/OAuth auth strategies, cross-process WebSocket rooms, an HTTP/2 adapter, static Range requests, and CLI contract governance.

  ### New packages
  - **@axiomify/testing:** inject-style test client — no sockets, no adapter: `createTestClient(app)`, verb shorthands, production-identical serializer envelopes, cookie/SSE/stream capture, and `expectValidResponse()` for asserting responses against route Zod schemas.
  - **@axiomify/compress:** HTTP response compression on `node:zlib` — brotli/gzip/deflate with q-value negotiation, async compression off the event loop, streaming support, MIME/threshold/`no-transform` guards, and a `disableCompression` escape hatch. 206 responses are never compressed.
  - **@axiomify/cache:** always-on ETag/`If-None-Match` conditional GET plus an opt-in shared response cache with stale-while-revalidate, `cacheControl()`/`noCache` helpers, LRU memory + BYO-client Redis stores, and a DI invalidation API.
  - **@axiomify/session:** signed cookie sessions on core's new cookie layer — Proxy dirty tracking, `destroy()`/`regenerate()`/`touch()`/`save()`, rolling expiry, ≥32-byte secret enforcement with rotation, and Memory/Redis stores behind a `SessionStore` interface.
  - **@axiomify/db:** client-agnostic database integration — `createDatabaseModule()` (sync DI provide, async `ready`), duck-typed Prisma/Drizzle/pg/mysql2/better-sqlite3 support, `withTransaction()`, `dbHealthChecks()`, `dbShutdown()`, and the `axiomify.db.json`/`.mjs` manifest consumed by `axiomify db`.

  ### Core
  - **Cookies:** `req.cookies`, `res.cookie()`/`res.clearCookie()` (multiple `Set-Cookie` lines), `parseCookieHeader`/`serializeCookie` (secure-by-default, injection-hardened), and HMAC-SHA256 `signCookieValue`/`unsignCookieValue` with secret rotation. Implemented across the native, serverless and HTTP/2 adapters.
  - **Encapsulation:** `group.addHook()` — hooks scoped to a route group. `onPreHandler`/`onPostHandler` scope exactly to the group's routes (nested groups included); `onRequest`/`onError`/`onClose` scope by path prefix.
  - **Fix:** request validators now compile Zod schemas with `io: 'input'`, so bodies omitting `.default()` fields are no longer rejected by the AJV fast path.

  ### Extended packages
  - **auth:** RS256/384/512 + ES256/384 JWT via `node:crypto`, `JwksClient` (kid cache, cooldowns, confusion defence), `createApiKeyPlugin` (constant-time, sha256-only storage), and `createOAuthPlugin` (Authorization Code + PKCE, google/github/auth0/OIDC discovery, ID-token verification).
  - **ws:** `WsBroker` interface with `RedisWsBroker` (BYO ioredis/node-redis clients) and `MemoryWsBroker` — rooms, broadcasts and `getGlobalPresence()` now work across `listenClustered()` workers with echo-loop-free forwarding and refcounted subscriptions.
  - **native:** `Http2Adapter` on `node:http2` — ALPN `h2` + `http/1.1` fallback, opt-in `h2c`, full contract parity (cookies, SSE, streaming, graceful GOAWAY shutdown). uWS remains the HTTP/1.1 throughput path.
  - **static:** RFC 9110 single-range requests — `Accept-Ranges`, 206/`Content-Range` streamed slices, 416, `If-Range` validators.
  - **cli:** `routes --snapshot`/`--diff` (byte-deterministic surfaces, breaking-change exit codes for CI), `openapi --validate` (official OAS 3.1 schema + semantic lints), and `axiomify db migrate|seed|generate|status` (manifest-driven, `--dry-run`, ORM detection hints).

- 79513fb: Security hardening across the framework (remediation of a full security audit), new opt-in safety controls, and documentation reconciled with the implementation.

  ### Breaking changes
  - **cors:** `credentials: true` combined with `origin: true` (reflect-all) now throws at startup, matching the existing `origin: '*'` guard — credentialed CORS requires an explicit origin allowlist. With `origin: true`, a missing or literal `null` Origin is no longer reflected. _Migration: replace `origin: true` with an explicit string/array/RegExp/function allowlist when using credentials._
  - **upload:** uploaded content is now always validated by magic-byte sniffing and **fails closed** on undetectable content; a generic `image/*` accept rule no longer admits `image/svg+xml`. _Migration: list `image/svg+xml` explicitly to accept SVGs, or set `validateContent: false` to opt out for a route that genuinely needs opaque content._
  - **fingerprint:** when `trustProxyHeaders` is enabled, the client IP is now derived from the **right-most** `X-Forwarded-For` entry (closest trusted hop) instead of the client-spoofable left-most value. This changes derived IP/fingerprint values behind a proxy. _Migration: ensure Axiomify sits directly behind a trusted proxy when enabling this._
  - **cli / Studio:** the OTLP receiver endpoints now require the Studio bearer token; the Playground code-execution endpoint is disabled unless `AXIOMIFY_STUDIO_ALLOW_EXEC=true`; and non-loopback `Host` headers are rejected (anti-DNS-rebinding). The instrumented app already sends the token, so telemetry is unaffected.

  ### New features
  - **serverless:** new `ServerlessAdapter` options — `maxBodySize` (default 1 MiB; over-limit requests get `413`) and opt-in `trustProxy` (default `false`); generated request ids now use `crypto.randomUUID()`.
  - **graphql:** new `maxQueryLength` and `maxVariablesLength` options (default 10000) that reject oversized queries/variables before parsing.
  - **vault:** new opt-in `defaultDeny` policy mode plus a one-time warning when secrets are accessed with no policy configured; exports `UNKNOWN_CALLER` / `resolveConfidentCallerModuleName()` for fail-closed caller identification.
  - **logger:** value-shape secret masking — JWTs, `Bearer` tokens, and long hex/base64 blobs in logged payloads are masked (best-effort) in addition to key-name masking.

  ### Fixes
  - **cli / Studio:** fixed a path-traversal in the debugger source endpoint (realpath containment; removed the `node_modules` substring bypass) and added `.env`-write validation against newline/config injection.
  - **jobs:** strip control characters from logged error strings to prevent log forging.
  - **deps:** pin the `uWebSockets.js` git dependency to an immutable commit (`624987739d…`) instead of a mutable tag, and align `@axiomify/ws` to the same revision.
  - **examples:** removed hardcoded JWT/API secrets in favour of required env vars, and stopped tracking example vault files.

### Patch Changes

- Updated dependencies
- Updated dependencies [79513fb]
  - @axiomify/core@7.0.0

## 7.0.0

### Major Changes

- 79513fb: Security hardening across the framework (remediation of a full security audit), new opt-in safety controls, and documentation reconciled with the implementation.

  ### Breaking changes
  - **cors:** `credentials: true` combined with `origin: true` (reflect-all) now throws at startup, matching the existing `origin: '*'` guard — credentialed CORS requires an explicit origin allowlist. With `origin: true`, a missing or literal `null` Origin is no longer reflected. _Migration: replace `origin: true` with an explicit string/array/RegExp/function allowlist when using credentials._
  - **upload:** uploaded content is now always validated by magic-byte sniffing and **fails closed** on undetectable content; a generic `image/*` accept rule no longer admits `image/svg+xml`. _Migration: list `image/svg+xml` explicitly to accept SVGs, or set `validateContent: false` to opt out for a route that genuinely needs opaque content._
  - **fingerprint:** when `trustProxyHeaders` is enabled, the client IP is now derived from the **right-most** `X-Forwarded-For` entry (closest trusted hop) instead of the client-spoofable left-most value. This changes derived IP/fingerprint values behind a proxy. _Migration: ensure Axiomify sits directly behind a trusted proxy when enabling this._
  - **cli / Studio:** the OTLP receiver endpoints now require the Studio bearer token; the Playground code-execution endpoint is disabled unless `AXIOMIFY_STUDIO_ALLOW_EXEC=true`; and non-loopback `Host` headers are rejected (anti-DNS-rebinding). The instrumented app already sends the token, so telemetry is unaffected.

  ### New features
  - **serverless:** new `ServerlessAdapter` options — `maxBodySize` (default 1 MiB; over-limit requests get `413`) and opt-in `trustProxy` (default `false`); generated request ids now use `crypto.randomUUID()`.
  - **graphql:** new `maxQueryLength` and `maxVariablesLength` options (default 10000) that reject oversized queries/variables before parsing.
  - **vault:** new opt-in `defaultDeny` policy mode plus a one-time warning when secrets are accessed with no policy configured; exports `UNKNOWN_CALLER` / `resolveConfidentCallerModuleName()` for fail-closed caller identification.
  - **logger:** value-shape secret masking — JWTs, `Bearer` tokens, and long hex/base64 blobs in logged payloads are masked (best-effort) in addition to key-name masking.

  ### Fixes
  - **cli / Studio:** fixed a path-traversal in the debugger source endpoint (realpath containment; removed the `node_modules` substring bypass) and added `.env`-write validation against newline/config injection.
  - **jobs:** strip control characters from logged error strings to prevent log forging.
  - **deps:** pin the `uWebSockets.js` git dependency to an immutable commit (`624987739d…`) instead of a mutable tag, and align `@axiomify/ws` to the same revision.
  - **examples:** removed hardcoded JWT/API secrets in favour of required env vars, and stopped tracking example vault files.

### Patch Changes

- Updated dependencies [79513fb]
  - @axiomify/core@7.0.0

## 6.3.3

### Patch Changes

- b9d0c2b: - **@axiomify/core**: Add public, type-safe `.resolve()` API to `Axiomify` class to retrieve registered DI services cleanly.
  - **@axiomify/cli**: Minor robustness fix in Studio API package resolution error handling.
  - **@axiomify/cli**: Fix missing response body formatting (`[Empty Response Body]`) on status codes `>= 400` in the Request Tester by running the configured response serializer on mock responses.
  - **@axiomify/studio-ui**: Update Request Tester replay execution history to be displayed in descending chronological order (newest first).
  - **@axiomify/jobs**: Introduce a resilient, type-safe distributed queue and Saga transaction workflow coordination engine with background workers and native Studio console integration.
  - **@axiomify/vault**: Introduce a secure environment and configuration vault with envelope encryption, ABAC module policies, standard stream redaction, and git-guard checks.
  - **@axiomify/logger**: Expand configuration options with granular opt-in controls (`includeParams`, `includeQuery`, `includeBody`, `includeResponseHeaders`, `includeState`) and safe `BigInt` log serialization.
  - **@axiomify/native**: Hardened privileged internal APIs (`lockRoutes`, `getRawServer`, `registerShutdownCallback`) via strict `ADAPTER_LOCK_TOKEN` validation, simplified payload size limit rejections, and added a pre-built cached 504 Gateway Timeout response wrapper.
- Updated dependencies [b9d0c2b]
  - @axiomify/core@6.3.3

## 6.3.2

### Patch Changes

- 105da33: - **@axiomify/cli**: Fix missing response body formatting (`[Empty Response Body]`) on status codes `>= 400` in the Request Tester by running the configured response serializer on mock responses.
  - **@axiomify/studio-ui**: Update Request Tester replay execution history to be displayed in descending chronological order (newest first).
- Updated dependencies [105da33]
  - @axiomify/core@6.3.2

## 6.3.1

### Patch Changes

- 2637a16: Fix AJV validation failing with additional properties on default schemas by dynamically adjusting the `additionalProperties` mapping to match Zod's default/strict object semantics.
- Updated dependencies [2637a16]
  - @axiomify/core@6.3.1
