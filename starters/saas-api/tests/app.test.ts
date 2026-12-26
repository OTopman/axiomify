import { createTestClient } from '@axiomify/testing';
import { describe, expect, it } from 'vitest';
import { createSaaSApp } from '../src/index';

describe('SaaS API starter', () => {
  it('registers users with scrypt, enforces JWT + RBAC, and issues CSRF tokens', async () => {
    const { app, tokenStore } = createSaaSApp();
    const client = createTestClient(app);

    try {
      const regAdmin = await client.post('/api/v1/auth/register', {
        body: {
          email: 'admin@acme.test',
          password: 'super-secure-password',
          tenantId: 'acme',
          role: 'admin',
        },
      });
      expect(regAdmin.statusCode).toBe(201);

      const login = await client.post('/api/v1/auth/login', {
        body: {
          email: 'admin@acme.test',
          password: 'super-secure-password',
        },
      });
      expect(login.statusCode).toBe(200);
      const token = login.json<{ data: { accessToken: string } }>().data
        .accessToken;

      const summary = await client.get('/api/v1/app/admin/summary', {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(summary.statusCode).toBe(200);
      expect(
        summary.json<{ data: { tenantId: string; userCount: number } }>().data,
      ).toEqual({
        tenantId: 'acme',
        userCount: 1,
      });

      const csrfRes = await client.get('/api/v1/app/csrf');
      expect(csrfRes.statusCode).toBe(200);
      expect(csrfRes.cookies.some((c) => c.name === 'ax_csrf')).toBe(true);
    } finally {
      tokenStore.close();
    }
  });
});
