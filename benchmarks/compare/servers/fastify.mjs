// Fastify 5 — with native AJV schema validation (removeAdditional: true) + fast-json-stringify
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  STANDARD_SECURITY_HEADERS,
  USER_JSON_SCHEMA,
  USER_RESPONSE_JSON_SCHEMA,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
const Fastify = require('fastify');
const addFormats = require('ajv-formats');

const port = parseInt(process.argv[2] || '3208', 10);

const fastify = Fastify({
  logger: false,
  ajv: {
    customOptions: {
      removeAdditional: true,
      coerceTypes: false,
    },
    plugins: [addFormats],
  },
});

fastify.get('/ping', (_req, reply) => {
  reply.send({ ok: true, msg: 'pong' });
});

fastify.get('/users/:id/posts/:postId', (req, reply) => {
  reply.send({
    userId: req.params.id,
    postId: req.params.postId,
    include: String(req.query.include || ''),
    limit: Number(req.query.limit || '10'),
    sort: String(req.query.sort || 'asc'),
  });
});

fastify.post(
  '/users',
  {
    schema: {
      body: USER_JSON_SCHEMA,
      response: { 201: USER_RESPONSE_JSON_SCHEMA },
    },
  },
  (req, reply) => {
    reply.code(201).send({ id: 'usr_1', ...req.body });
  },
);

fastify.get('/protected', (req, reply) => {
  reply.header('x-request-id', nextRequestId(req.headers['x-request-id']));
  for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
    reply.header(k, v);
  }
  if (req.headers['authorization'] !== AUTH_TOKEN) {
    reply.code(401).send({ error: 'Unauthorized' });
    return;
  }
  reply.send({ user: 'u_42', ok: true });
});

fastify.get('/_mem', (_req, reply) => {
  reply.send(getMemorySnapshot());
});

await fastify.listen({ port, host: '127.0.0.1' });
process.stdout.write('READY\n');

process.on('SIGTERM', async () => {
  await fastify.close();
  process.exit(0);
});
