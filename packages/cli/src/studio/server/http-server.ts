/**
 * Studio HTTP Server — serves the Studio SPA, API endpoints, and
 * WebSocket connections using Node's built-in `node:http` module.
 *
 * Key design decisions:
 * - Uses `node:http` (not uWS) because the native adapter is optional
 * - Embeds the SPA as inline HTML (Phase 1 placeholder; Phase 2+ serves
 *   pre-built static assets from `studio/client/dist/`)
 * - Default port 4399; falls back to a random available port if busy
 * - CORS headers allow any origin (Studio is a local dev tool)
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, promises as fsPromises, readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { URL } from 'node:url';
import { StudioRouter } from './router';

export interface StudioServerOptions {
  /** Port to listen on. Falls back to random available port if busy. */
  port: number;
  /** The Studio API router with registered handlers. */
  router: StudioRouter;
  /** Callback invoked with the actual port and URL once the server is listening. */
  onReady?: (port: number, url: string) => void;
  /** Optional static fallback HTML. */
  indexHtml?: string;
  /** Optional override for the pre-built Studio UI directory (defaults to auto-discovery). */
  uiDistPath?: string;
  /** Optional security token to restrict API and WebSocket access. */
  token?: string;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

const FALLBACK_HTML = `<!DOCTYPE html>
<html>
<head>
  <title>Axiomify Studio</title>
</head>
<body>
  <div style="font-family: sans-serif; padding: 40px; text-align: center;">
    <h1>Axiomify Studio</h1>
    <p>Loading or build assets missing. Please run <code>npm run build</code> in the workspace.</p>
  </div>
</body>
</html>`;

/**
 * A tracked or cached index.html can outlive Vite's or Next.js content-hashed assets.
 * Only serve a production bundle when every local asset referenced by the
 * entry document exists; otherwise Studio shows the actionable fallback page.
 */
export function validateStudioBundle(directory: string): boolean {
  const indexPath = join(directory, 'index.html');
  if (!existsSync(indexPath)) return false;
  try {
    const html = readFileSync(indexPath, 'utf8');
    const assetReferences = [
      ...html.matchAll(
        /(?:src|href)=["']((?:\/assets\/|\/_next\/)[^"']+)["']/g,
      ),
    ].map((match) => match[1]);
    return (
      assetReferences.length > 0 &&
      assetReferences.every((reference) =>
        existsSync(join(directory, reference.slice(1))),
      )
    );
  } catch {
    return false;
  }
}

/**
 * Anti-DNS-rebinding guard. Studio binds to loopback only, so a legitimate
 * request's `Host` header must resolve to a loopback name. A malicious web
 * page that rebinds its own domain to 127.0.0.1 will still send its own
 * hostname in `Host`, so we reject any non-loopback Host outright. This is
 * the primary defense that prevents a page the developer merely visits from
 * driving Studio's privileged endpoints.
 */
const LOCAL_ORIGIN_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isAllowedLocalOrigin(
  origin: string | undefined,
): string | null {
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!LOCAL_ORIGIN_HOSTS.has(parsed.hostname.toLowerCase())) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  let hostname = hostHeader.trim().toLowerCase();
  if (hostname.startsWith('[')) {
    const closeIdx = hostname.indexOf(']');
    if (closeIdx === -1) return false;
    hostname = hostname.slice(1, closeIdx);
  } else if (hostname !== '::1') {
    const colonIdx = hostname.indexOf(':');
    if (colonIdx !== -1) {
      hostname = hostname.slice(0, colonIdx);
    }
  }
  return (
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
  );
}

