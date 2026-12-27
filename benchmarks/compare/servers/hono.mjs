// Hono (@hono/node-server)
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  STANDARD_SECURITY_HEADERS,
  USER_ZOD_SCHEMA,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
const { Hono } = require('hono');
const { serve } = require('@hono/node-server');

const port = parseInt(process.argv[2] || '3207', 10);
const app = new Hono();

app.get('/ping', (c) => c.json({ ok: true, msg: 'pong' }));

app.get('/users/:id/posts/:postId', (c) =>
  c.json({
    userId: c.req.param('id'),
    postId: c.req.param('postId'),
    include: c.req.query('include') || '',
    limit: Number(c.req.query('limit') || '10'),
    sort: c.req.query('sort') || 'asc',
  }),
);

app.post('/users', async (c) => {
  let parsed;
  try {
    parsed = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }
  const checked = USER_ZOD_SCHEMA.safeParse(parsed);
  if (!checked.success) {
    return c.json({ error: 'Validation failed' }, 400);
  }
  return c.json({ id: 'usr_1', ...checked.data }, 201);
});

app.get('/protected', (c) => {
  const reqId = nextRequestId(c.req.header('x-request-id'));
  c.header('x-request-id', reqId);
  for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
    c.header(k, v);
  }
  if (c.req.header('authorization') !== AUTH_TOKEN) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  return c.json({ user: 'u_42', ok: true });
});

app.get('/_mem', (c) => c.json(getMemorySnapshot()));

const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => {
  process.stdout.write('READY\n');
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
