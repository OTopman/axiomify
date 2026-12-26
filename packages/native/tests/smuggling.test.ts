/**
 * HTTP request smuggling, framing, and response-splitting regression tests
 * across NativeResponse, Http2Response, and ServerlessAdapter.
 *
 * Non-socket by design so every assertion executes deterministically in
 * sandboxed CI as well as full Linux runners.
 */
import { Axiomify, makeSerialize } from '@axiomify/core';
import { ServerlessAdapter } from '@axiomify/serverless';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { buildErrorCache } from '../src/error-cache';
import { Http2Request, Http2Response } from '../src/http2';
import { NativeResponse } from '../src/response';

describe('HTTP smuggling, framing & response-splitting regressions', () => {
  it('blocks CR/LF/NUL header-value and invalid header-name injection across Native, HTTP/2, and Serverless', async () => {
    const app = new Axiomify();
    const serialize = makeSerialize(app.serializer);

    // 1. NativeResponse
    const nativeRaw = {
      cork: (fn: () => void) => fn(),
      writeStatus: vi.fn(),
      writeHeader: vi.fn(),
      end: vi.fn(),
    } as any;
    const nativeRes = new NativeResponse(
      nativeRaw,
      app,
      { signal: new AbortController().signal } as any,
      'GET',
      serialize,
      buildErrorCache(app.serializer),
    );
    expect(() => nativeRes.header('X-Foo', 'ok\r\nSet-Cookie: evil=1')).toThrow(
      /response splitting/i,
    );
    expect(() => nativeRes.header('X-Foo', 'ok\nInjected: 1')).toThrow(
      /response splitting/i,
    );
    expect(() => nativeRes.header('X-Foo', 'ok\0bad')).toThrow(
      /response splitting/i,
    );
    expect(() => nativeRes.header('Bad Header', 'v')).toThrow(
      /response splitting/i,
    );
    expect(() => nativeRes.sendRaw('x', 'text/plain\r\nX-Evil: 1')).toThrow(
      /response splitting/i,
    );

    // 2. Http2Response
    const h2Raw = {
      writeHead: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      addTrailers: vi.fn(),
      once: vi.fn(),
    } as any;
    const h2Req = new Http2Request(
      'GET',
      '/',
      '/',
      '',
      '127.0.0.1',
      {},
      {},
      Readable.from([]),
    );
    const h2Res = new Http2Response(h2Raw, h2Req, 'GET', serialize);
    expect(() => h2Res.header('X-Foo', 'ok\r\nX-Inject: 1')).toThrow(
      /response splitting/i,
    );
    expect(() => h2Res.header('X-Bad:Name', 'v')).toThrow(
      /response splitting/i,
    );
    expect(() => h2Res.setTrailer('X-Trailer', 'v\r\nEvil: 1')).toThrow(
      /response splitting/i,
    );

    // 3. ServerlessAdapter
    const serverlessApp = new Axiomify();
    serverlessApp.route({
      method: 'GET',
      path: '/split',
      handler: (_req, res) => {
        expect(() => res.header('X-Foo', 'a\r\nSet-Cookie: x=1')).toThrow(
          /response splitting/i,
        );
        expect(() => res.header('Bad Name', 'x')).toThrow(
          /response splitting/i,
        );
        res.send({ safe: true });
      },
    });
    const slAdapter = new ServerlessAdapter(serverlessApp);
    const slRes = await slAdapter.handle(new Request('http://localhost/split'));
    expect(slRes.status).toBe(200);
    expect((await slRes.json()).data).toEqual({ safe: true });
  });

  it('never emits both Content-Length and Transfer-Encoding: chunked on NativeResponse.stream()', () => {
    const app = new Axiomify();
    const writtenHeaders: Array<[string, string]> = [];
    const nativeRaw = {
      cork: (fn: () => void) => fn(),
      writeStatus: vi.fn(),
      writeHeader: vi.fn((k: string, v: string) => {
        writtenHeaders.push([k.toLowerCase(), v]);
      }),
      write: vi.fn(() => true),
      end: vi.fn(),
      onWritable: vi.fn(),
    } as any;

    const res = new NativeResponse(
      nativeRaw,
      app,
      { signal: new AbortController().signal } as any,
      'GET',
      makeSerialize(app.serializer),
      buildErrorCache(app.serializer),
    );

    // Even if user/middleware pre-set Content-Length, streaming MUST strip it
    // before writing Transfer-Encoding: chunked (CL.TE smuggling prevention).
    res.header('Content-Length', '9999');
    res.stream(Readable.from(['hello']), 'text/plain');

    const names = writtenHeaders.map(([k]) => k);
    expect(names).toContain('transfer-encoding');
    expect(names).not.toContain('content-length');
  });

  it('strips forbidden HTTP/2 connection-specific headers (Connection, Transfer-Encoding, Keep-Alive, Upgrade)', () => {
    const app = new Axiomify();
    const writeHead = vi.fn();
    const h2Raw = {
      writeHead,
      end: vi.fn(),
      once: vi.fn(),
    } as any;
    const h2Req = new Http2Request(
      'GET',
      '/',
      '/',
      '',
      '127.0.0.1',
      {},
      {},
      Readable.from([]),
    );
    const res = new Http2Response(
      h2Raw,
      h2Req,
      'GET',
      makeSerialize(app.serializer),
    );

    res.header('Connection', 'keep-alive');
    res.header('Transfer-Encoding', 'chunked');
    res.header('Keep-Alive', 'timeout=5');
    res.header('Upgrade', 'h2c');
    res.header('X-Safe', 'ok');
    res.send({ ok: true });

    const emitted = writeHead.mock.calls[0][1] as Record<string, unknown>;
    expect(emitted['connection']).toBeUndefined();
    expect(emitted['transfer-encoding']).toBeUndefined();
    expect(emitted['keep-alive']).toBeUndefined();
    expect(emitted['upgrade']).toBeUndefined();
    expect(emitted['x-safe']).toBe('ok');
  });

  it('suppresses response bodies on HEAD, 204, 205, and 304 across NativeResponse and Http2Response', () => {
    const app = new Axiomify();
    const serialize = makeSerialize(app.serializer);

    for (const status of [204, 205, 304]) {
      const nativeEnd = vi.fn();
      const nativeRes = new NativeResponse(
        {
          cork: (fn: () => void) => fn(),
          writeStatus: vi.fn(),
          writeHeader: vi.fn(),
          end: nativeEnd,
        } as any,
        app,
        { signal: new AbortController().signal } as any,
        'GET',
        serialize,
        buildErrorCache(app.serializer),
      );
      nativeRes.status(status).send({ leaked: true });
      expect(nativeEnd).toHaveBeenCalledWith('');

      const h2End = vi.fn();
      const h2Res = new Http2Response(
        { writeHead: vi.fn(), end: h2End, once: vi.fn() } as any,
        new Http2Request(
          'GET',
          '/',
          '/',
          '',
          '127.0.0.1',
          {},
          {},
          Readable.from([]),
        ),
        'GET',
        serialize,
      );
      h2Res.status(status).send({ leaked: true });
      expect(h2End).toHaveBeenCalledWith();
    }

    // HEAD response body suppression
    const headEnd = vi.fn();
    const headRes = new NativeResponse(
      {
        cork: (fn: () => void) => fn(),
        writeStatus: vi.fn(),
        writeHeader: vi.fn(),
        end: headEnd,
      } as any,
      app,
      { signal: new AbortController().signal } as any,
      'HEAD',
      serialize,
      buildErrorCache(app.serializer),
    );
    headRes.send({ leaked: true });
    expect(headEnd).toHaveBeenCalledWith('');
  });

  it('enforces maxBodySize in ServerlessAdapter even when Content-Length under-reports streamed payload', async () => {
    const app = new Axiomify();
    app.route({
      method: 'POST',
      path: '/echo',
      handler: (_req, res) => res.send({ ok: true }),
    });
    const adapter = new ServerlessAdapter(app, { maxBodySize: 64 });

    // Under-reported Content-Length: 4 while stream actually emits 128 bytes
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(128).fill(65));
        controller.close();
      },
    });
    const req = new Request('http://localhost/echo', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': '4',
      },
      body: stream,
      // @ts-expect-error duplex required by undici/Node for streamed request bodies
      duplex: 'half',
    });

    const res = await adapter.handle(req);
    expect(res.status).toBe(413);
  });
});
