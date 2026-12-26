// Raw Node.js http.createServer baseline (live JSON.stringify — no pre-buffered cheat)
import http from 'node:http';
import {
  AUTH_TOKEN,
  getMemorySnapshot,
  nextRequestId,
  readNodeBody,
  STANDARD_SECURITY_HEADERS,
  USER_ZOD_SCHEMA,
} from '../shared.mjs';

const port = parseInt(process.argv[2] || '3205', 10);
const USER_POST_RE = /^\/users\/([^/]+)\/posts\/([^/]+)$/;

const server = http.createServer((req, res) => {
  const rawUrl = req.url || '/';
  const qIdx = rawUrl.indexOf('?');
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);

  if (req.method === 'GET' && pathname === '/ping') {
    const body = JSON.stringify({ ok: true, msg: 'pong' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
    return;
  }

  if (req.method === 'GET' && pathname === '/protected') {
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
    return;
  }

  if (req.method === 'GET' && pathname === '/_mem') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(getMemorySnapshot()));
    return;
  }

  if (req.method === 'GET') {
    const m = USER_POST_RE.exec(pathname);
    if (m) {
      const qs = new URLSearchParams(qIdx === -1 ? '' : rawUrl.slice(qIdx + 1));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          userId: m[1],
          postId: m[2],
          include: qs.get('include') || '',
          limit: Number(qs.get('limit') || '10'),
          sort: qs.get('sort') || 'asc',
        }),
      );
      return;
    }
  }

  if (req.method === 'POST' && pathname === '/users') {
    readNodeBody(req).then((raw) => {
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
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

server.listen(port, '127.0.0.1', () => process.stdout.write('READY\n'));

process.on('SIGTERM', () => server.close(() => process.exit(0)));
