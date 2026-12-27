# Axiomify SaaS API Starter

A deployable multi-tenant SaaS backend showcasing:

- `@axiomify/auth` — async `scrypt` password hashing, HS256 JWT issuance/verification with revocation (`MemoryTokenStore` in dev; swap to `RedisTokenStore` in production), and `requireRoles` RBAC
- `@axiomify/security` — input sanitization + opt-in signed double-submit cookie CSRF protection (`useCsrf`)
- `@axiomify/helmet`, `@axiomify/cors`, `@axiomify/rate-limit`, `@axiomify/metrics`, and encapsulated `app.register()` modules
- Zero-socket contract tests via `@axiomify/testing`

## Commands

```bash
npm install
npm run dev
npm test
npm run typecheck
```
