import { Axiomify } from '@axiomify/core';
import { createTestClient } from '@axiomify/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  authorize,
  buildOtpAuthUri,
  generateTotp,
  generateTotpSecret,
  hashPassword,
  needsRehash,
  RedisTokenStore,
  requirePermissions,
  requireRoles,
  verifyPassword,
  verifyTotp,
  verifyTotpAsync,
} from '../src/index';

describe('@axiomify/auth — RedisTokenStore', () => {
  it('supports ioredis variadic set(key, val, "EX", ttl) style', async () => {
    const map = new Map<string, string>();
    const client = {
      setex: vi.fn(),
      set: vi.fn(async (k: string, v: string, mode: string, ttl: number) => {
        expect(mode).toBe('EX');
        expect(ttl).toBeGreaterThanOrEqual(1);
        map.set(k, v);
      }),
      get: vi.fn(async (k: string) => map.get(k) ?? null),
      del: vi.fn(async (k: string) => {
        map.delete(k);
      }),
    };

    const store = new RedisTokenStore(client, { prefix: 'tok:' });
    await store.save('jti-1', 60);
    expect(client.set).toHaveBeenCalledWith('tok:jti-1', '1', 'EX', 60);
    expect(await store.exists('jti-1')).toBe(true);
    await store.revoke('jti-1');
    expect(await store.exists('jti-1')).toBe(false);
  });

  it('supports redis@4 options-object set(key, val, { EX: ttl }) style', async () => {
    const map = new Map<string, string>();
    const client = {
      setEx: vi.fn(),
      set: vi.fn(async (k: string, v: string, opts: { EX: number }) => {
        expect(opts).toEqual({ EX: 120 });
        map.set(k, v);
      }),
      get: vi.fn(async (k: string) => map.get(k) ?? null),
      del: vi.fn(async (k: string) => {
        map.delete(k);
      }),
    };

    const store = new RedisTokenStore(client);
    await store.save('jti-2', 120);
    expect(client.set).toHaveBeenCalledWith('ax:tok:jti-2', '1', { EX: 120 });
    expect(await store.exists('jti-2')).toBe(true);
  });

  it('probes client style dynamically when neither setex nor setEx is present', async () => {
    const client = {
      set: vi.fn(async (_k: string, _v: string, arg: unknown) => {
        if (typeof arg === 'string') throw new Error('use object options');
      }),
      get: vi.fn(async () => '1'),
      del: vi.fn(async () => 1),
    };

    const store = new RedisTokenStore(client);
    await store.save('jti-3', 30);
    await store.save('jti-4', 30);
    // First call probes variadic (fails) then object (succeeds); second call uses cached object style directly.
    expect(client.set).toHaveBeenCalledTimes(3);
  });
});

describe('@axiomify/auth — scrypt password hashing', () => {
  it('hashes and verifies passwords in PHC format asynchronously', async () => {
    const hash = await hashPassword('correct-horse-battery-staple', {
      cost: 1024,
    });
    expect(hash).toMatch(
      /^\$scrypt\$ln=10,r=8,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/,
    );

    expect(await verifyPassword('correct-horse-battery-staple', hash)).toBe(
      true,
    );
    expect(await verifyPassword('wrong-password', hash)).toBe(false);
    expect(await verifyPassword('anything', 'malformed-hash')).toBe(false);
    expect(
      await verifyPassword('anything', '$scrypt$ln=99,r=8,p=1$aa$bb'),
    ).toBe(false);

    expect(needsRehash(hash, { cost: 1024 })).toBe(false);
    expect(needsRehash(hash, { cost: 32_768 })).toBe(true);
    expect(needsRehash('invalid')).toBe(true);
  });

  it('succeeds with default OWASP scrypt parameters (N=32768, r=8, p=1)', async () => {
    const hash = await hashPassword('super-secret-pass');
    expect(hash.startsWith('$scrypt$ln=15,r=8,p=1$')).toBe(true);
    expect(await verifyPassword('super-secret-pass', hash)).toBe(true);
    expect(needsRehash(hash)).toBe(false);
  });
});

