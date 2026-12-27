import { Axiomify } from '@axiomify/core';
import { describe, expect, it, vi } from 'vitest';
import { useHelmet } from '../src/index';

describe('Helmet Plugin', () => {
  it('sets default security headers', async () => {
    const app = new Axiomify();
    useHelmet(app);

    app.route({
      method: 'GET',
      path: '/',
      handler: async (req, res) => res.status(200).send('ok'),
    });

    const mockReq = {
      method: 'GET',
      path: '/',
      params: {},
      headers: {},
      id: 'req-1',
    } as any;
    const mockRes = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
      header: vi.fn().mockReturnThis(),
      headersSent: false,
      removeHeader: vi.fn().mockReturnThis(),
    } as any;

    await app.handle(mockReq, mockRes);

    expect(mockRes.header).toHaveBeenCalledWith(
      'X-Content-Type-Options',
      'nosniff',
    );
    expect(mockRes.header).toHaveBeenCalledWith('X-Frame-Options', 'DENY');
    expect(mockRes.header).toHaveBeenCalledWith(
      'Strict-Transport-Security',
      'max-age=15552000; includeSubDomains',
    );
  });

  it('allows disabling specific headers', async () => {
    const app = new Axiomify();
    useHelmet(app, { xFrameOptions: false });

    app.route({
      method: 'GET',
      path: '/',
      handler: async (req, res) => res.status(200).send('ok'),
    });
    const mockReq = {
      method: 'GET',
      path: '/',
      params: {},
      headers: {},
      id: 'req-2',
    } as any;
    const mockRes = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
      header: vi.fn().mockReturnThis(),
      headersSent: false,
      removeHeader: vi.fn().mockReturnThis(),
    } as any;

    await app.handle(mockReq, mockRes);
    expect(mockRes.header).not.toHaveBeenCalledWith(
      'X-Frame-Options',
      expect.any(String),
    );
  });

  it('sets HSTS when opted in', async () => {
    const app = new Axiomify();
    useHelmet(app, { hsts: true });

    app.route({
      method: 'GET',
      path: '/',
      handler: async (req, res) => res.status(200).send('ok'),
    });
    const mockReq = {
      method: 'GET',
      path: '/',
      params: {},
      headers: {},
      id: 'req-3',
    } as any;
    const mockRes = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
      header: vi.fn().mockReturnThis(),
      headersSent: false,
      removeHeader: vi.fn().mockReturnThis(),
    } as any;

    await app.handle(mockReq, mockRes);
    expect(mockRes.header).toHaveBeenCalledWith(
      'Strict-Transport-Security',
      'max-age=15552000; includeSubDomains',
    );
  });
});

