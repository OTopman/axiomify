/**
 * Deterministic property-based fuzz tests for `@axiomify/static` path
 * decoding, normalization, and root-containment enforcement.
 */
import { Axiomify } from '@axiomify/core';
import fc from 'fast-check';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveStatic } from '../src/index';

const SEED = 20261225;

let rootDir: string;
let outsideFile: string;

beforeAll(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiomify-static-fuzz-'));
  outsideFile = path.join(path.dirname(rootDir), 'axiomify-fuzz-secret.txt');
  fs.writeFileSync(path.join(rootDir, 'hello.txt'), 'safe');
  fs.writeFileSync(outsideFile, 'TOP_SECRET');
});

afterAll(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
  fs.rmSync(outsideFile, { force: true });
});

describe('@axiomify/static — deterministic path traversal fuzz', () => {
  it('never escapes the configured static root or crashes on adversarial path segments', async () => {
    const app = new Axiomify();
    serveStatic(app, { prefix: '/pub', root: rootDir, serveIndex: false });
    const route = app.registeredRoutes.find((r) => r.path === '/pub/*')!;

    const segmentArb = fc.oneof(
      fc.constant('..'),
      fc.constant('.'),
      fc.constant('%2e%2e'),
      fc.constant('%2E%2E'),
      fc.constant('%2f'),
      fc.constant('%5c'),
      fc.constant('\\..\\'),
      fc.constant('\0'),
      fc.constant('%00'),
      fc.constant('hello.txt'),
      fc.constant(path.basename(outsideFile)),
      fc.string({ maxLength: 40 }),
    );
    const pathArb = fc
      .array(segmentArb, { minLength: 1, maxLength: 6 })
      .map((parts) => parts.join('/'));

    await fc.assert(
      fc.asyncProperty(pathArb, async (candidate) => {
        let statusCode = 200;
        let streamedPath: string | null = null;
        const req: any = {
          id: 'f1',
          method: 'GET',
          url: `/pub/${candidate}`,
          path: `/pub/${candidate}`,
          ip: '127.0.0.1',
          headers: {},
          params: { '*': candidate },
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
          header: () => res,
          getHeader: () => undefined,
          removeHeader: () => res,
          send: () => {},
          sendRaw: () => {},
          stream: (readable: fs.ReadStream) => {
            streamedPath = String(readable.path);
            readable.on('error', () => {});
            readable.destroy();
          },
          headersSent: false,
          raw: {},
          capabilities: { sse: false, streaming: true },
        };

        await route.handler(req, res);

        if (streamedPath !== null) {
          const resolvedRoot = fs.realpathSync(rootDir);
          const resolvedStreamed = fs.realpathSync(streamedPath);
          expect(
            resolvedStreamed === resolvedRoot ||
              resolvedStreamed.startsWith(resolvedRoot + path.sep),
          ).toBe(true);
        } else {
          expect([304, 400, 403, 404, 416]).toContain(statusCode);
        }
      }),
      { seed: SEED, numRuns: 200 },
    );
  });
});
