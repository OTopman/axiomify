# Axiomify starter kits

Starter kits are small, deployable reference applications. Unlike the broad
`examples/` showcase, each starter has one production shape and documents the
operational choices it makes.

| Starter                            | Use it for                             | Includes                                                                                                    |
| ---------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [REST API](./rest-api)             | A secure JSON service                  | versioned routes, Zod contracts, request IDs, security middleware, rate limiting, tests, Docker             |
| [Serverless API](./serverless-api) | A Fetch-compatible edge/serverless API | zero-`node:*` WinterCG `Request`/`Response`, bounded body reads, Zod contracts, inject tests                |
| [SaaS API](./saas-api)             | Multi-tenant SaaS backend              | JWT + revocation store, scrypt passwords, RBAC, CSRF, encapsulated plugins, metrics, rate limiting, Docker  |
| [Realtime API](./realtime-api)     | WebSocket rooms + SSE streaming        | authenticated WS upgrades, Zod message validation, async-iterator SSE, in-memory WS tests, Docker           |
| [GraphQL API](./graphql-api)       | Hardened GraphQL service               | depth/alias abuse limits, per-request DataLoaders, Apollo APQ, `graphql-transport-ws` subscriptions, Docker |

Copy a starter into a new repository, replace the sample domain logic, and pin
all `@axiomify/*` dependencies to the same released version. Contributions for
additional starters should follow the recipe guidelines in
[`docs/recipes`](../docs/recipes/README.md).
