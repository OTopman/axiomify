# Axiomify Realtime API Starter

A native WebSocket + async-iterator SSE starter showcasing:

- Authenticated WebSocket room upgrades (`app.ws` with upgrade `plugins` and Zod `schema.message` validation)
- Async-iterator SSE event streaming (`res.sse()`)
- Zero-socket HTTP + WebSocket contract testing via `@axiomify/testing` (`createTestClient(app).ws(...)`)
- Graceful shutdown and Prometheus metrics

## Commands

```bash
npm install
npm run dev
npm test
npm run typecheck
```
