import { describe, expect, it, vi } from 'vitest';
import { Axiomify } from '../src/app';

function makeReq(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'r1',
    method: 'GET',
    url: '/',
    path: '/',
    ip: '127.0.0.1',
    headers: {},
    body: undefined,
    query: {},
    params: {},
    state: {},
    raw: {},
    stream: null,
    ...overrides,
  };
}

function makeRes(): any {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let headersSent = false;
  const res: any = {
    status(c: number) {
      statusCode = c;
      return res;
    },
    header(k: string, v: string) {
      headers[k.toLowerCase()] = v;
      return res;
    },
    getHeader: (k: string) => headers[k.toLowerCase()],
    removeHeader(k: string) {
      delete headers[k.toLowerCase()];
      return res;
    },
    send: vi.fn((data: unknown, message?: string) => {
      headersSent = true;
      res.lastData = data;
      res.lastMessage = message;
    }),
    sendRaw: vi.fn(() => {
      headersSent = true;
    }),
    stream: vi.fn(),
    capabilities: { sse: false, streaming: false },
    get statusCode() {
      return statusCode;
    },
    get headersSent() {
      return headersSent;
    },
    raw: {},
    headers,
  };
  return res;
}

describe('Axiomify.register() — plugin encapsulation & scoped DI', () => {
  it('isolates DI services in encapsulated scopes while allowing parent inheritance and encapsulate:false exports', () => {
    const app = new Axiomify();
    app.use((_app, ctx) => {
      ctx.provide('rootDb', 'pg://root');
    });

    const seen: Record<string, unknown> = {};

    app.register((scope, ctx) => {
      seen.childSeesParent = ctx.resolve('rootDb');
      ctx.provide('tenantSecret', 'secret-A');
      seen.childSeesOwn = scope.resolve('tenantSecret');

      scope.register((grandchild, gctx) => {
        seen.grandchildSeesParent = gctx.resolve('rootDb');
        seen.grandchildSeesMid = grandchild.resolve('tenantSecret');
        gctx.provide('grandchildOnly', 42);
      });

      expect(() => ctx.resolve('grandchildOnly')).toThrow(/unregistered/);
    });

    // Sibling cannot see tenantSecret
    app.register((_scope, ctx) => {
      expect(() => ctx.resolve('tenantSecret')).toThrow(/unregistered/);
      seen.siblingSeesRoot = ctx.resolve('rootDb');
    });

    // Parent cannot see encapsulated child service
    expect(() => app.resolve('tenantSecret')).toThrow(/unregistered/);

    // encapsulate: false shares services with the parent (fastify-plugin pattern)
    app.register(
      (_scope, ctx) => {
        ctx.provide('sharedCache', 'redis://shared');
      },
      { encapsulate: false },
    );

    expect(app.resolve('sharedCache')).toBe('redis://shared');
    expect(seen).toEqual({
      childSeesParent: 'pg://root',
      childSeesOwn: 'secret-A',
      grandchildSeesParent: 'pg://root',
      grandchildSeesMid: 'secret-A',
      siblingSeesRoot: 'pg://root',
    });
  });

  it('isolates onRequest, onPreHandler, onPostHandler, onError, and onClose hooks across sibling and root routes', async () => {
    const app = new Axiomify();
    const trace: string[] = [];

    app.route({
      method: 'GET',
      path: '/root',
      handler: (_req, res) => {
        trace.push('root-handler');
        res.send({ scope: 'root' });
      },
    });

    // Encapsulated plugin WITHOUT prefix
    app.register((scope) => {
      scope.addHook('onRequest', () => {
        trace.push('pluginA:onRequest');
      });
      scope.addHook('onPreHandler', () => {
        trace.push('pluginA:onPreHandler');
      });
      scope.addHook('onPostHandler', () => {
        trace.push('pluginA:onPostHandler');
      });
      scope.addHook('onError', () => {
        trace.push('pluginA:onError');
      });
      scope.addHook('onClose', () => {
        trace.push('pluginA:onClose');
      });

      scope.route({
        method: 'GET',
        path: '/a',
        handler: (_req, res) => {
          trace.push('a-handler');
          res.send({ scope: 'a' });
        },
      });
      scope.route({
        method: 'GET',
        path: '/a-boom',
        handler: () => {
          throw new Error('a failed');
        },
      });
    });

    // Encapsulated sibling WITH prefix
    app.register(
      (scope) => {
        scope.addHook('onRequest', () => {
          trace.push('pluginB:onRequest');
        });
        scope.addHook('onClose', () => {
          trace.push('pluginB:onClose');
        });
        scope.route({
          method: 'GET',
          path: '/item',
          handler: (_req, res) => {
            trace.push('b-handler');
            res.send({ scope: 'b' });
          },
        });
      },
      { prefix: '/v2' },
    );

    // 1. Root route must NOT trigger pluginA or pluginB hooks
    await app.handle(makeReq({ path: '/root', url: '/root' }), makeRes());
    expect(trace).toEqual(['root-handler']);

    // 2. Plugin A route triggers ONLY pluginA hooks
    trace.length = 0;
    await app.handle(makeReq({ path: '/a', url: '/a' }), makeRes());
    expect(trace).toEqual([
      'pluginA:onRequest',
      'pluginA:onPreHandler',
      'a-handler',
      'pluginA:onPostHandler',
      'pluginA:onClose',
    ]);

    // 3. Plugin A error triggers ONLY pluginA onError + onClose
    trace.length = 0;
    await app.handle(makeReq({ path: '/a-boom', url: '/a-boom' }), makeRes());
    expect(trace).toEqual([
      'pluginA:onRequest',
      'pluginA:onPreHandler',
      'pluginA:onError',
      'pluginA:onClose',
    ]);

    // 4. Plugin B route triggers ONLY pluginB hooks
    trace.length = 0;
    await app.handle(makeReq({ path: '/v2/item', url: '/v2/item' }), makeRes());
    expect(trace).toEqual([
      'pluginB:onRequest',
      'b-handler',
      'pluginB:onClose',
    ]);
  });

  it('scopes WS routes registered inside encapsulated plugins', async () => {
    const app = new Axiomify();
    const seenWs: string[] = [];

    app.register(
      (scope) => {
        scope.addHook('onPreHandler', (_req, _res, match) => {
          seenWs.push(match.route.path);
        });
        scope.ws({
          path: '/feed',
          open: () => {},
        });
      },
      { prefix: '/realtime' },
    );

    app.ws({ path: '/public', open: () => {} });

    const scopedWs = app.registeredWsRoutes.find(
      (r) => r.path === '/realtime/feed',
    )!;
    const publicWs = app.registeredWsRoutes.find((r) => r.path === '/public')!;
    expect(scopedWs).toBeDefined();

    await app.hooks.run(
      'onPreHandler',
      makeReq({ path: '/realtime/feed' }),
      makeRes(),
      {
        route: scopedWs as any,
        params: {},
      },
    );
    await app.hooks.run(
      'onPreHandler',
      makeReq({ path: '/public' }),
      makeRes(),
      {
        route: publicWs as any,
        params: {},
      },
    );

    expect(seenWs).toEqual(['/realtime/feed']);
  });
});