describe('@axiomify/auth — RBAC / ABAC middleware', () => {
  function makeApp() {
    const app = new Axiomify();
    app.addHook('onRequest', (req) => {
      const userHeader = req.headers['x-test-user'];
      if (typeof userHeader === 'string') {
        req.state.user = JSON.parse(userHeader);
      }
    });

    app.route({
      method: 'GET',
      path: '/admin',
      plugins: [requireRoles(['admin', 'owner'])],
      handler: (_req, res) => res.send({ ok: true }),
    });

    app.route({
      method: 'POST',
      path: '/billing',
      plugins: [requirePermissions(['billing:read', 'billing:write'])],
      handler: (_req, res) => res.send({ ok: true }),
    });

    app.route({
      method: 'DELETE',
      path: '/items/:ownerId',
      plugins: [
        authorize((user, req) => user.id === (req.params as any).ownerId),
      ],
      handler: (_req, res) => res.send({ deleted: true }),
    });

    return createTestClient(app);
  }

  it('returns 401 when unauthenticated and 403 when role/permission/policy fails', async () => {
    const client = makeApp();

    expect((await client.get('/admin')).statusCode).toBe(401);
    expect(
      (
        await client.get('/admin', {
          headers: {
            'x-test-user': JSON.stringify({ id: 'u1', roles: ['viewer'] }),
          },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await client.get('/admin', {
          headers: {
            'x-test-user': JSON.stringify({ id: 'u1', roles: ['admin'] }),
          },
        })
      ).statusCode,
    ).toBe(200);

    // Permissions default to mode: 'all' and support OAuth scope strings
    expect(
      (
        await client.post('/billing', {
          headers: {
            'x-test-user': JSON.stringify({ id: 'u1', scope: 'billing:read' }),
          },
          body: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await client.post('/billing', {
          headers: {
            'x-test-user': JSON.stringify({
              id: 'u1',
              scope: 'billing:read billing:write',
            }),
          },
          body: {},
        })
      ).statusCode,
    ).toBe(200);

    // ABAC ownership policy
    expect(
      (
        await client.delete('/items/u2', {
          headers: { 'x-test-user': JSON.stringify({ id: 'u1' }) },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await client.delete('/items/u1', {
          headers: { 'x-test-user': JSON.stringify({ id: 'u1' }) },
        })
      ).statusCode,
    ).toBe(200);
  });
});

describe('@axiomify/auth — TOTP / MFA (RFC 6238)', () => {
  // RFC 6238 Appendix B test vector: ASCII "12345678901234567890" -> Base32 "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
  const RFC_SECRET_SHA1 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

  it('matches official RFC 6238 SHA-1 test vectors', () => {
    expect(
      generateTotp(RFC_SECRET_SHA1, {
        digits: 8,
        step: 30,
        algorithm: 'SHA1',
        timestamp: 59_000,
      }),
    ).toBe('94287082');
    expect(
      generateTotp(RFC_SECRET_SHA1, {
        digits: 8,
        step: 30,
        algorithm: 'SHA1',
        timestamp: 1_111_111_109_000,
      }),
    ).toBe('07081804');
  });

  it('generates secrets, builds otpauth URIs, and verifies codes with drift window & replay guard', async () => {
    const secret = generateTotpSecret();
    expect(secret.length).toBe(32); // 20 bytes = 160 bits = 32 Base32 chars

    const uri = buildOtpAuthUri({
      secret,
      issuer: 'Axiomify App',
      accountName: 'alice@example.com',
    });
    expect(uri).toContain('otpauth://totp/Axiomify%20App:alice%40example.com?');
    expect(uri).toContain(`secret=${secret}`);
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');

    const now = 1_700_000_000_000;
    const code = generateTotp(secret, { timestamp: now });
    expect(verifyTotp(secret, code, { timestamp: now })).toBe(true);
    // +1 step drift allowed with window: 1
    expect(
      verifyTotp(secret, code, { timestamp: now + 30_000, window: 1 }),
    ).toBe(true);
    // +2 step drift rejected with window: 1
    expect(
      verifyTotp(secret, code, { timestamp: now + 60_000, window: 1 }),
    ).toBe(false);

    // Replay guard blocks re-use of the same time-step counter
    const used = new Set<number>();
    const onMatch = (counter: number) => {
      if (used.has(counter)) return false;
      used.add(counter);
      return true;
    };
    expect(verifyTotp(secret, code, { timestamp: now, onMatch })).toBe(true);
    expect(verifyTotp(secret, code, { timestamp: now, onMatch })).toBe(false);

    // Async replay guard
    const asyncUsed = new Set<number>();
    const asyncOnMatch = async (counter: number) => {
      if (asyncUsed.has(counter)) return false;
      asyncUsed.add(counter);
      return true;
    };
    expect(
      await verifyTotpAsync(secret, code, {
        timestamp: now,
        onMatch: asyncOnMatch,
      }),
    ).toBe(true);
    expect(
      await verifyTotpAsync(secret, code, {
        timestamp: now,
        onMatch: asyncOnMatch,
      }),
    ).toBe(false);
  });

  it('covers password validation bounds, RBAC modes/extractors, and TOTP SHA256/SHA512 & invalid inputs', async () => {
    // Password parameter guards
    await expect(hashPassword(123 as any)).rejects.toThrow(/must be a string/);
    await expect(hashPassword('pw', { cost: 1000 })).rejects.toThrow(
      /power of two/,
    );
    await expect(hashPassword('pw', { cost: 512 })).rejects.toThrow(
      /between 2\^10/,
    );
    await expect(hashPassword('pw', { blockSize: 0 })).rejects.toThrow(
      /blockSize/,
    );
    await expect(hashPassword('pw', { parallelization: 0 })).rejects.toThrow(
      /parallelization/,
    );
    await expect(hashPassword('pw', { keyLength: 8 })).rejects.toThrow(
      /keyLength/,
    );
    await expect(hashPassword('pw', { saltLength: 8 })).rejects.toThrow(
      /saltLength/,
    );
    expect(await verifyPassword(123 as any, 'x')).toBe(false);
    expect(await verifyPassword('x', '$scrypt$ln=10,r=8,x=1$aa$bb')).toBe(
      false,
    );
    expect(await verifyPassword('x', '$scrypt$ln=10,r=8,p=1$!bad!$bb')).toBe(
      false,
    );

    // RBAC single string role, scopes array, permissions array, mode:'any'/'all', empty reqs, 401
    const app = new Axiomify();
    app.addHook('onRequest', (req) => {
      const h = req.headers['x-u'];
      if (typeof h === 'string') req.state.user = JSON.parse(h);
    });
    app.route({
      method: 'GET',
      path: '/r-single',
      plugins: [requireRoles('editor')],
      handler: (_req, res) => res.send({ ok: true }),
    });
    app.route({
      method: 'GET',
      path: '/r-all',
      plugins: [requireRoles(['a', 'b'], { mode: 'all' })],
      handler: (_req, res) => res.send({ ok: true }),
    });
    app.route({
      method: 'GET',
      path: '/p-any',
      plugins: [requirePermissions(['p1', 'p2'], { mode: 'any' })],
      handler: (_req, res) => res.send({ ok: true }),
    });
    app.route({
      method: 'GET',
      path: '/p-empty',
      plugins: [requirePermissions([])],
      handler: (_req, res) => res.send({ ok: true }),
    });
    app.route({
      method: 'GET',
      path: '/abac-unauth',
      plugins: [authorize(() => true)],
      handler: (_req, res) => res.send({ ok: true }),
    });

    const c = createTestClient(app);
    expect(
      (
        await c.get('/r-single', {
          headers: { 'x-u': JSON.stringify({ id: '1', role: 'editor' }) },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await c.get('/r-single', {
          headers: { 'x-u': JSON.stringify({ id: '1' }) },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await c.get('/r-all', {
          headers: { 'x-u': JSON.stringify({ id: '1', roles: ['a', 'b'] }) },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await c.get('/r-all', {
          headers: { 'x-u': JSON.stringify({ id: '1', roles: ['a'] }) },
        })
      ).statusCode,
    ).toBe(403);
    expect((await c.get('/p-any')).statusCode).toBe(401);
    expect(
      (
        await c.get('/p-any', {
          headers: {
            'x-u': JSON.stringify({ id: '1', permissions: ['p2'] }),
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await c.get('/p-any', {
          headers: { 'x-u': JSON.stringify({ id: '1', scopes: ['p1'] }) },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await c.get('/p-any', {
          headers: { 'x-u': JSON.stringify({ id: '1' }) },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await c.get('/p-empty', {
          headers: { 'x-u': JSON.stringify({ id: '1' }) },
        })
      ).statusCode,
    ).toBe(200);
    expect((await c.get('/abac-unauth')).statusCode).toBe(401);

    // TOTP SHA256 / SHA512 and invalid inputs
    const secret = generateTotpSecret(20);
    const code256 = generateTotp(secret, {
      algorithm: 'SHA256',
      digits: 8,
      timestamp: 1_700_000_000_000,
    });
    expect(code256).toHaveLength(8);
    expect(
      verifyTotp(secret, code256, {
        algorithm: 'SHA256',
        digits: 8,
        timestamp: 1_700_000_000_000,
      }),
    ).toBe(true);
    const code512 = generateTotp(secret, {
      algorithm: 'SHA512',
      timestamp: 1_700_000_000_000,
    });
    expect(
      verifyTotp(secret, code512, {
        algorithm: 'SHA512',
        timestamp: 1_700_000_000_000,
      }),
    ).toBe(true);
    expect(verifyTotp(secret, 'not-digits')).toBe(false);
    expect(await verifyTotpAsync(secret, 'not-digits')).toBe(false);
    expect(() => generateTotp('INVALID!BASE32')).toThrow();
  });
});
