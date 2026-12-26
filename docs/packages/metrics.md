# @axiomify/metrics

Prometheus text-format (`0.0.4`) HTTP and WebSocket metrics export for Axiomify,
featuring configurable latency histograms, bounded label cardinality, and
fail-closed production access controls.

## Install

```bash
npm install @axiomify/metrics
```

## Export

- `useMetrics(app, options?)`

## Options

| Option                    | Type                                                    | Default                                                     | Description                                                                                                      |
| ------------------------- | ------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `path`                    | `string`                                                | `'/metrics'`                                                | Endpoint path exposing the Prometheus scrape output.                                                             |
| `protect`                 | `(req: AxiomifyRequest) => boolean \| Promise<boolean>` | `undefined`                                                 | Custom authorization predicate for the metrics endpoint. Returns `403` when falsy.                               |
| `requireToken`            | `string`                                                | `undefined`                                                 | Shared secret expected in `X-Metrics-Token`, compared in constant time via SHA-256 + `crypto.timingSafeEqual`.   |
| `allowlist`               | `string[]`                                              | `undefined`                                                 | Exact IPv4/IPv6 addresses or CIDR blocks permitted to scrape metrics (e.g. `['10.0.0.0/8', '::1']`).             |
| `allowPublicInProduction` | `boolean`                                               | `false`                                                     | Explicitly permits unauthenticated `/metrics` scrapes when `NODE_ENV === 'production'`. Fails closed by default. |
| `buckets`                 | `number[]`                                              | `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]` | Upper bounds (in seconds) for the `http_request_duration_seconds` histogram.                                     |
| `maxSeries`               | `number`                                                | `5000`                                                      | Maximum distinct `(method, route, status)` series kept in memory before overflowing into `route="__overflow__"`. |
| `maxWsRooms`              | `number`                                                | `1000`                                                      | Maximum WebSocket rooms emitted individually before remaining rooms aggregate into `room="__overflow__"`.        |
| `wsManager`               | `{ getStats(): { connectedClients; rooms; ... } }`      | `undefined`                                                 | Optional `@axiomify/ws` manager to export connected client counts, message counters, and per-room gauges.        |

## Production Example

```ts
import { Axiomify } from '@axiomify/core';
import { useMetrics } from '@axiomify/metrics';

const app = new Axiomify();

useMetrics(app, {
  path: '/metrics',
  allowlist: ['10.0.0.0/8', '127.0.0.1'],
  requireToken: process.env.METRICS_SCRAPE_TOKEN,
  buckets: [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5],
  maxSeries: 2_000,
  maxWsRooms: 500,
});
```

## Exported Metrics

| Metric Family                   | Type      | Labels                            | Description                                                               |
| ------------------------------- | --------- | --------------------------------- | ------------------------------------------------------------------------- |
| `http_requests_total`           | counter   | `method`, `route`, `status`       | Total completed HTTP requests (including errors).                         |
| `http_request_duration_ms`      | counter   | `method`, `route`, `status`       | Cumulative request duration in milliseconds (retained for compatibility). |
| `http_request_duration_seconds` | histogram | `method`, `route`, `status`, `le` | Request latency histogram (`_bucket`, `_sum`, `_count`) in seconds.       |
| `ws_connected_clients`          | gauge     | —                                 | Live WebSocket connections (when `wsManager` is configured).              |
| `ws_messages_received_total`    | counter   | —                                 | Total WebSocket messages received (when exposed by `wsManager`).          |
| `ws_messages_sent_total`        | counter   | —                                 | Total WebSocket messages sent (when exposed by `wsManager`).              |
| `ws_room_clients`               | gauge     | `room`                            | Clients per WebSocket room, capped at `maxWsRooms`.                       |

## Security & Operational Notes

- **Fail-closed in production:** When `NODE_ENV === 'production'` and none of `protect`, `allowlist`, `requireToken`, or `allowPublicInProduction: true` is set, `/metrics` responds with `403 Forbidden`.
- **Constant-time token comparison:** `requireToken` hashes both supplied and expected values with SHA-256 before `timingSafeEqual`, preventing both timing leaks and length oracle leaks.
- **Cardinality protection:** Matched route templates (e.g. `/users/:id`) are used instead of raw URLs, unmatched 404 traffic collapses into `route="__unmatched__"`, and series growth beyond `maxSeries` overflows into `route="__overflow__"` so memory stays bounded under scanner floods.
