import { Axiomify, makeSerialize } from '@axiomify/core';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { buildErrorCache } from '../src/error-cache';
import { Http2Adapter, Http2Request, Http2Response } from '../src/http2';
import { NativeAdapter } from '../src/index';
import { NativeResponse } from '../src/response';

describe('NativeAdapter & Http2Adapter — Unix socket & transport enhancements', () => {
  it('enforces mutual exclusivity between port and socketPath and validates socketPath', () => {
    expect(
      () =>
        new NativeAdapter(new Axiomify(), {
          port: 3000,
          socketPath: '/tmp/ax.sock',
        }),
    ).toThrow(/configure either `port` or `socketPath`, not both/i);

    expect(() => new NativeAdapter(new Axiomify(), { socketPath: '' })).toThrow(
      /non-empty path/,
    );

    expect(
      () => new NativeAdapter(new Axiomify(), { socketPath: '/tmp/a\0b.sock' }),
    ).toThrow(/NUL/);

    const unixNative = new NativeAdapter(new Axiomify(), {
      socketPath: '/tmp/ax-test.sock',
    });
    expect(unixNative.socketPath).toBe('/tmp/ax-test.sock');
    expect(() => unixNative.listenClustered()).toThrow(
      /does not support Unix domain sockets/,
    );

    expect(
      () =>
        new Http2Adapter(new Axiomify(), {
          h2c: true,
          port: 3000,
          socketPath: '/tmp/ax-h2.sock',
        }),
    ).toThrow(/configure either `port` or `socketPath`, not both/i);

    const unixH2 = new Http2Adapter(new Axiomify(), {
      h2c: true,
      socketPath: '/tmp/ax-h2-test.sock',
    });
    expect(unixH2.socketPath).toBe('/tmp/ax-h2-test.sock');
  });

  it('Http2Response supports setTrailer(), emits Trailer header, and calls addTrailers()', () => {
    const writeHead = vi.fn();
    const write = vi.fn();
    const addTrailers = vi.fn();
    const end = vi.fn();
    const rawRes = {
      writeHead,
      write,
      addTrailers,
      end,
      once: vi.fn(),
    } as any;

    const req = new Http2Request(
      'GET',
      '/test',
      '/test',
      '',
      '127.0.0.1',
      {},
      {},
      Readable.from([]),
    );
    const app = new Axiomify();
    const res = new Http2Response(
      rawRes,
      req,
      'GET',
      makeSerialize(app.serializer),
    );

    expect(res.capabilities.trailers).toBe(true);
    expect(() => res.setTrailer('Bad Name', 'v')).toThrow(/rejected/);
    expect(() => res.setTrailer('X-Ok', 'a\r\nb')).toThrow(/rejected/);
    expect(() => res.setTrailer('Connection', 'close')).toThrow(/forbidden/);

    res.setTrailer('Server-Timing', 'db;dur=4.2');
    res.send({ ok: true });

    expect(writeHead).toHaveBeenCalledWith(
      200,
      expect.objectContaining({
        'content-type': 'application/json',
        trailer: 'server-timing',
      }),
    );
    expect(write).toHaveBeenCalled();
    expect(addTrailers).toHaveBeenCalledWith({
      'server-timing': 'db;dur=4.2',
    });
    expect(end).toHaveBeenCalled();
  });

  it('NativeResponse reports trailers: false and rejects setTrailer() clearly', () => {
    const app = new Axiomify();
    const req = { signal: new AbortController().signal } as any;
    const raw = {
      cork: (fn: () => void) => fn(),
      writeStatus: vi.fn(),
      writeHeader: vi.fn(),
      write: vi.fn(() => true),
      end: vi.fn(),
    } as any;

    const res = new NativeResponse(
      raw,
      app,
      req,
      'GET',
      makeSerialize(app.serializer),
      buildErrorCache(app.serializer),
    );
    expect(res.capabilities.trailers).toBe(false);
    expect(() => res.setTrailer('X-Checksum', 'abc')).toThrow(
      /does not support HTTP trailers/,
    );
  });

  it('NativeResponse.sse() and Http2Response.sse() stream async iterables and abort cleanly', async () => {
    // 1. NativeResponse.sse() stops and calls iterator.return() on client abort
    const app = new Axiomify();
    const controller = new AbortController();
    const req = { signal: controller.signal } as any;
    const written: string[] = [];
    const raw = {
      cork: (fn: () => void) => fn(),
      writeStatus: vi.fn(),
      writeHeader: vi.fn(),
      write: vi.fn((chunk: string) => {
        written.push(chunk);
        return true;
      }),
      end: vi.fn(),
    } as any;

    const nativeRes = new NativeResponse(
      raw,
      app,
      req,
      'GET',
      makeSerialize(app.serializer),
      buildErrorCache(app.serializer),
    );

    let returned = false;
    const source: AsyncIterable<{
      data: unknown;
      event?: string;
      id?: string;
    }> = {
      [Symbol.asyncIterator]() {
        let step = 0;
        return {
          async next() {
            step++;
            if (step === 1) {
              return {
                done: false,
                value: { data: { n: 1 }, event: 'tick', id: 'e1' },
              };
            }
            // Hang on step 2 until client aborts
            return await new Promise(() => {});
          },
          async return() {
            returned = true;
            return { done: true, value: undefined };
          },
        };
      },
    };

    const ssePromise = nativeRes.sse(source);
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    await ssePromise;

    expect(written).toEqual(['id: e1\nevent: tick\ndata: {"n":1}\n\n']);
    expect(returned).toBe(true);

    // 2. Http2Response.sse() completes cleanly and ends the response
    const h2Chunks: string[] = [];
    const h2Raw = {
      writeHead: vi.fn(),
      write: vi.fn((c: string) => {
        h2Chunks.push(c);
        return true;
      }),
      end: vi.fn(),
      once: vi.fn(),
    } as any;
    const h2Req = new Http2Request(
      'GET',
      '/sse',
      '/sse',
      '',
      '127.0.0.1',
      {},
      {},
      Readable.from([]),
    );
    const h2Res = new Http2Response(
      h2Raw,
      h2Req,
      'GET',
      makeSerialize(app.serializer),
    );
    async function* gen() {
      yield { data: 'hello', event: 'msg', id: '42', retry: 2000 };
    }
    await h2Res.sse(gen());
    expect(h2Chunks).toEqual([
      'id: 42\nretry: 2000\nevent: msg\ndata: hello\n\n',
    ]);
    expect(h2Raw.end).toHaveBeenCalled();
  });
});
