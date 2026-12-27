import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  handlePostDebugSource,
  readSourceContext,
} from '../../src/studio/api/debugger';
import { handleSetAppBaseUrl } from '../../src/studio/api/ws-tester';
import {
  createStudioServer,
  isAllowedLocalOrigin,
  isLoopbackHost,
  readBody,
  sendJson,
  timingSafeTokenEqual,
} from '../../src/studio/server/http-server';
import { StudioRouter } from '../../src/studio/server/router';
import { handleWsProxyUpgrade } from '../../src/studio/server/ws-proxy';

function makeMockReq(
  body: string,
  headers: Record<string, string> = {},
): IncomingMessage {
  const stream = Readable.from([Buffer.from(body, 'utf8')]) as any;
  stream.headers = headers;
  stream.destroy = vi.fn();
  return stream as IncomingMessage;
}

function makeMockRes(req?: IncomingMessage) {
  let status = 0;
  let headers: Record<string, any> = {};
  let body = '';
  const res: any = {
    req,
    writeHead: vi.fn((s: number, h: Record<string, any> = {}) => {
      status = s;
      headers = h;
    }),
    end: vi.fn((chunk?: string | Buffer) => {
      if (chunk) body += chunk.toString();
    }),
    get status() {
      return status;
    },
    get headers() {
      return headers;
    },
    get body() {
      return body;
    },
  };
  return res;
}

