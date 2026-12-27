# Axiomify GraphQL API Starter

A hardened GraphQL server starter showcasing:

- `@axiomify/graphql` with depth/alias/field abuse prevention and introspection disabled in production
- Per-request `loaders` factory to eliminate cross-request cache leakage
- Opt-in Apollo Automatic Persisted Queries (APQ v1)
- `graphql-transport-ws` WebSocket subscriptions tested in-memory with `@axiomify/testing`

## Commands

```bash
npm install
npm run dev
npm test
npm run typecheck
```
