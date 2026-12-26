// Hapi 21 + Joi native validation
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  STANDARD_SECURITY_HEADERS,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
const Hapi = require('@hapi/hapi');
const Joi = require('joi');

const port = parseInt(process.argv[2] || '3211', 10);
const server = Hapi.server({ port, host: '127.0.0.1' });

const USER_JOI_SCHEMA = Joi.object({
  name: Joi.string().min(2).max(80).required(),
  email: Joi.string().email().required(),
  age: Joi.number().integer().min(18).max(120).required(),
  role: Joi.string().valid('admin', 'member', 'viewer').required(),
  tags: Joi.array().items(Joi.string().min(1).max(32)).max(10).required(),
  bio: Joi.string().max(300).optional(),
});

server.route([
  {
    method: 'GET',
    path: '/ping',
    handler: () => ({ ok: true, msg: 'pong' }),
  },
  {
    method: 'GET',
    path: '/users/{id}/posts/{postId}',
    handler: (request) => ({
      userId: request.params.id,
      postId: request.params.postId,
      include: String(request.query.include || ''),
      limit: Number(request.query.limit || '10'),
      sort: String(request.query.sort || 'asc'),
    }),
  },
  {
    method: 'POST',
    path: '/users',
    options: {
      validate: {
        payload: USER_JOI_SCHEMA,
        options: { stripUnknown: true },
        failAction: (_request, h) =>
          h.response({ error: 'Validation failed' }).code(400).takeover(),
      },
    },
    handler: (request, h) => h.response({ id: 'usr_1', ...request.payload }).code(201),
  },
  {
    method: 'GET',
    path: '/protected',
    handler: (request, h) => {
      const reqId = nextRequestId(request.headers['x-request-id']);
      const isAuthed = request.headers['authorization'] === AUTH_TOKEN;
      const resp = isAuthed
        ? h.response({ user: 'u_42', ok: true }).code(200)
        : h.response({ error: 'Unauthorized' }).code(401);
      resp.header('x-request-id', reqId);
      for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
        resp.header(k, v);
      }
      return resp;
    },
  },
  {
    method: 'GET',
    path: '/_mem',
    handler: () => getMemorySnapshot(),
  },
]);

await server.start();
process.stdout.write('READY\n');

process.on('SIGTERM', async () => {
  await server.stop();
  process.exit(0);
});