export function timingSafeTokenEqual(
  supplied: string,
  expected: string,
): boolean {
  if (typeof supplied !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = createHash('sha256').update(supplied, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Helper to send a JSON response with standard headers.
 */
export function sendJson(
  res: ServerResponse,
  data: unknown,
  statusCode = 200,
): void {
  const req = (res as any).req;
  const allowedOrigin = isAllowedLocalOrigin(req?.headers?.origin);
  const body = JSON.stringify(data, (_, v) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

/**
 * Helper to read the request body as a string (bounded to MAX_BODY_BYTES).
 */
export function readBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * Creates and starts the Studio HTTP server.
 *
 * If the requested port is busy, the server automatically falls back to
 * a random available port (port 0 tells the OS to pick one). The actual
 * port is reported via the `onReady` callback.
 */
export function createStudioServer(options: StudioServerOptions): Server {
  const { router } = options;

  // Resolve the ui-dist path dynamically
  const pathsToTry = [
    join(__dirname, '../ui-dist'),
    join(__dirname, '../../ui-dist'),
    join(__dirname, '../../../ui-dist'),
    join(__dirname, '../../../../ui-dist'),
  ];
  let uiDistPath = '';
  if (options.uiDistPath) {
    if (validateStudioBundle(options.uiDistPath)) {
      uiDistPath = options.uiDistPath;
    }
  } else {
    for (const p of pathsToTry) {
      if (validateStudioBundle(p)) {
        uiDistPath = p;
        break;
      }
    }
  }

  const server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      // ── Anti-DNS-rebinding: reject non-loopback Host headers ────────────
      // Studio listens on 127.0.0.1 only; any request whose Host is not a
      // loopback name is either misrouted or a DNS-rebinding attempt.
      if (!isLoopbackHost(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: invalid Host header');
        return;
      }

      // Parse the request URL safely after validating Host.
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(
          req.url ?? '/',
          `http://${req.headers.host ?? 'localhost'}`,
        );
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request: invalid URL');
        return;
      }
      const pathname = parsedUrl.pathname;
      const method = (req.method ?? 'GET').toUpperCase();

      // ── CORS preflight ──────────────────────────────────────────────────
      if (method === 'OPTIONS') {
        const allowedOrigin = isAllowedLocalOrigin(req.headers.origin);
        const headers: Record<string, string> = {
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Max-Age': '86400',
          Vary: 'Origin',
        };
        if (allowedOrigin) {
          headers['Access-Control-Allow-Origin'] = allowedOrigin;
        }
        res.writeHead(204, headers);
        res.end();
        return;
      }

      // ── Studio API routes ────────────────────────────────────────────────
      const handler = router.match(method, pathname);
      if (handler) {
        // OTLP receiver endpoints are authenticated too: the instrumented app
        // sends `Authorization: Bearer <AXIOMIFY_STUDIO_TOKEN>` (see
        // @axiomify/core telemetry), so requiring the token here blocks other
        // local processes from injecting spoofed spans/logs.
        if (options.token) {
          const authHeader = req.headers['authorization'];
          const suppliedToken = authHeader?.startsWith('Bearer ')
            ? authHeader.substring(7)
            : '';
          if (!timingSafeTokenEqual(suppliedToken, options.token)) {
            sendJson(
              res,
              {
                error: 'Unauthorized',
                message: 'Valid Access Token is required.',
              },
              401,
            );
            return;
          }
        }

        try {
          await handler(req, res);
        } catch (err) {
          if (!res.headersSent) {
            sendJson(
              res,
              { error: 'Internal Studio Error', message: String(err) },
              500,
            );
          }
        }
        return;
      }

      // ── Static assets serving ──────────────────────────────────────────
      if (uiDistPath) {
        const resolvedPath = resolve(uiDistPath, '.' + normalize(pathname));
        const safePrefix = uiDistPath.endsWith(sep)
          ? uiDistPath
          : uiDistPath + sep;
        if (
          resolvedPath.startsWith(safePrefix) ||
          resolvedPath === uiDistPath
        ) {
          let fileExists = false;
          let isFile = false;
          try {
            const stat = await fsPromises.stat(resolvedPath);
            fileExists = true;
            isFile = stat.isFile();
          } catch {
            // ignore
          }

          if (fileExists && isFile) {
            const ext = extname(resolvedPath).toLowerCase();
            const contentType = MIME_TYPES[ext] || 'application/octet-stream';
            try {
              const data = await fsPromises.readFile(resolvedPath);
              const allowedOrigin = isAllowedLocalOrigin(req.headers.origin);
              const staticHeaders: Record<string, string | number> = {
                'Content-Type': contentType,
                'Content-Length': data.length,
                'Cache-Control': 'no-cache',
                Vary: 'Origin',
              };
              if (allowedOrigin) {
                staticHeaders['Access-Control-Allow-Origin'] = allowedOrigin;
              }
              res.writeHead(200, staticHeaders);
              res.end(data);
              return;
            } catch {
              res.writeHead(500, {
                'Content-Type': 'text/plain; charset=utf-8',
                'Cache-Control': 'no-store',
              });
              res.end('Internal Server Error');
              return;
            }
          }
        }
      }

      // Never return SPA HTML for a missing module, stylesheet, image, or
      // other asset. Browsers reject that response as a strict MIME mismatch.
      if (pathname.startsWith('/assets/') || pathname.startsWith('/_next/')) {
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          'Studio asset not found. Rebuild with npm run build:studio-ui.',
        );
        return;
      }

      // ── SPA fallback — serve index.html for all non-API paths ───────────
      // This enables client-side routing in the SPA.
      let indexHtml = options.indexHtml || FALLBACK_HTML;
      if (!options.indexHtml && uiDistPath) {
        try {
          indexHtml = await fsPromises.readFile(
            join(uiDistPath, 'index.html'),
            'utf8',
          );
        } catch {
          // ignore
        }
      }

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(indexHtml),
        'Cache-Control': 'no-store',
      });
      res.end(indexHtml);
    },
  );

  // Attempt to listen on the requested port; fall back to random if busy.
  listenWithFallback(server, options.port, options.onReady);

  return server;
}

/**
 * Tries to listen on `preferredPort`. If `EADDRINUSE`, retries on port 0
 * (OS-assigned random available port). The actual port is reported via
 * the `onReady` callback.
 */
function listenWithFallback(
  server: Server,
  preferredPort: number,
  onReady?: (port: number, url: string) => void,
): void {
  const startListening = (port: number, isRetry: boolean) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && !isRetry) {
        // Port is busy — fall back to a random available port.
        startListening(0, true);
      } else {
        // Unrecoverable error — propagate.
        throw err;
      }
    });

    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const url = `http://localhost:${actualPort}`;
      onReady?.(actualPort, url);
    });
  };

  startListening(preferredPort, false);
}
