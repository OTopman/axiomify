// Express 5 + express.json()
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  STANDARD_SECURITY_HEADERS,
  USER_ZOD_SCHEMA,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
const express = require('express');

const port = parseInt(process.argv[2] || '3210', 10);
const app = express();
const jsonParser = express.json();

app.get('/ping', (_req, res) => {
  res.json({ ok: true, msg: 'pong' });
});

app.get('/users/:id/posts/:postId', (req, res) => {
  res.json({
    userId: req.params.id,
    postId: req.params.postId,
    include: String(req.query.include || ''),
    limit: Number(req.query.limit || '10'),
    sort: String(req.query.sort || 'asc'),
  });
});

app.post('/users', jsonParser, (req, res) => {
  const checked = USER_ZOD_SCHEMA.safeParse(req.body);
  if (!checked.success) {
    res.status(400).json({ error: 'Validation failed' });
    return;
  }
  res.status(201).json({ id: 'usr_1', ...checked.data });
});

app.get('/protected', (req, res) => {
  res.setHeader('x-request-id', nextRequestId(req.headers['x-request-id']));
  for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
    res.setHeader(k, v);
  }
  if (req.headers['authorization'] !== AUTH_TOKEN) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  res.json({ user: 'u_42', ok: true });
});

app.get('/_mem', (_req, res) => {
  res.json(getMemorySnapshot());
});

const server = app.listen(port, '127.0.0.1', () => {
  process.stdout.write('READY\n');
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
