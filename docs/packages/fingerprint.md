# @axiomify/fingerprint

Server-side request fingerprinting middleware with HMAC-signed stateful device
cookies, confidence scoring, and trusted-proxy IP resolution.

> Server-side fingerprinting inspects HTTP/TLS-observable request signals. For
> advanced browser/device telemetry and anti-fraud scoring, pair with a client
> SDK.

## Install

```bash
npm install @axiomify/fingerprint
```

## Export

- `useFingerprint(app, options?)`

## Options

| Option              | Type                                                                               | Default     | Description                                                                                                                          |
| ------------------- | ---------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `algorithm`         | `'sha256' \| 'sha512' \| string`                                                   | `'sha256'`  | Hash algorithm used to derive `req.state.fingerprint` (validated against `crypto.getHashes()`).                                      |
| `salt`              | `string`                                                                           | `''`        | Server-side secret salt mixed into the fingerprint hash to prevent offline reversal.                                                 |
| `includeIp`         | `boolean`                                                                          | `true`      | Include resolved client IP in the fingerprint entropy. Set `false` for mobile networks or stricter privacy policies.                 |
| `includePath`       | `boolean`                                                                          | `false`     | Include `req.path` in the hash for path-scoped identifiers.                                                                          |
| `trustProxyHeaders` | `boolean`                                                                          | `false`     | Enable `X-Forwarded-For` / `X-Real-IP` resolution and infrastructure TLS hashes (`X-JA3-Fingerprint`, `CF-Bot-Management-JA3-Hash`). |
| `isTrustedProxy`    | `(ip: string) => boolean`                                                          | `undefined` | Recommended allowlist predicate passed to `@axiomify/core`'s `resolveClientIp()` when `trustProxyHeaders: true`.                     |
| `statefulCookie`    | `boolean \| { name?: string; maxAge?: number; secret?: string; secure?: boolean }` | `true`      | Issues and verifies an HMAC-signed `HttpOnly` device ID cookie (`ax_fp_id`) for high-confidence deduplication.                       |
| `cookieSecret`      | `string`                                                                           | ephemeral   | Secret for signing the stateful cookie. **Set a persistent ≥ 32-byte secret in multi-instance/production deployments.**              |
| `additionalHeaders` | `string[]`                                                                         | `[]`        | Extra lowercase request headers included in entropy calculation (e.g. `['x-device-id', 'x-tenant-id']`).                             |

## Production Example

```ts
import { Axiomify } from '@axiomify/core';
import { useFingerprint } from '@axiomify/fingerprint';

const app = new Axiomify();

useFingerprint(app, {
  algorithm: 'sha256',
  salt: process.env.FP_SALT!,
  cookieSecret: process.env.FP_COOKIE_SECRET!,
  includeIp: true,
  trustProxyHeaders: true,
  isTrustedProxy: (ip) => ip === '127.0.0.1' || ip.startsWith('10.'),
  additionalHeaders: ['x-device-id'],
});

app.route({
  method: 'GET',
  path: '/me',
  handler: (req, res) => {
    res.send({
      fingerprint: req.state.fingerprint,
      confidence: req.state.fingerprintConfidence,
    });
  },
});
```

## Request State Fields

- `req.state.fingerprint` — hex digest of collected signals
- `req.state.fingerprintData` — structured `FingerprintData` record
- `req.state.fingerprintConfidence` — numeric score (`0–100`) weighted across available signals (`serverId: 40`, `ja3: 20`, `userAgent: 12`, Client Hints, Accept headers, IP)

## Security & Failure Modes

- **Always pair `trustProxyHeaders: true` with `isTrustedProxy`:** Without `isTrustedProxy`, clients that bypass your load balancer can spoof `X-Forwarded-For` or `X-JA3-Fingerprint`.
- **Clustered / multi-instance deployments:** Supply an explicit `cookieSecret` (and `salt`) via environment/vault so all nodes verify the same signed `ax_fp_id` cookies; otherwise each worker generates an ephemeral random secret on boot.
- **Privacy compliance:** Treat fingerprints as pseudonymous user identifiers under GDPR/CCPA; disable `statefulCookie` or `includeIp` where consent policies require it.
