// Koa + @koa/router
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  readNodeBody,
  STANDARD_SECURITY_HEADERS,
  USER_ZOD_SCHEMA,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
const Koa = require('koa');
const Router = require('@koa/router');

const port = parseInt(process.argv[2] || '3209', 10);
const app = new Koa();
const router = new Router();

router.get('/ping', (ctx) => {
  ctx.body = { ok: true, msg: 'pong' };
});

router.get('/users/:id/posts/:postId', (ctx) => {
  ctx.body = {
    userId: ctx.params.id,
    postId: ctx.params.postId,
    include: String(ctx.query.include || ''),
    limit: Number(ctx.query.limit || '10'),
    sort: String(ctx.query.sort || 'asc'),
  };
});

router.post('/users', async (ctx) => {
  const raw = await readNodeBody(ctx.req);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    ctx.status = 400;
    ctx.body = { error: 'Invalid JSON' };
    return;
  }
  const checked = USER_ZOD_SCHEMA.safeParse(parsed);
  if (!checked.success) {
    ctx.status = 400;
    ctx.body = { error: 'Validation failed' };
    return;
  }
  ctx.status = 201;
  ctx.body = { id: 'usr_1', ...checked.data };
});

router.get('/protected', (ctx) => {
  ctx.set('x-request-id', nextRequestId(ctx.headers['x-request-id']));
  for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
    ctx.set(k, v);
  }
  if (ctx.headers['authorization'] !== AUTH_TOKEN) {
    ctx.status = 401;
    ctx.body = { error: 'Unauthorized' };
    return;
  }
  ctx.body = { user: 'u_42', ok: true };
});

router.get('/_mem', (ctx) => {
  ctx.body = getMemorySnapshot();
});

app.use(router.routes());
app.use(router.allowedMethods());

const server = app.listen(port, '127.0.0.1', () => {
  process.stdout.write('READY\n');
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
