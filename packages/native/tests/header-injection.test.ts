/**
 * Regression test for CRLF / NUL injection in response headers.
 *
 * Background: an HTTP header value containing CR or LF lets an attacker
 * split the response, injecting a fully-forged second response or arbitrary
 * cookies. Frameworks have shipped this vulnerability repeatedly (Express's
 * Set-Cookie split, Fastify's pre-v3 header bug, etc). uWS does not validate
 * header values, so NativeResponse.header() MUST reject the dangerous bytes.
 *
 * This test runs without uWS (mocked) so it works on every Node version
 * the project supports.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('uWebSockets.js', () => ({
  default: {
    App: () => ({
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      del: vi.fn(),
      options: vi.fn(),
      head: vi.fn(),
      any: vi.fn(),
      ws: vi.fn(),
      listen: vi.fn((_host: string, _p: number, cb: (t: unknown) => void) =>
        cb({}),
      ),
    }),
    SHARED_COMPRESSOR: 0,
    us_listen_socket_close: vi.fn(),
    us_socket_local_port: vi.fn(() => 3000),
  },
}));

function makeResponse() {
  // Smallest viable NativeResponse-like setup. We instantiate via the
  // adapter so the real header() implementation is exercised.
  return (async () => {
    const { Axiomify } = await import('@axiomify/core');
    const { NativeAdapter } = await import('../src/index');
    const app = new Axiomify();
    let captured: any = null;
    app.route({
      method: 'GET',
      path: '/h',
      handler: (_req, res) => {
        captured = res;
      },
    });
    const adapter = new NativeAdapter(app, { port: 0 });
    adapter.listen();
    // Pull the registered uWS callback and invoke it with a fake req/res.
    const uWS = (await import('uWebSockets.js')).default as any;
    const lastServer =
      (uWS.App as any).mock?.results?.slice(-1)?.[0]?.value ??
      (adapter as any)._server;
    const getRegistered = lastServer.get.mock.calls[0]?.[1];
    if (!getRegistered) throw new Error('handler not registered');
    const fakeReq = {
      getUrl: () => '/h',
      getQuery: () => '',
      getParameter: () => '',
      forEach: () => {},
      getHeader: () => '',
    };
    const fakeRes = {
      onAborted: vi.fn(),
      onData: vi.fn(),
      cork: (cb: () => void) => cb(),
      writeStatus: vi.fn(),
      writeHeader: vi.fn(),
      end: vi.fn(),
      getRemoteAddressAsText: () => new ArrayBuffer(0),
      getProxiedRemoteAddressAsText: () => new ArrayBuffer(0),
    };
    getRegistered(fakeRes, fakeReq);
    // Yield once so the IIFE runs.
    await new Promise((r) => setImmediate(r));
    return { res: captured, fakeRes };
  })();
}

describe('NativeResponse.header() — header injection prevention', () => {
  it('throws when header VALUE contains CR', async () => {
    const { res } = await makeResponse();
    expect(() => res.header('X-Foo', 'bar\rSet-Cookie: pwned=1')).toThrow(
      /response splitting/i,
    );
  });

  it('throws when header VALUE contains LF', async () => {
    const { res } = await makeResponse();
    expect(() => res.header('X-Foo', 'bar\nSet-Cookie: pwned=1')).toThrow(
      /response splitting/i,
    );
  });

  it('throws when header VALUE contains CRLF', async () => {
    const { res } = await makeResponse();
    expect(() => res.header('X-Foo', 'bar\r\nSet-Cookie: pwned=1')).toThrow(
      /response splitting/i,
    );
  });

  it('throws when header VALUE contains NUL', async () => {
    const { res } = await makeResponse();
    expect(() => res.header('X-Foo', 'bar\0baz')).toThrow(
      /response splitting/i,
    );
  });

  it('throws when header KEY contains CRLF', async () => {
    const { res } = await makeResponse();
    expect(() => res.header('X-Foo\r\nEvil', 'bar')).toThrow(
      /response splitting/i,
    );
  });

  it('accepts normal header values unchanged', async () => {
    const { res } = await makeResponse();
    expect(() => res.header('X-Request-Id', 'abc-123')).not.toThrow();
    expect(res.getHeader('X-Request-Id')).toBe('abc-123');
  });

  it('accepts values with tabs and printable ASCII (RFC 9110 field-vchar)', async () => {
    const { res } = await makeResponse();
    expect(() =>
      res.header('X-Foo', 'multi word value\twith tab'),
    ).not.toThrow();
  });

  it('throws when sendRaw() contentType contains CRLF', async () => {
    const { res } = await makeResponse();
    expect(() =>
      res.sendRaw('body', 'text/html\r\nSet-Cookie: pwned=1'),
    ).toThrow(/response splitting/i);
  });

  it('throws when stream() contentType contains CRLF', async () => {
    const { res } = await makeResponse();
    const { Readable } = require('node:stream');
    expect(() =>
      res.stream(Readable.from([]), 'text/html\r\nSet-Cookie: pwned=1'),
    ).toThrow(/response splitting/i);
  });

  it('suppresses bodies and content length for null-body status streams', async () => {
    const { res, fakeRes } = await makeResponse();
    const { Readable } = require('node:stream');
    res.status(204).header('Content-Length', '4');
    res.stream(Readable.from(['body']), 'text/plain');

    expect(fakeRes.end).toHaveBeenCalledWith('');
    expect(fakeRes.writeHeader).not.toHaveBeenCalledWith('Content-Length', '4');
    expect(fakeRes.writeHeader).not.toHaveBeenCalledWith(
      'Transfer-Encoding',
      'chunked',
    );
  });

  it('rejects non-token header names and manages headers case-insensitively', async () => {
    const { res, fakeRes } = await makeResponse();
    expect(() => res.header('X Bad:Name', 'val')).toThrow(
      /response splitting/i,
    );
    expect(() => res.header('', 'val')).toThrow(/response splitting/i);

    res.header('X-Custom-Header', 'first');
    expect(res.getHeader('x-custom-header')).toBe('first');
    res.header('x-custom-header', 'second');
    expect(res.getHeader('X-Custom-Header')).toBe('second');
    res.removeHeader('X-CUSTOM-HEADER');
    expect(res.getHeader('x-custom-header')).toBeUndefined();

    res.header('Content-Type', 'application/problem+json');
    res.send({ error: true });
    const ctCalls = fakeRes.writeHeader.mock.calls.filter(
      ([k]: [string]) => k.toLowerCase() === 'content-type',
    );
    expect(ctCalls).toHaveLength(1);
    expect(ctCalls[0][1]).toBe('application/problem+json');
  });

  it('rejects CR/LF/NUL in sseSend() event name and splits data on CR/CRLF', async () => {
    const { res, fakeRes } = await makeResponse();
    fakeRes.write = vi.fn(() => true);
    expect(() => res.sseSend('hello', 'ping\ndata: injected')).toThrow(
      /frame injection/i,
    );
    expect(fakeRes.writeStatus).not.toHaveBeenCalled();

    res.sseSend('a\r\nb\rc', 'msg');
    expect(fakeRes.write).toHaveBeenCalledWith(
      'event: msg\ndata: a\ndata: b\ndata: c\n\n',
    );
  });

  it('supports Helmet fast-path with zero Object.defineProperty, late header stripping, and handler overrides', async () => {
    const { res, fakeRes } = await makeResponse();
    const defineSpy = vi.spyOn(Object, 'defineProperty');

    const staticTuples = [
      ['x-content-type-options', 'X-Content-Type-Options', 'nosniff'],
      ['x-frame-options', 'X-Frame-Options', 'DENY'],
    ] as const;
    const staticMap = Object.assign(Object.create(null), {
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    });
    const blocked = new Set(['server', 'x-powered-by']);

    res._applyHelmetFast(staticTuples, staticMap, blocked);
    // Handler tries to leak Server & X-Powered-By and override X-Frame-Options
    res.header('Server', 'LeakedServer');
    res.header('X-Powered-By', 'LeakedFramework');
    res.header('X-Frame-Options', 'SAMEORIGIN');
    expect(res.getHeader('X-Content-Type-Options')).toBe('nosniff');
    expect(res.getHeader('X-Frame-Options')).toBe('SAMEORIGIN');

    res.send({ ok: true });

    const defineOnRes = defineSpy.mock.calls.filter(([t]) => t === res);
    defineSpy.mockRestore();
    expect(defineOnRes).toHaveLength(0);

    const written = fakeRes.writeHeader.mock.calls.map(
      ([k, v]: [string, string]) => [k.toLowerCase(), v],
    );
    expect(written).toContainEqual(['x-content-type-options', 'nosniff']);
    expect(written).toContainEqual(['x-frame-options', 'SAMEORIGIN']);
    expect(
      written.filter(([k]: [string]) => k === 'x-frame-options'),
    ).toHaveLength(1);
    expect(written.find(([k]: [string]) => k === 'server')).toBeUndefined();
    expect(
      written.find(([k]: [string]) => k === 'x-powered-by'),
    ).toBeUndefined();
    expect(res.getHeader('Server')).toBeUndefined();
  });
});
