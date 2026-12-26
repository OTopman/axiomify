// HyperExpress (uWebSockets.js-based third-party Node.js framework)
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  STANDARD_SECURITY_HEADERS,
  USER_ZOD_SCHEMA,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
const HyperExpress = require('hyper-express');

const port = parseInt(process.argv[2] || '3204', 10);
const server = new HyperExpress.Server();

server.get('/ping', (_req, res) => {
  res.json({ ok: true, msg: 'pong' });
});

server.get('/users/:id/posts/:postId', (req, res) => {
  res.json({
    userId: req.path_parameters.id,
    postId: req.path_parameters.postId,
    include: String(req.query_parameters.include || ''),
    limit: Number(req.query_parameters.limit || '10'),
    sort: String(req.query_parameters.sort || 'asc'),
  });
});

server.post('/users', async (req, res) => {
  let parsed;
  try {
    parsed = await req.json();
  } catch {
    res.status(400).json({ error: 'Invalid JSON' });
    return;
  }
  const checked = USER_ZOD_SCHEMA.safeParse(parsed);
  if (!checked.success) {
    res.status(400).json({ error: 'Validation failed' });
    return;
  }
  res.status(201).json({ id: 'usr_1', ...checked.data });
});

server.get('/protected', (req, res) => {
  const reqId = nextRequestId(req.headers['x-request-id']);
  res.header('x-request-id', reqId);
  for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
    res.header(k, v);
  }
  if (req.headers['authorization'] !== AUTH_TOKEN) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  res.json({ user: 'u_42', ok: true });
});

server.get('/_mem', (_req, res) => {
  res.json(getMemorySnapshot());
});

await server.listen(port, '127.0.0.1');
process.stdout.write('READY\n');

process.on('SIGTERM', () => {
  server.close();
  process.exit(0);
});