describe('Studio HTTP server helpers, debugger, ws-tester & ws-proxy security edges', () => {
  it('validates loopback hosts, local origins, timing-safe tokens, readBody limits, and BigInt JSON', async () => {
    expect(isLoopbackHost(undefined)).toBe(false);
    expect(isLoopbackHost('[::1]:3000')).toBe(true);
    expect(isLoopbackHost('[::1')).toBe(false);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('evil.example.com:3000')).toBe(false);

    expect(isAllowedLocalOrigin(undefined)).toBeNull();
    expect(isAllowedLocalOrigin('ftp://localhost:3000')).toBeNull();
    expect(isAllowedLocalOrigin('http://evil.com')).toBeNull();
    expect(isAllowedLocalOrigin('not-a-url')).toBeNull();
    expect(isAllowedLocalOrigin('http://localhost:4100/x')).toBe(
      'http://localhost:4100',
    );

    expect(timingSafeTokenEqual('abc', 'abc')).toBe(true);
    expect(timingSafeTokenEqual('abc', 'abd')).toBe(false);
    expect(timingSafeTokenEqual(null as any, 'abc')).toBe(false);

    // sendJson serializes BigInt and echoes allowed local origin
    const mockReq = makeMockReq('', { origin: 'http://127.0.0.1:4000' });
    const mockRes = makeMockRes(mockReq);
    sendJson(mockRes as unknown as ServerResponse, { count: 123n }, 201);
    expect(mockRes.status).toBe(201);
    expect(mockRes.headers['Access-Control-Allow-Origin']).toBe(
      'http://127.0.0.1:4000',
    );
    expect(mockRes.body).toBe('{"count":"123"}');

    // readBody enforces maxBytes and propagates stream errors
    const bigReq = makeMockReq('x'.repeat(200));
    await expect(readBody(bigReq, 50)).rejects.toThrow(
      /Request body too large/,
    );

    const errStream = new EventEmitter() as any;
    errStream.destroy = vi.fn();
    const errPromise = readBody(errStream as IncomingMessage, 100);
    errStream.emit('error', new Error('socket reset'));
    await expect(errPromise).rejects.toThrow('socket reset');
  });

  it('handles debugger source API validation, sensitive file blocking, and valid reads', async () => {
    // Blocks .git, disallowed extensions (.svg), and outside-cwd paths
    expect(await readSourceContext('.git/HEAD', 1)).toBeNull();
    expect(
      await readSourceContext('packages/cli/ui-dist/favicon.svg', 1),
    ).toBeNull();
    expect(await readSourceContext('/etc/passwd', 1)).toBeNull();

    // Missing params -> 400
    const r1 = makeMockRes();
    await handlePostDebugSource(makeMockReq('{}'), r1);
    expect(r1.status).toBe(400);

    // Invalid line -> 400
    const r2 = makeMockRes();
    await handlePostDebugSource(
      makeMockReq(JSON.stringify({ file: 'vitest.config.mts', line: -5 })),
      r2,
    );
    expect(r2.status).toBe(400);

    // Blocked file -> 404
    const r3 = makeMockRes();
    await handlePostDebugSource(
      makeMockReq(JSON.stringify({ file: '.env', line: 1 })),
      r3,
    );
    expect(r3.status).toBe(404);

    // Valid source file -> 200
    const r4 = makeMockRes();
    await handlePostDebugSource(
      makeMockReq(
        JSON.stringify({
          file: 'packages/cli/src/studio/api/debugger.ts',
          line: 10,
          context: 2,
        }),
      ),
      r4,
    );
    expect(r4.status).toBe(200);
    expect(JSON.parse(r4.body).targetLine).toBe(10);

    // Invalid JSON -> 500
    const r5 = makeMockRes();
    await handlePostDebugSource(makeMockReq('{bad-json'), r5);
    expect(r5.status).toBe(500);
  });

  it('validates appBaseUrl protocol, syntax, and JSON in handleSetAppBaseUrl', async () => {
    const rBadUrl = makeMockRes();
    await handleSetAppBaseUrl(
      makeMockReq(JSON.stringify({ appBaseUrl: 'not a url' })),
      rBadUrl,
    );
    expect(rBadUrl.status).toBe(400);

    const rBadProto = makeMockRes();
    await handleSetAppBaseUrl(
      makeMockReq(JSON.stringify({ appBaseUrl: 'javascript:alert(1)' })),
      rBadProto,
    );
    expect(rBadProto.status).toBe(400);

    const rEmpty = makeMockRes();
    await handleSetAppBaseUrl(makeMockReq(JSON.stringify({})), rEmpty);
    expect(rEmpty.status).toBe(400);

    const rBadJson = makeMockRes();
    await handleSetAppBaseUrl(makeMockReq('{bad'), rBadJson);
    expect(rBadJson.status).toBe(400);

    const rOk = makeMockRes();
    await handleSetAppBaseUrl(
      makeMockReq(JSON.stringify({ appBaseUrl: 'http://127.0.0.1:4500/' })),
      rOk,
    );
    expect(rOk.status).toBe(200);
    expect(JSON.parse(rOk.body).appBaseUrl).toBe('http://127.0.0.1:4500');
  });

  it('rejects non-loopback hosts, bad origins, bad tokens, and metadata SSRF in ws-proxy', () => {
    const runUpgrade = (
      url: string,
      headers: Record<string, string>,
      token?: string,
    ) => {
      const writes: string[] = [];
      const socket: any = {
        write: vi.fn((s: string) => writes.push(s)),
        destroy: vi.fn(),
        on: vi.fn(),
      };
      handleWsProxyUpgrade({ url, headers } as any, socket, undefined, token);
      return {
        output: writes.join(''),
        destroyed: socket.destroy.mock.calls.length > 0,
      };
    };

    expect(
      runUpgrade('/__studio/api/ws/proxy', { host: 'evil.com' }).output,
    ).toContain('403 Forbidden');
    expect(
      runUpgrade('/__studio/api/ws/proxy', {
        host: '127.0.0.1:4000',
        origin: 'https://evil.com',
      }).output,
    ).toContain('403 Forbidden');
    expect(
      runUpgrade(
        '/__studio/api/ws/proxy?token=wrong',
        { host: '127.0.0.1:4000' },
        'secret-tok',
      ).output,
    ).toContain('401 Unauthorized');
    expect(
      runUpgrade('/__studio/api/ws/proxy', { host: '127.0.0.1:4000' }).output,
    ).toContain('400 Bad Request');

    for (const host of [
      '169.254.169.254',
      '[fe80::1]',
      '[::ffff:169.254.169.254]',
      'metadata.google.internal',
    ]) {
      const res = runUpgrade(
        `/__studio/api/ws/proxy?target=${encodeURIComponent(`ws://${host}/latest`)}`,
        { host: '127.0.0.1:4000' },
      );
      expect(res.output).toContain('403');
      expect(res.destroyed).toBe(true);
    }
    expect(
      runUpgrade('/__studio/api/ws/proxy?target=not-a-valid-url', {
        host: '127.0.0.1:4000',
      }).output,
    ).toContain('400 Bad Request');
  });

  it('enforces Host check, CORS preflight, and 404 on missing /_next/ assets in createStudioServer', async () => {
    // Use an isolated temporary Studio UI bundle so this test does not depend
    // on `npm run build:studio-ui` having populated `packages/cli/ui-dist/_next`.
    const tmpUiDist = mkdtempSync(join(tmpdir(), 'axiomify-studio-ui-'));
    mkdirSync(join(tmpUiDist, '_next', 'static', 'chunks'), {
      recursive: true,
    });
    writeFileSync(
      join(tmpUiDist, 'index.html'),
      '<!DOCTYPE html><html><head><script src="/_next/static/chunks/app.js"></script></head><body></body></html>',
    );
    writeFileSync(
      join(tmpUiDist, '_next', 'static', 'chunks', 'app.js'),
      'console.log("studio");',
    );
    writeFileSync(
      join(tmpUiDist, 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );

    const router = new StudioRouter();
    let port = 0;
    const server = await new Promise<http.Server>((resolve) => {
      const srv = createStudioServer({
        port: 0,
        router,
        token: 'tok-123',
        uiDistPath: tmpUiDist,
        onReady: (p) => {
          port = p;
          resolve(srv);
        },
      });
    });

    try {
      const sendRawHttp = (
        method: string,
        path: string,
        headers: Record<string, string>,
      ) =>
        new Promise<{
          status: number;
          headers: http.IncomingHttpHeaders;
          body: string;
        }>((resolve, reject) => {
          const req = http.request(
            { hostname: '127.0.0.1', port, path, method, headers },
            (res) => {
              let body = '';
              res.on('data', (c) => (body += c));
              res.on('end', () =>
                resolve({
                  status: res.statusCode ?? 0,
                  headers: res.headers,
                  body,
                }),
              );
            },
          );
          req.on('error', reject);
          req.end();
        });

      const forbiddenHost = await sendRawHttp('GET', '/', {
        Host: 'attacker.example:4000',
      });
      expect(forbiddenHost.status).toBe(403);

      const preflight = await sendRawHttp('OPTIONS', '/__studio/api/routes', {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://localhost:3000',
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(
        'http://localhost:3000',
      );

      const missingAsset = await sendRawHttp(
        'GET',
        '/_next/static/chunks/does-not-exist.js',
        { Host: `127.0.0.1:${port}` },
      );
      expect(missingAsset.status).toBe(404);
      expect(missingAsset.headers['content-type']).toContain('text/plain');

      const staticSvg = await sendRawHttp('GET', '/favicon.svg', {
        Host: `127.0.0.1:${port}`,
        Origin: 'http://localhost:3000',
      });
      expect(staticSvg.status).toBe(200);
      expect(staticSvg.headers['content-type']).toBe('image/svg+xml');
      expect(staticSvg.headers['access-control-allow-origin']).toBe(
        'http://localhost:3000',
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(tmpUiDist, { recursive: true, force: true });
    }
  });
});
