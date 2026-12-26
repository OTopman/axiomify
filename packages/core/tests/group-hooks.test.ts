import { describe, expect, it, vi } from 'vitest';
import { Axiomify } from '../src/index';

function makeReq(overrides: any = {}): any {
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
  let sent = false;
  const res: any = {
    status: vi.fn().mockReturnThis(),
    header: vi.fn((k: string, v: string) => {
      headers[k] = v;
      return res;
    }),
    getHeader: vi.fn((k: string) => headers[k]),
    removeHeader: vi.fn().mockReturnThis(),
    send: vi.fn(() => {
      sent = true;
    }),
    sendRaw: vi.fn(),
    stream: vi.fn(),
    get headersSent() {
      return sent;
    },
    statusCode: 200,
    raw: {},
    capabilities: { sse: false, streaming: false },
  };
  return res;
}

describe('group-scoped hooks (encapsulation)', () => {
  it('inherits group middleware on WebSocket routes', () => {
    const app = new Axiomify();
    const parentPlugin = vi.fn();
    const childPlugin = vi.fn();

    app.group('/api', (api) => {
      api.use(parentPlugin);
      api.group('/chat', (chat) => {
        chat.use(childPlugin);
        chat.ws({ path: '/room', message: () => {} });
      });
    });

    const route = app.registeredWsRoutes[0];
    expect(route.path).toBe('/api/chat/room');
    expect(route.plugins).toEqual([parentPlugin, childPlugin]);
  });

  it('group.use applies middleware only to routes in its scope', async () => {
    const app = new Axiomify();
    const scopedPlugin = vi.fn();

    app.route({
      method: 'GET',
      path: '/public',
      handler: (_r, res) => res.send('ok'),
    });
    app.group('/private', (group) => {
      group.use(scopedPlugin);
      group.route({
        method: 'GET',
        path: '/profile',
        handler: (_r, res) => res.send('ok'),
      });
      group.group('/admin', (admin) => {
        admin.route({
          method: 'GET',
          path: '/users',
          handler: (_r, res) => res.send('ok'),
        });
      });
    });

    await app.handle(makeReq({ path: '/public' }), makeRes());
    expect(scopedPlugin).not.toHaveBeenCalled();

    await app.handle(makeReq({ path: '/private/profile' }), makeRes());
    await app.handle(makeReq({ path: '/private/admin/users' }), makeRes());
    expect(scopedPlugin).toHaveBeenCalledTimes(2);
  });

  it('group.use does not retroactively change routes already declared in a scope', async () => {
    const app = new Axiomify();
    const scopedPlugin = vi.fn();

    app.group('/api', (group) => {
      group.route({
        method: 'GET',
        path: '/before',
        handler: (_r, res) => res.send('ok'),
      });
      group.use(scopedPlugin);
      group.route({
        method: 'GET',
        path: '/after',
        handler: (_r, res) => res.send('ok'),
      });
    });

    await app.handle(makeReq({ path: '/api/before' }), makeRes());
    expect(scopedPlugin).not.toHaveBeenCalled();
    await app.handle(makeReq({ path: '/api/after' }), makeRes());
    expect(scopedPlugin).toHaveBeenCalledTimes(1);
  });

  it('onPreHandler fires only for routes inside the group', async () => {
    const app = new Axiomify();
    const scoped = vi.fn();

    app.route({
      method: 'GET',
      path: '/public',
      handler: (_r, res) => res.send('ok'),
    });
    app.group('/admin', (g) => {
      g.addHook('onPreHandler', scoped);
      g.route({
        method: 'GET',
        path: '/users',
        handler: (_r, res) => res.send('ok'),
      });
    });

    await app.handle(makeReq({ path: '/public' }), makeRes());
    expect(scoped).not.toHaveBeenCalled();

    await app.handle(makeReq({ path: '/admin/users' }), makeRes());
    expect(scoped).toHaveBeenCalledTimes(1);
    const match = scoped.mock.calls[0][2];
    expect(match.route.path).toBe('/admin/users');
  });

  it('onPostHandler is scoped to the group', async () => {
    const app = new Axiomify();
    const scoped = vi.fn();

    app.route({
      method: 'GET',
      path: '/out',
      handler: (_r, res) => res.send('ok'),
    });
    app.group('/in', (g) => {
      g.addHook('onPostHandler', scoped);
      g.route({
        method: 'GET',
        path: '/a',
        handler: (_r, res) => res.send('ok'),
      });
    });

    await app.handle(makeReq({ path: '/out' }), makeRes());
    await app.handle(makeReq({ path: '/in/a' }), makeRes());
    expect(scoped).toHaveBeenCalledTimes(1);
  });

  it('parent group hooks fire for routes registered in nested groups', async () => {
    const app = new Axiomify();
    const parentHook = vi.fn();
    const childHook = vi.fn();

    app.group('/api', (api) => {
      api.addHook('onPreHandler', parentHook);
      api.group('/v1', (v1) => {
        v1.addHook('onPreHandler', childHook);
        v1.route({
          method: 'GET',
          path: '/users',
          handler: (_r, res) => res.send('ok'),
        });
      });
      api.route({
        method: 'GET',
        path: '/status',
        handler: (_r, res) => res.send('ok'),
      });
    });

    await app.handle(makeReq({ path: '/api/v1/users' }), makeRes());
    expect(parentHook).toHaveBeenCalledTimes(1);
    expect(childHook).toHaveBeenCalledTimes(1);

    // Sibling route: parent's hook fires, child's does not.
    await app.handle(makeReq({ path: '/api/status' }), makeRes());
    expect(parentHook).toHaveBeenCalledTimes(2);
    expect(childHook).toHaveBeenCalledTimes(1);
  });

  it('onRequest is scoped by path prefix', async () => {
    const app = new Axiomify();
    const scoped = vi.fn();

    app.route({
      method: 'GET',
      path: '/other',
      handler: (_r, res) => res.send('ok'),
    });
    app.group('/api', (g) => {
      g.addHook('onRequest', scoped);
      g.route({
        method: 'GET',
        path: '/x',
        handler: (_r, res) => res.send('ok'),
      });
    });

    await app.handle(makeReq({ path: '/other' }), makeRes());
    expect(scoped).not.toHaveBeenCalled();
    await app.handle(makeReq({ path: '/api/x' }), makeRes());
    expect(scoped).toHaveBeenCalledTimes(1);
  });

  it('prefix matching respects segment boundaries', async () => {
    const app = new Axiomify();
    const scoped = vi.fn();

    app.route({
      method: 'GET',
      path: '/apiv2/x',
      handler: (_r, res) => res.send('ok'),
    });
    app.group('/api', (g) => {
      g.addHook('onRequest', scoped);
      g.route({
        method: 'GET',
        path: '/x',
        handler: (_r, res) => res.send('ok'),
      });
    });

    // /apiv2 must NOT match the /api group prefix.
    await app.handle(makeReq({ path: '/apiv2/x' }), makeRes());
    expect(scoped).not.toHaveBeenCalled();
  });

  it('prefix-scoped hooks handle :param segments in the prefix', async () => {
    const app = new Axiomify();
    const scoped = vi.fn();

    app.group('/tenants/:tenantId', (g) => {
      g.addHook('onRequest', scoped);
      g.route({
        method: 'GET',
        path: '/info',
        handler: (_r, res) => res.send('ok'),
      });
    });
    app.route({
      method: 'GET',
      path: '/tenants',
      handler: (_r, res) => res.send('ok'),
    });

    await app.handle(makeReq({ path: '/tenants/acme/info' }), makeRes());
    expect(scoped).toHaveBeenCalledTimes(1);
    // Bare collection route is outside the parametrised group scope.
    await app.handle(makeReq({ path: '/tenants' }), makeRes());
    expect(scoped).toHaveBeenCalledTimes(1);
  });

  it('onError fires only for errors raised under the group prefix', async () => {
    const app = new Axiomify();
    const scoped = vi.fn();

    app.route({
      method: 'GET',
      path: '/boom',
      handler: () => {
        throw new Error('outside');
      },
    });
    app.group('/api', (g) => {
      g.addHook('onError', scoped);
      g.route({
        method: 'GET',
        path: '/boom',
        handler: () => {
          throw new Error('inside');
        },
      });
    });

    await app.handle(makeReq({ path: '/boom' }), makeRes());
    expect(scoped).not.toHaveBeenCalled();

    await app.handle(makeReq({ path: '/api/boom' }), makeRes());
    expect(scoped).toHaveBeenCalledTimes(1);
    expect((scoped.mock.calls[0][0] as Error).message).toBe('inside');
  });

  it('onClose is scoped by path prefix', async () => {
    const app = new Axiomify();
    const scoped = vi.fn();

    app.route({
      method: 'GET',
      path: '/a',
      handler: (_r, res) => res.send('ok'),
    });
    app.group('/api', (g) => {
      g.addHook('onClose', scoped);
      g.route({
        method: 'GET',
        path: '/a',
        handler: (_r, res) => res.send('ok'),
      });
    });

    await app.handle(makeReq({ path: '/a' }), makeRes());
    expect(scoped).not.toHaveBeenCalled();
    await app.handle(makeReq({ path: '/api/a' }), makeRes());
    expect(scoped).toHaveBeenCalledTimes(1);
  });

  it('global hooks still fire for group routes', async () => {
    const app = new Axiomify();
    const globalHook = vi.fn();

    app.addHook('onPreHandler', globalHook);
    app.group('/api', (g) => {
      g.route({
        method: 'GET',
        path: '/x',
        handler: (_r, res) => res.send('ok'),
      });
    });

    await app.handle(makeReq({ path: '/api/x' }), makeRes());
    expect(globalHook).toHaveBeenCalledTimes(1);
  });

  it('addHook returns the group proxy for chaining', () => {
    const app = new Axiomify();
    app.group('/api', (g) => {
      const returned = g.addHook('onRequest', () => {});
      expect(returned).toBe(g);
    });
  });

  it('root-prefix groups scope prefix hooks to every request', async () => {
    const app = new Axiomify();
    const scoped = vi.fn();
    app.group('/', (g) => {
      g.addHook('onRequest', scoped);
      g.route({
        method: 'GET',
        path: '/x',
        handler: (_r, res) => res.send('ok'),
      });
    });
    await app.handle(makeReq({ path: '/x' }), makeRes());
    expect(scoped).toHaveBeenCalledTimes(1);
  });

  it('requires a callback for nested route groups', () => {
    const app = new Axiomify();
    app.group('/api', (group) => {
      expect(() => (group as any).group('/v1')).toThrow(
        'A route group callback is required.',
      );
    });
  });

  it('registers group WebSocket routes into group hook scopes', async () => {
    const app = new Axiomify();
    const wsHook = vi.fn();
    app.group('/realtime', (g) => {
      g.addHook('onPreHandler', wsHook);
      g.ws({
        path: '/chat',
        message: () => {},
      });
    });

    const wsRoute = app.registeredWsRoutes.find(
      (r) => r.path === '/realtime/chat',
    );
    expect(wsRoute).toBeDefined();

    // Simulate WS upgrade firing onPreHandler with the registered WS route definition
    await app.hooks.run(
      'onPreHandler',
      makeReq({ path: '/realtime/chat' }),
      makeRes(),
      {
        route: wsRoute as any,
        params: {},
      },
    );
    expect(wsHook).toHaveBeenCalledTimes(1);
  });
});
