// Polka (minimal Node.js http router)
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
const polka = require('polka');

const port = parseInt(process.argv[2] || '3206', 10);
const app = polka();

app.get('/ping', (_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, msg: 'pong' }));
});

app.get('/users/:id/posts/:postId', (req, res) => {
  const qs = new URLSearchParams(req.search ? req.search.slice(1) : '');
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      userId: req.params.id,
      postId: req.params.postId,
      include: qs.get('include') || '',
      limit: Number(qs.get('limit') || '10'),
      sort: qs.get('sort') || 'asc',
    }),
  );
});

app.post('/users', async (req, res) => {
  const raw = await readNodeBody(req);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid JSON' }));
    return;
  }
  const checked = USER_ZOD_SCHEMA.safeParse(parsed);
  if (!checked.success) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Validation failed' }));
    return;
  }
  res.writeHead(201, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'usr_1', ...checked.data }));
});

app.get('/protected', (req, res) => {
  const reqId = nextRequestId(req.headers['x-request-id']);
  const headers = {
    'content-type': 'application/json',
    'x-request-id': reqId,
    ...STANDARD_SECURITY_HEADERS,
  };
  if (req.headers['authorization'] !== AUTH_TOKEN) {
    res.writeHead(401, headers);
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }
  res.writeHead(200, headers);
  res.end(JSON.stringify({ user: 'u_42', ok: true }));
});

app.get('/_mem', (_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(getMemorySnapshot()));
});

app.listen(port, '127.0.0.1', () => process.stdout.write('READY\n'));

process.on('SIGTERM', () => app.server.close(() => process.exit(0)));
