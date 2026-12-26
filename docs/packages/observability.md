# @axiomify/observability

Zero-dependency request instrumentation for Axiomify: W3C Trace Context
(`traceparent`, `tracestate`, `baggage`) extraction and standards-compliant
`Server-Timing` header emission.

## Install

```bash
npm install @axiomify/observability
```

## Export

- `useObservability(app, options?)`

## Options

| Option         | Type      | Default | Description                                                                                                                   |
| -------------- | --------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `traceContext` | `boolean` | `true`  | Extracts `traceparent`, `tracestate`, and `baggage` headers into `req.state.traceContext`.                                    |
| `serverTiming` | `boolean` | `true`  | Attaches `req.state.timings` (`start(name, desc?)` -> `{ end() }`) and writes the `Server-Timing` header right before commit. |

## Production Example

```ts
import { Axiomify } from '@axiomify/core';
import { useObservability } from '@axiomify/observability';

const app = new Axiomify();

// Pair with OpenTelemetry OTLP export when running in distributed microservices
app.enableTracing();
useObservability(app, { traceContext: true, serverTiming: true });

app.route({
  method: 'GET',
  path: '/products/:id',
  handler: async (req, res) => {
    const dbTimer = req.state.timings.start('db', 'Postgres lookup');
    const product = await findProduct(req.params.id);
    dbTimer.end();

    const traceId = req.state.traceContext?.traceparent;
    res.send({ product, traceId });
  },
});
```

## Behavior & Security Notes

- **Automatic commit flush:** `Server-Timing` is written immediately before `send()`, `sendRaw()`, `stream()`, or `sseInit()` commits headers. Any spans started via `req.state.timings.start()` that were not explicitly `.end()`ed are finalized automatically at commit time alongside an overall `app;dur=...` metric.
- **Metric name sanitization:** Metric tokens and descriptions are validated/escaped per RFC 9110 / W3C Server Timing to prevent header injection.
- **Information disclosure caution:** Avoid placing sensitive SQL text, internal hostnames, or customer identifiers inside `Server-Timing` descriptions; disable `serverTiming` on public endpoints if internal latency breakdown should stay private (or expose it only to authenticated/internal callers).
- **OTLP / OpenTelemetry pairing:** `@axiomify/observability` has zero runtime dependencies and does not bootstrap an OpenTelemetry SDK on its own — call `app.enableTracing()` when exporting spans/metrics over OTLP.
