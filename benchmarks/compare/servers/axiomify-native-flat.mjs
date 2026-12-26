// Axiomify Native (uWebSockets.js) — flat serializer (byte-identical JSON payloads to all competitors)
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  STANDARD_SECURITY_HEADERS,
  USER_ZOD_SCHEMA,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
const { Axiomify } = require('../../../packages/core/dist/index.js');
const { NativeAdapter } = require('../../../packages/native/dist/index.js');

const port = parseInt(process.argv[2] || '3201', 10);
const app = new Axiomify();
app.setSerializer(({ data }) => data);

app.route({
  method: 'GET',
  path: '/ping',
  handler: (_req, res) => {
    res.send({ ok: true, msg: 'pong' });
  },
});

app.route({
  method: 'GET',
  path: '/users/:id/posts/:postId',
  handler: (req, res) => {
    const q = req.query;
    res.send({
      userId: req.params.id,
      postId: req.params.postId,
      include: String(q.include || ''),
      limit: Number(q.limit || '10'),
      sort: String(q.sort || 'asc'),
    });
  },
});

app.route({
  method: 'POST',
  path: '/users',
  schema: { body: USER_ZOD_SCHEMA },
  handler: (req, res) => {
    res.status(201).send({ id: 'usr_1', ...req.body });
  },
});

app.route({
  method: 'GET',
  path: '/protected',
  handler: (req, res) => {
    const reqId = nextRequestId(req.headers['x-request-id']);
    res.header('x-request-id', reqId);
    for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
      res.header(k, v);
    }
    if (req.headers['authorization'] !== AUTH_TOKEN) {
      res.status(401).send({ error: 'Unauthorized' });
      return;
    }
    res.send({ user: 'u_42', ok: true });
  },
});

app.route({
  method: 'GET',
  path: '/_mem',
  handler: (_req, res) => {
    res.send(getMemorySnapshot());
  },
});

const adapter = new NativeAdapter(app, { port, trustProxy: false });
adapter.listen(() => process.stdout.write('READY\n'));

process.on('SIGTERM', () => {
  adapter.close();
  process.exit(0);
});
