# Axiomify roadmap

This is a living, community-facing priority list. It describes direction, not
a promise of delivery dates. Proposals remain open for discussion until their
API and compatibility story are clear.

## Recently delivered (`7.x`)

- **Plugin encapsulation & scoped DI** — `app.register(plugin, { prefix?, encapsulate? })` provides isolated child DI containers and hook scoping with zero overhead when unused.
- **Security & authentication completeness** — opt-in signed double-submit CSRF protection inside `@axiomify/security`, plus `RedisTokenStore`, async `scrypt` password hashing, RBAC/ABAC middleware (`requireRoles`, `requirePermissions`, `authorize`), and RFC 6238 TOTP MFA in `@axiomify/auth`.
- **Transport & edge parity** — Unix domain sockets (`socketPath`), HTTP/2 trailers (`setTrailer`), abort-safe async-iterator SSE (`res.sse`), and zero-`node:*` WinterCG compatibility for `@axiomify/serverless`.
- **Observability & runtime maturity** — Prometheus latency histograms and cardinality caps in `@axiomify/metrics`, CSP nonces and `Reporting-Endpoints` in `@axiomify/helmet`, pre-compressed `.br`/`.gz` asset negotiation in `@axiomify/static`, pluggable upload storage (`DiskUploadStorage`, `MemoryUploadStorage`, `StreamUploadStorage`) in `@axiomify/upload`, DataLoaders / Apollo APQ / opt-in batching / `graphql-transport-ws` subscriptions in `@axiomify/graphql`, and in-memory WebSocket testing (`client.ws()`) in `@axiomify/testing`.
- **Production starter kits** — deployable REST, Serverless, SaaS, Realtime, and GraphQL starters under [`starters/`](./starters/README.md).
- **Security & fuzz harnesses** — Wycheproof JWT/JWS attack-vector suite, HTTP smuggling/framing regression tests, and `fast-check` fuzz suites for body parsing, query parsing, static paths, and cookies.

## Deferred / Upstream-gated

- **HTTP/3 (QUIC)** — explicitly deferred until upstream `uWebSockets.js` stabilizes its QUIC JavaScript bindings. Production deployments needing HTTP/3 today should terminate QUIC at the edge proxy (Cloudflare, Envoy, Nginx QUIC, Caddy) and forward HTTP/1.1 or HTTP/2 over loopback/Unix domain sockets to `@axiomify/native`.
- **WebAuthn / Passkeys & SAML 2.0** — deferred to future community recipes or optional integrations rather than adding heavy dependencies to `@axiomify/auth`.

## Ongoing priorities

1. **Community recipes hub** — expanding runnable solutions in [`docs/recipes/`](./docs/recipes/README.md) for payments, multi-tenancy, and background processing.
2. **Expanded SDK target contract tests** — continuing cross-language codegen verification across TypeScript, Python, Go, Dart, Swift, and Kotlin targets.
3. **Performance regression tracking** — continuous benchmarking to guarantee zero hot-path overhead as capabilities evolve.

## How priorities move

A proposal moves forward when it has a clear user problem, a small compatible
API, an owner or contributors, tests, and documentation. Security fixes,
regressions, and ecosystem breakages take priority over this list.
