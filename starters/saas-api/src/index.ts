import {
  createAuthPlugin,
  hashPassword,
  MemoryTokenStore,
  requireRoles,
  signJwt,
  verifyPassword,
} from '@axiomify/auth';
import { Axiomify } from '@axiomify/core';
import { useCors } from '@axiomify/cors';
import { useHelmet } from '@axiomify/helmet';
import { useMetrics } from '@axiomify/metrics';
import { MemoryStore, useRateLimit } from '@axiomify/rate-limit';
import { useCsrf, useSecurity } from '@axiomify/security';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const port = Number(process.env.PORT ?? 3000);
const jwtSecret =
  process.env.JWT_SECRET ?? 'dev-jwt-secret-replace-with-32-byte-prod-key!!';
const csrfSecret =
  process.env.CSRF_SECRET ?? 'dev-csrf-secret-replace-with-32-byte-prod-key!';

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  roles: string[];
  tenantId: string;
}

export function createSaaSApp() {
  const app = new Axiomify({ strictSchema: true });
  // Swap to RedisTokenStore & RedisStore in multi-instance production deployments.
  const tokenStore = new MemoryTokenStore();
  const users = new Map<string, UserRecord>();

  app.enableRequestId();
  useHelmet(app);
  useSecurity(app, { botProtection: true });
  useCors(app, {
    origin: process.env.CORS_ORIGIN ? [process.env.CORS_ORIGIN] : [],
    credentials: Boolean(process.env.CORS_ORIGIN),
  });
  useRateLimit(app, { max: 120, windowMs: 60_000, store: new MemoryStore() });
  useMetrics(app, {
    path: '/metrics',
    requireToken: process.env.METRICS_TOKEN ?? 'dev-metrics-token',
  });

  app.route({
    method: 'GET',
    path: '/health',
    schema: { response: z.object({ status: z.literal('ok') }) },
    handler: (_req, res) => res.send({ status: 'ok' }),
  });

  // Public auth routes
  app.register(
    (scope) => {
      scope.route({
        method: 'POST',
        path: '/register',
        schema: {
          body: z.object({
            email: z.string().email(),
            password: z.string().min(10),
            tenantId: z.string().min(1),
            role: z.enum(['member', 'admin']).default('member'),
          }),
          response: z.object({ id: z.string(), email: z.string().email() }),
        },
        handler: async (req, res) => {
          const passwordHash = await hashPassword(req.body.password, {
            cost: process.env.NODE_ENV === 'test' ? 1024 : 32_768,
          });
          const user: UserRecord = {
            id: randomUUID(),
            email: req.body.email.toLowerCase(),
            passwordHash,
            roles: [req.body.role],
            tenantId: req.body.tenantId,
          };
          users.set(user.email, user);
          res.status(201).send({ id: user.id, email: user.email });
        },
      });

      scope.route({
        method: 'POST',
        path: '/login',
        schema: {
          body: z.object({
            email: z.string().email(),
            password: z.string().min(1),
          }),
          response: z.object({ accessToken: z.string() }),
        },
        handler: async (req, res) => {
          const user = users.get(req.body.email.toLowerCase());
          if (
            !user ||
            !(await verifyPassword(req.body.password, user.passwordHash))
          ) {
            res.status(401).send(null, 'Invalid credentials');
            return;
          }
          const jti = randomUUID();
          await tokenStore.save(jti, 3600);
          const accessToken = signJwt(
            {
              sub: user.id,
              email: user.email,
              roles: user.roles,
              tenantId: user.tenantId,
              jti,
            },
            { algorithm: 'HS256', secret: jwtSecret, expiresIn: 3600 },
          );
          res.send({ accessToken });
        },
      });
    },
    { prefix: '/api/v1/auth' },
  );

  // Authenticated tenant + admin routes with encapsulated CSRF on browser mutations
  const authMiddleware = createAuthPlugin({
    secret: jwtSecret,
    store: tokenStore,
  });

  app.register(
    (scope) => {
      useCsrf(scope as unknown as Axiomify, { secret: csrfSecret });

      scope.route({
        method: 'GET',
        path: '/csrf',
        schema: { response: z.object({ token: z.string() }) },
        handler: (req, res) => res.send({ token: req.state.csrfToken() }),
      });

      scope.route({
        method: 'GET',
        path: '/admin/summary',
        plugins: [authMiddleware, requireRoles('admin')],
        schema: {
          response: z.object({ tenantId: z.string(), userCount: z.number() }),
        },
        handler: (req, res) => {
          const user = req.state.user as { tenantId: string };
          const tenantUsers = [...users.values()].filter(
            (u) => u.tenantId === user.tenantId,
          );
          res.send({ tenantId: user.tenantId, userCount: tenantUsers.length });
        },
      });
    },
    { prefix: '/api/v1/app' },
  );

  return { app, tokenStore };
}

export const { app } = createSaaSApp();

if (require.main === module) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { NativeAdapter } =
    require('@axiomify/native') as typeof import('@axiomify/native');
  const adapter = new NativeAdapter(app, { port });
  adapter.listen(() => console.log(`SaaS API listening on :${port}`));
  adapter.gracefulShutdown({ timeoutMs: 10_000 });
}
