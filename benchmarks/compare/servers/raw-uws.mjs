// Raw uWebSockets.js baseline — measures Axiomify's true framework overhead over bare uWS.
import { createRequire } from 'node:module';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  STANDARD_SECURITY_HEADERS,
  USER_ZOD_SCHEMA,
} from '../shared.mjs';

const require = createRequire(import.meta.url);
const uWS = require('../../../node_modules/uWebSockets.js');

const port = parseInt(process.argv[2] || '3200', 10);
let listenSocket = null;

function readUwsBody(res, onDone) {
  let chunks = null;
  let aborted = false;
  res.onAborted(() => {
    aborted = true;
  });
  res.onData((ab, isLast) => {
    if (aborted) return;
    if (isLast && chunks === null) {
      onDone(Buffer.from(ab).toString('utf8'));
      return;
    }
    const copy = Buffer.from(ab.slice(0));
    if (chunks === null) chunks = [copy];
    else chunks.push(copy);
    if (isLast) {
      onDone(Buffer.concat(chunks).toString('utf8'));
    }
  });
}

uWS
  .App()
  .get('/ping', (res) => {
    const body = JSON.stringify({ ok: true, msg: 'pong' });
    res.cork(() => {
      res.writeStatus('200 OK');
      res.writeHeader('content-type', 'application/json');
      res.end(body);
    });
  })
  .get('/users/:id/posts/:postId', (res, req) => {
    const userId = req.getParameter(0);
    const postId = req.getParameter(1);
    const qs = new URLSearchParams(req.getQuery());
    const body = JSON.stringify({
      userId,
      postId,
      include: qs.get('include') || '',
      limit: Number(qs.get('limit') || '10'),
      sort: qs.get('sort') || 'asc',
    });
    res.cork(() => {
      res.writeStatus('200 OK');
      res.writeHeader('content-type', 'application/json');
      res.end(body);
    });
  })
  .post('/users', (res) => {
    readUwsBody(res, (raw) => {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        res.cork(() => {
          res.writeStatus('400 Bad Request');
          res.writeHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: 'Invalid JSON' }));
        });
        return;
      }
      const checked = USER_ZOD_SCHEMA.safeParse(parsed);
      if (!checked.success) {
        const body = JSON.stringify({ error: 'Validation failed' });
        res.cork(() => {
          res.writeStatus('400 Bad Request');
          res.writeHeader('content-type', 'application/json');
          res.end(body);
        });
        return;
      }
      const body = JSON.stringify({ id: 'usr_1', ...checked.data });
      res.cork(() => {
        res.writeStatus('201 Created');
        res.writeHeader('content-type', 'application/json');
        res.end(body);
      });
    });
  })
  .get('/protected', (res, req) => {
    const reqId = nextRequestId(req.getHeader('x-request-id'));
    const auth = req.getHeader('authorization');
    if (auth !== AUTH_TOKEN) {
      const body = JSON.stringify({ error: 'Unauthorized' });
      res.cork(() => {
        res.writeStatus('401 Unauthorized');
        res.writeHeader('content-type', 'application/json');
        res.writeHeader('x-request-id', reqId);
        for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
          res.writeHeader(k, v);
        }
        res.end(body);
      });
      return;
    }
    const body = JSON.stringify({ user: 'u_42', ok: true });
    res.cork(() => {
      res.writeStatus('200 OK');
      res.writeHeader('content-type', 'application/json');
      res.writeHeader('x-request-id', reqId);
      for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
        res.writeHeader(k, v);
      }
      res.end(body);
    });
  })
  .get('/_mem', (res) => {
    const body = JSON.stringify(getMemorySnapshot());
    res.cork(() => {
      res.writeStatus('200 OK');
      res.writeHeader('content-type', 'application/json');
      res.end(body);
    });
  })
  .listen('127.0.0.1', port, (token) => {
    if (!token) {
      console.error(`raw-uws failed to bind :${port}`);
      process.exit(1);
    }
    listenSocket = token;
    process.stdout.write('READY\n');
  });

process.on('SIGTERM', () => {
  if (listenSocket) uWS.us_listen_socket_close(listenSocket);
  process.exit(0);
});