describe('useHelmet — HSTS object config and removePoweredBy:false', () => {
  it('configures HSTS with object options including preload', async () => {
    const app = new Axiomify();
    useHelmet(app, {
      hsts: { maxAge: 31536000, includeSubDomains: false, preload: true },
    });
    const req = {
      id: 'r',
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
    } as any;
    const headers: Record<string, string> = {};
    const res: any = {
      status: vi.fn().mockReturnThis(),
      header: vi.fn((k: string, v: string) => {
        headers[k] = v;
        return res;
      }),
      getHeader: vi.fn(),
      removeHeader: vi.fn(),
      send: vi.fn(),
      sendRaw: vi.fn(),
      error: vi.fn(),
      stream: vi.fn(),
      headersSent: false,
      removeHeader: vi.fn().mockReturnThis(),
      statusCode: 200,
      raw: {},
      capabilities: { sse: false, streaming: false },
    };
    for (const h of (app as any).hooks.hooks.onRequest) await h(req, res);
    expect(headers['Strict-Transport-Security']).toContain('preload');
    expect(headers['Strict-Transport-Security']).not.toContain(
      'includeSubDomains',
    );
  });

  it('when removePoweredBy is false, does not add X-Powered-By to removeHeaders', async () => {
    const app = new Axiomify();
    // With removePoweredBy:false and explicit empty removeHeaders,
    // X-Powered-By should NOT be in the removed set.
    useHelmet(app, { removePoweredBy: false, removeHeaders: [] });
    const req = {
      id: 'r',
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
    } as any;
    const res: any = {
      status: vi.fn().mockReturnThis(),
      header: vi.fn().mockReturnThis(),
      getHeader: vi.fn(),
      removeHeader: vi.fn(),
      send: vi.fn(),
      sendRaw: vi.fn(),
      error: vi.fn(),
      stream: vi.fn(),
      headersSent: false,
      removeHeader: vi.fn().mockReturnThis(),
      statusCode: 200,
      raw: {},
      capabilities: { sse: false, streaming: false },
    };
    for (const h of (app as any).hooks.hooks.onRequest) await h(req, res);
    const removedHeaders = (
      res.removeHeader as ReturnType<typeof vi.fn>
    ).mock.calls.map((c: any[]) => c[0]);
    expect(removedHeaders).not.toContain('X-Powered-By');
  });

  it('strips Server and X-Powered-By headers set after onRequest before commit', async () => {
    const app = new Axiomify();
    useHelmet(app);
    const headers: Record<string, string> = {};
    const res: any = {
      status: vi.fn().mockReturnThis(),
      header: vi.fn((k: string, v: string) => {
        headers[k.toLowerCase()] = v;
        return res;
      }),
      getHeader: vi.fn((k: string) => headers[k.toLowerCase()]),
      removeHeader: vi.fn((k: string) => {
        delete headers[k.toLowerCase()];
        return res;
      }),
      send: vi.fn(),
      sendRaw: vi.fn(),
      stream: vi.fn(),
      sseInit: vi.fn(),
      headersSent: false,
      statusCode: 200,
      raw: {},
      capabilities: { sse: false, streaming: false },
    };
    const req: any = {
      id: 'r',
      method: 'GET',
      url: '/',
      path: '/',
      ip: '127.0.0.1',
      headers: {},
      query: {},
      params: {},
      state: {},
      raw: {},
      stream: null,
    };

    for (const h of (app as any).hooks.hooks.onRequest) await h(req, res);
    // Simulate a route handler adding Server / X-Powered-By after onRequest.
    res.header('Server', 'CustomBackend');
    res.header('X-Powered-By', 'Express');
    res.send({ ok: true });

    expect(headers['server']).toBeUndefined();
    expect(headers['x-powered-by']).toBeUndefined();
  });

  it('supports structured CSP with per-request cryptographic nonces and reportOnly', async () => {
    const app = new Axiomify();
    useHelmet(app, {
      contentSecurityPolicy: {
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'upgrade-insecure-requests': true,
        },
        reportOnly: true,
        useNonce: true,
        nonceDirectives: ['script-src', 'style-src'],
      },
      permissionsPolicy: {
        camera: [],
        geolocation: ['self', 'https://maps.example.com'],
        fullscreen: true,
        payment: false,
      },
      reportingEndpoints: {
        'csp-endpoint': 'https://reports.example.com/csp',
      },
    });

    const runOnce = async () => {
      const headers: Record<string, string> = {};
      const req: any = {
        id: 'r',
        method: 'GET',
        url: '/',
        path: '/',
        ip: '127.0.0.1',
        headers: {},
        query: {},
        params: {},
        state: {},
        raw: {},
        stream: null,
      };
      const res: any = {
        status: vi.fn().mockReturnThis(),
        header: vi.fn((k: string, v: string) => {
          headers[k] = v;
          return res;
        }),
        getHeader: vi.fn((k: string) => headers[k]),
        removeHeader: vi.fn().mockReturnThis(),
        send: vi.fn(),
        sendRaw: vi.fn(),
        stream: vi.fn(),
        sseInit: vi.fn(),
        headersSent: false,
        statusCode: 200,
        raw: {},
        capabilities: { sse: false, streaming: false },
      };
      for (const h of (app as any).hooks.hooks.onRequest) await h(req, res);
      return { req, headers };
    };

    const r1 = await runOnce();
    const r2 = await runOnce();

    expect(r1.req.state.cspNonce).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(r1.req.state.cspNonce).not.toBe(r2.req.state.cspNonce);
    expect(r1.headers['Content-Security-Policy']).toBeUndefined();
    expect(r1.headers['Content-Security-Policy-Report-Only']).toContain(
      `script-src 'self' 'nonce-${r1.req.state.cspNonce}'`,
    );
    expect(r1.headers['Content-Security-Policy-Report-Only']).toContain(
      `style-src 'nonce-${r1.req.state.cspNonce}'`,
    );
    expect(r1.headers['Content-Security-Policy-Report-Only']).toContain(
      'upgrade-insecure-requests',
    );
    expect(r1.headers['Permissions-Policy']).toBe(
      'camera=(), geolocation=(self "https://maps.example.com"), fullscreen=*, payment=()',
    );
    expect(r1.headers['Reporting-Endpoints']).toBe(
      'csp-endpoint="https://reports.example.com/csp"',
    );
  });

  it('rejects CR/LF or quotes in reportingEndpoints at startup', () => {
    const app = new Axiomify();
    expect(() =>
      useHelmet(app, {
        reportingEndpoints: {
          bad: 'https://example.com\r\nX-Evil: 1',
        },
      }),
    ).toThrow(/CR\/LF\/NUL/);
    expect(() =>
      useHelmet(app, {
        reportingEndpoints: {
          bad: 'https://example.com/"evil',
        },
      }),
    ).toThrow(/quotes/);
  });
});
