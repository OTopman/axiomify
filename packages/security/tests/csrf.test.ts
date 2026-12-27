import { Axiomify } from '@axiomify/core';
import { createTestClient } from '@axiomify/testing';
import { describe, expect, it } from 'vitest';
import {
  createCsrfMiddleware,
  generateCsrfToken,
  useCsrf,
  useSecurity,
  verifyCsrfToken,
} from '../src/index';

const SECRET = 'a'.repeat(32);

describe('@axiomify/security — CSRF protection', () => {
  it('enforces a minimum 32-byte secret', () => {
    expect(() => generateCsrfToken('too-short')).toThrow(/at least 32 bytes/);
    expect(() => createCsrfMiddleware({ secret: 'short' })).toThrow(
      /at least 32 bytes/,
    );
  });

  it('generates and verifies HMAC-signed tokens with optional session binding', () => {
    const t1 = generateCsrfToken(SECRET, 'sess-1');
    expect(verifyCsrfToken(t1, SECRET, 'sess-1')).toBe(true);
    expect(verifyCsrfToken(t1, SECRET, 'sess-2')).toBe(false);
    expect(verifyCsrfToken(t1, 'b'.repeat(32), 'sess-1')).toBe(false);
    expect(verifyCsrfToken(`${t1}tampered`, SECRET, 'sess-1')).toBe(false);
    expect(verifyCsrfToken('not-a-token', SECRET, 'sess-1')).toBe(false);
  });

  it('issues a signed CSRF cookie on GET and enforces double-submit on POST', async () => {
    const app = new Axiomify();
    useCsrf(app, { secret: SECRET });

    app.route({
      method: 'GET',
      path: '/form',
      handler: (req, res) => {
        res.send({ token: req.state.csrfToken() });
      },
    });
    app.route({
      method: 'POST',
      path: '/submit',
      handler: (_req, res) => {
        res.send({ saved: true });
      },
    });

    const client = createTestClient(app);

    // Safe GET issues cookie + req.state.csrfToken()
    const getRes = await client.get('/form');
    expect(getRes.statusCode).toBe(200);
    const csrfCookie = getRes.cookies.find((c) => c.name === 'ax_csrf');
    expect(csrfCookie).toBeDefined();
    const token = getRes.json<{ data: { token: string } }>().data.token;
    expect(csrfCookie!.value).toBe(token);

    // POST without cookie/token -> 403
    const missingRes = await client.post('/submit', { body: { a: 1 } });
    expect(missingRes.statusCode).toBe(403);

    // POST with cookie only (missing header/body) -> 403
    const headerMissing = await client.post('/submit', {
      headers: { cookie: `ax_csrf=${token}` },
      body: { a: 1 },
    });
    expect(headerMissing.statusCode).toBe(403);

    // POST with forged cookie + matching header -> 403 (HMAC verification)
    const forged = await client.post('/submit', {
      headers: {
        cookie: 'ax_csrf=forgednonce.forgedsig',
        'x-csrf-token': 'forgednonce.forgedsig',
      },
      body: { a: 1 },
    });
    expect(forged.statusCode).toBe(403);

    // POST with valid cookie + matching header -> 200
    const okHeader = await client.post('/submit', {
      headers: {
        cookie: `ax_csrf=${token}`,
        'x-csrf-token': token,
      },
      body: { a: 1 },
    });
    expect(okHeader.statusCode).toBe(200);

    // POST with valid cookie + matching _csrf body field -> 200
    const okBody = await client.post('/submit', {
      headers: { cookie: `ax_csrf=${token}` },
      body: { _csrf: token, a: 1 },
    });
    expect(okBody.statusCode).toBe(200);

    // Sec-Fetch-Site: cross-site rejected even with valid token
    const crossSite = await client.post('/submit', {
      headers: {
        cookie: `ax_csrf=${token}`,
        'x-csrf-token': token,
        'sec-fetch-site': 'cross-site',
      },
      body: { a: 1 },
    });
    expect(crossSite.statusCode).toBe(403);
  });

  it('supports session binding, ignorePaths, and opt-in useSecurity({ csrf }) wiring', async () => {
    const app = new Axiomify();
    useSecurity(app, {
      botProtection: false,
      csrf: {
        secret: SECRET,
        getSessionId: (req) => String(req.headers['x-session-id'] ?? ''),
        ignorePaths: ['/webhooks/stripe'],
      },
    });

    app.route({
      method: 'GET',
      path: '/csrf',
      handler: (req, res) => res.send({ token: req.state.csrfToken() }),
    });
    app.route({
      method: 'POST',
      path: '/action',
      handler: (_req, res) => res.send({ ok: true }),
    });
    app.route({
      method: 'POST',
      path: '/webhooks/stripe',
      handler: (_req, res) => res.send({ received: true }),
    });

    const client = createTestClient(app);

    // Ignored webhook path bypasses CSRF
    const hookRes = await client.post('/webhooks/stripe', {
      body: { type: 'invoice.paid' },
    });
    expect(hookRes.statusCode).toBe(200);

    // Session-bound token cannot be replayed under a different session
    const s1Token = (
      await client.get('/csrf', { headers: { 'x-session-id': 'sess-A' } })
    ).json<{ data: { token: string } }>().data.token;

    const wrongSession = await client.post('/action', {
      headers: {
        'x-session-id': 'sess-B',
        cookie: `ax_csrf=${s1Token}`,
        'x-csrf-token': s1Token,
      },
      body: {},
    });
    expect(wrongSession.statusCode).toBe(403);

    const rightSession = await client.post('/action', {
      headers: {
        'x-session-id': 'sess-A',
        cookie: `ax_csrf=${s1Token}`,
        'x-csrf-token': s1Token,
      },
      body: {},
    });
    expect(rightSession.statusCode).toBe(200);
  });
});
