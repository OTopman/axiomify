import { Axiomify } from '@axiomify/core';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveStatic } from '../src/index';

let tmpDir: string;
let outsideDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiomify-precomp-'));
  outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiomify-outside-'));

  fs.writeFileSync(path.join(tmpDir, 'app.js'), 'console.log("plain");');
  fs.writeFileSync(path.join(tmpDir, 'app.js.br'), 'BROTLI_BYTES');
  fs.writeFileSync(path.join(tmpDir, 'app.js.gz'), 'GZIP_BYTES');

  fs.writeFileSync(path.join(tmpDir, 'only-gz.css'), 'body{color:red}');
  fs.writeFileSync(path.join(tmpDir, 'only-gz.css.gz'), 'GZIP_CSS');

  fs.writeFileSync(path.join(outsideDir, 'secret.br'), 'SECRET_OUTSIDE');
  fs.writeFileSync(path.join(tmpDir, 'escaped.txt'), 'SAFE_TEXT');
  fs.symlinkSync(
    path.join(outsideDir, 'secret.br'),
    path.join(tmpDir, 'escaped.txt.br'),
  );
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
});

async function runStatic(
  file: string,
  headers: Record<string, string> = {},
  precompressed: boolean | { br?: boolean; gzip?: boolean } = true,
) {
  const app = new Axiomify();
  serveStatic(app, { prefix: '/s', root: tmpDir, precompressed });
  const route = app.registeredRoutes.find((r) => r.path === '/s/*')!;

  const resHeaders: Record<string, string> = {};
  let statusCode = 200;
  let contentType = '';
  let bodyPromise: Promise<Buffer> | null = null;
  let sendRawCalled = false;

  const req: any = {
    id: 'r1',
    method: 'GET',
    url: `/s/${file}`,
    path: `/s/${file}`,
    ip: '127.0.0.1',
    headers,
    params: { '*': file },
    query: {},
    state: {},
    raw: {},
    stream: null,
  };
  const res: any = {
    status(c: number) {
      statusCode = c;
      return res;
    },
    header(k: string, v: string) {
      resHeaders[k] = v;
      return res;
    },
    getHeader: (k: string) => resHeaders[k],
    removeHeader(k: string) {
      delete resHeaders[k];
      return res;
    },
    send: () => {},
    sendRaw: () => {
      sendRawCalled = true;
    },
    stream(readable: Readable, ct: string) {
      contentType = ct;
      bodyPromise = new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        readable.on('data', (c) => chunks.push(Buffer.from(c)));
        readable.on('end', () => resolve(Buffer.concat(chunks)));
        readable.on('error', reject);
      });
    },
    headersSent: false,
    raw: {},
    capabilities: { sse: false, streaming: true },
  };

  await route.handler(req, res);
  const body = bodyPromise ? (await bodyPromise).toString('utf8') : '';
  return { statusCode, headers: resHeaders, contentType, body, sendRawCalled };
}

describe('serveStatic — precompressed asset negotiation', () => {
  it('prefers .br over .gz when client accepts both and preserves original Content-Type', async () => {
    const res = await runStatic('app.js', {
      'accept-encoding': 'gzip, deflate, br',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Encoding']).toBe('br');
    expect(res.headers['Vary']).toBe('Accept-Encoding');
    expect(res.headers['ETag']).toMatch(/-br"$/);
    expect(res.headers['Content-Length']).toBe(String('BROTLI_BYTES'.length));
    expect(res.contentType).toBe('application/javascript; charset=utf-8');
    expect(res.body).toBe('BROTLI_BYTES');
  });

  it('falls back to .gz when .br does not exist or br is rejected with q=0', async () => {
    const r1 = await runStatic('only-gz.css', {
      'accept-encoding': 'br, gzip',
    });
    expect(r1.headers['Content-Encoding']).toBe('gzip');
    expect(r1.headers['ETag']).toMatch(/-gz"$/);
    expect(r1.contentType).toBe('text/css; charset=utf-8');
    expect(r1.body).toBe('GZIP_CSS');

    const r2 = await runStatic('app.js', {
      'accept-encoding': 'br;q=0, gzip;q=0.8',
    });
    expect(r2.headers['Content-Encoding']).toBe('gzip');
    expect(r2.body).toBe('GZIP_BYTES');
  });

  it('serves uncompressed file with Vary header when client does not accept encoding or sends Range', async () => {
    const plain = await runStatic('app.js', {});
    expect(plain.headers['Content-Encoding']).toBeUndefined();
    expect(plain.headers['Vary']).toBe('Accept-Encoding');
    expect(plain.body).toBe('console.log("plain");');

    const ranged = await runStatic('app.js', {
      'accept-encoding': 'br, gzip',
      range: 'bytes=0-6',
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers['Content-Encoding']).toBeUndefined();
    expect(ranged.body).toBe('console');
  });

  it('supports 304 conditional GET against encoding-specific ETag', async () => {
    const first = await runStatic('app.js', { 'accept-encoding': 'br' });
    const etag = first.headers['ETag'];
    const second = await runStatic('app.js', {
      'accept-encoding': 'br',
      'if-none-match': etag,
    });
    expect(second.statusCode).toBe(304);
    expect(second.sendRawCalled).toBe(true);
  });

  it('blocks symlinked .br siblings escaping the static root', async () => {
    const res = await runStatic('escaped.txt', { 'accept-encoding': 'br' });
    expect(res.headers['Content-Encoding']).toBeUndefined();
    expect(res.body).toBe('SAFE_TEXT');
  });
});
