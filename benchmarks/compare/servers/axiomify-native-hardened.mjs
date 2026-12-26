// Axiomify Native (uWebSockets.js) + Production Security Stack (Helmet + Security + RequestId)
import { createRequire } from 'node:module';
import { AUTH_TOKEN, getMemorySnapshot, USER_ZOD_SCHEMA } from '../shared.mjs';

const require = createRequire(import.meta.url);
const { Axiomify } = require('../../../packages/core/dist/index.js');
const { NativeAdapter } = require('../../../packages/native/dist/index.js');
const { useHelmet } = require('../../../packages/helmet/dist/index.js');
const { useSecurity } = require('../../../packages/security/dist/index.js');

const port = parseInt(process.argv[2] || '3203', 10);
const app = new Axiomify();
app.setSerializer(({ data }) => data);
app.enableRequestId();
useHelmet(app);
useSecurity(app);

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
