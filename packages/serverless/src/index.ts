import {
  ADAPTER_LOCK_TOKEN,
  Axiomify,
  AxiomifyRequest,
  AxiomifyResponse,
  formatSseFrame,
  HEADER_INJECTION_PATTERN,
  isValidHeaderName,
  makeSerialize,
  parseCookieHeader,
  RequestStateImpl,
  resolveClientIp,
  sanitizeRequestId,
  serializeCookie,
  streamSseAsyncIterable,
  type SerializerInput,
  type SseEvent,
  type SseFrameMeta,
  type SseStreamOptions,
} from '@axiomify/core';

// Statuses that must not carry a response body per the Fetch spec — the
// Response constructor throws if a non-null body is supplied for these.
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function generateRequestId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex: string[] = [];
  for (let i = 0; i < 16; i++) {
    hex.push(bytes[i].toString(16).padStart(2, '0'));
  }
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

function concatUint8Arrays(
  chunks: Uint8Array[],
  totalLength: number,
): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

function toUint8Array(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return textEncoder.encode(chunk);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  return textEncoder.encode(String(chunk));
}

function createBodyAsyncStream(rawBody: Uint8Array | null): unknown {
  return {
    async *[Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
      if (rawBody && rawBody.byteLength > 0) {
        yield rawBody;
      }
    },
    destroy(): void {
      /* no-op for buffered edge bodies */
    },
  };
}

function toWebReadableStream(
  readable: unknown,
  onClose: () => void,
): ReadableStream<Uint8Array> {
  // Already a Web ReadableStream
  if (
    readable &&
    typeof (readable as ReadableStream<unknown>).getReader === 'function'
  ) {
    const source = readable as ReadableStream<unknown>;
    let reader: ReadableStreamDefaultReader<unknown> | null = null;
    return new ReadableStream<Uint8Array>({
      start() {
        reader = source.getReader();
      },
      async pull(controller) {
        try {
          const { done, value } = await reader!.read();
          if (done) {
            onClose();
            controller.close();
            return;
          }
          if (value !== undefined) {
            controller.enqueue(toUint8Array(value));
          }
        } catch (err) {
          onClose();
          controller.error(err);
        }
      },
      async cancel(reason) {
        onClose();
        await reader?.cancel(reason).catch(() => {});
      },
    });
  }

  // Node Readable or any AsyncIterable<Uint8Array | string>
  const iterable = readable as AsyncIterable<unknown> & {
    destroy?: () => void;
  };
  let iterator: AsyncIterator<unknown> | null = null;

  return new ReadableStream<Uint8Array>({
    start() {
      if (iterable && typeof iterable[Symbol.asyncIterator] === 'function') {
        iterator = iterable[Symbol.asyncIterator]();
      }
    },
    async pull(controller) {
      if (!iterator) {
        onClose();
        controller.close();
        return;
      }
      try {
        const { done, value } = await iterator.next();
        if (done) {
          onClose();
          controller.close();
          return;
        }
        if (value !== undefined) {
          controller.enqueue(toUint8Array(value));
        }
      } catch (err) {
        onClose();
        controller.error(err);
      }
    },
    async cancel() {
      onClose();
      if (typeof iterable?.destroy === 'function') {
        iterable.destroy();
      } else if (iterator && typeof iterator.return === 'function') {
        await iterator.return().catch(() => {});
      }
    },
  });
}

export interface ServerlessAdapterOptions {
  /**
   * Maximum request body size in bytes. Requests exceeding this are
   * rejected with 413 before parsing. Matches the native adapter default.
   * @default 1 MiB (1_048_576)
   */
  maxBodySize?: number;
  /**
   * When true, derive the client IP from the `X-Forwarded-For` header.
   * Only enable behind a trusted proxy, as the header is client-spoofable.
   * @default false
   */
  trustProxy?: boolean;
  /**
   * Predicate approving trusted proxy hops when walking `X-Forwarded-For`
   * right-to-left. Defaults to treating all hops as untrusted unless provided.
   */
  proxyIpValidator?: (ip: string) => boolean;
}

export class ServerlessAdapter {
  private readonly _lockToken = ADAPTER_LOCK_TOKEN;
  private readonly _maxBodySize: number;
  private readonly _trustProxy: boolean;
  private readonly _proxyIpValidator?: (ip: string) => boolean;
  private readonly _serialize: (input: SerializerInput) => unknown;

  constructor(
    private readonly app: Axiomify,
    options: ServerlessAdapterOptions = {},
  ) {
    this.app.lockRoutes(ADAPTER_LOCK_TOKEN, '@axiomify/serverless');
    this._maxBodySize = options.maxBodySize ?? 1_048_576;
    this._trustProxy = options.trustProxy ?? false;
    this._proxyIpValidator = options.proxyIpValidator;
    // Capture the configured serializer after routes are locked, mirroring the
    // native adapter, so serverless responses share the same envelope shape.
    this._serialize = makeSerialize(this.app.serializer);
  }

  /**
   * Reads the request body while enforcing `maxBodySize`. When the body is a
   * readable stream it is consumed chunk-by-chunk and aborted as soon as the
   * accumulated size exceeds the cap — the full payload is never buffered.
   * Falls back to `arrayBuffer()` (then a post-read check) only on runtimes
   * that don't expose a streamable `request.body`.
   */
  private async readBodyWithLimit(
    request: Request,
  ): Promise<{ overLimit: boolean; bytes: Uint8Array | null }> {
    const stream = request.body as ReadableStream<Uint8Array> | null;
    if (stream && typeof stream.getReader === 'function') {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > this._maxBodySize) {
            await reader.cancel().catch(() => {});
            return { overLimit: true, bytes: null };
          }
          chunks.push(
            new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
          );
        }
      } catch {
        // Reading failed — treat as an empty body.
        return { overLimit: false, bytes: null };
      }
      return {
        overLimit: false,
        bytes: chunks.length ? concatUint8Arrays(chunks, total) : null,
      };
    }

    // Fallback: no streamable body — buffer, then check.
    try {
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength > this._maxBodySize) {
        return { overLimit: true, bytes: null };
      }
      return { overLimit: false, bytes: buf };
    } catch {
      return { overLimit: false, bytes: null };
    }
  }

  public async handle(request: Request): Promise<Response> {
    const method = (request.method || 'GET').toUpperCase() as any;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(request.url, 'http://localhost');
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    const path = parsedUrl.pathname;
    const url = parsedUrl.pathname + parsedUrl.search;

    // Parse query params (null-prototype container + dangerous key skip prevents prototype pollution)
    const query: Record<string, string | string[]> = Object.create(null);
    for (const [key, val] of parsedUrl.searchParams.entries()) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      const existing = query[key];
      if (existing !== undefined) {
        if (Array.isArray(existing)) {
          existing.push(val);
        } else {
          query[key] = [existing, val];
        }
      } else {
        query[key] = val;
      }
    }

    const headers: Record<string, string | string[]> = Object.create(null);
    request.headers.forEach((value, key) => {
      const k = key.toLowerCase();
      const existing = headers[k];
      if (existing === undefined) {
        headers[k] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        headers[k] = [existing, value];
      }
    });

    // Read body if method allows payload
    const hasBody = request.body && !['GET', 'HEAD'].includes(method);
    let rawBody: Uint8Array | null = null;
    let body: unknown = null;
    if (hasBody) {
      // M5 (CWE-400): cap request body size to avoid unbounded buffering.
      // Cheap fast-path — reject on a declared Content-Length over the cap.
      const contentLength = Number(headers['content-length'] as string);
      if (Number.isFinite(contentLength) && contentLength > this._maxBodySize) {
        return new Response('Payload Too Large', { status: 413 });
      }
      // Then read the body incrementally and abort the moment it crosses the
      // cap, so a streamed or Content-Length-underreporting client cannot
      // force the whole payload to be materialized before the check runs.
      const read = await this.readBodyWithLimit(request);
      if (read.overLimit) {
        return new Response('Payload Too Large', { status: 413 });
      }
      rawBody = read.bytes;
    }

    if (rawBody && rawBody.byteLength > 0) {
      const contentType = (
        (headers['content-type'] as string) || ''
      ).toLowerCase();
      if (contentType.includes('application/json')) {
        try {
          body = JSON.parse(textDecoder.decode(rawBody));
        } catch {
          body = undefined;
        }
      } else if (contentType.includes('application/x-www-form-urlencoded')) {
        const params = new URLSearchParams(textDecoder.decode(rawBody));
        const parsed: Record<string, string | string[]> = Object.create(null);
        for (const [key, val] of params.entries()) {
          if (
            key === '__proto__' ||
            key === 'constructor' ||
            key === 'prototype'
          ) {
            continue;
          }
          const existing = parsed[key];
          if (existing !== undefined) {
            if (Array.isArray(existing)) {
              existing.push(val);
            } else {
              parsed[key] = [existing, val];
            }
          } else {
            parsed[key] = val;
          }
        }
        body = parsed;
      } else {
        body = rawBody;
      }
    }

    // Derive client IP from X-Forwarded-For only when trustProxy is true,
    // picking the rightmost untrusted hop instead of trusting the entire raw header.
    let ip = '';
    if (this._trustProxy) {
      const xff = headers['x-forwarded-for'];
      const firstXff = Array.isArray(xff) ? xff.join(',') : xff;
      if (firstXff) {
        if (this._proxyIpValidator) {
          const hops = firstXff
            .split(',')
            .map((h) => h.trim())
            .filter(Boolean);
          for (let i = hops.length - 1; i >= 0; i--) {
            if (!this._proxyIpValidator(hops[i])) {
              ip = hops[i];
              break;
            }
          }
        } else {
          const hops = firstXff
            .split(',')
            .map((h) => h.trim())
            .filter(Boolean);
          ip = hops[hops.length - 1] ?? '';
        }
      }
      if (!ip && this._proxyIpValidator) {
        ip = resolveClientIp('', xff, this._proxyIpValidator);
      }
    }

    // Lazy cookie parsing — the header is only parsed on first access.
    let parsedRequestCookies: Record<string, string> | undefined;

    const req: AxiomifyRequest = {
      id: sanitizeRequestId(headers['x-request-id'], generateRequestId),
      method,
      url,
      path,
      ip,
      headers,
      body,
      query,
      params: Object.create(null),
      state: new RequestStateImpl(),
      raw: request,
      stream: createBodyAsyncStream(rawBody) as AxiomifyRequest['stream'],
      signal: request.signal,
      get cookies() {
        const cookieHdr = headers['cookie'];
        return (parsedRequestCookies ??= parseCookieHeader(
          Array.isArray(cookieHdr) ? cookieHdr.join('; ') : (cookieHdr ?? ''),
        ));
      },
    };

    // Captured once per request; used by res.send to build the response
    // envelope through the app's configured serializer (see native adapter).
    const serialize = this._serialize;

    return new Promise<Response>((resolve, reject) => {
      let responseStatusCode = 200;
      const responseHeaders = new Headers();
      let responseBody: BodyInit | null = null;
      let headersSent = false;
      let isStreaming = false;
      let sseController: ReadableStreamDefaultController<Uint8Array> | null =
        null;
      let sseHeartbeat: ReturnType<typeof setInterval> | null = null;
      let sseAbortListener: (() => void) | null = null;
      let sseClosed = false;

      const closeSse = () => {
        if (sseClosed) return;
        sseClosed = true;
        if (sseHeartbeat) clearInterval(sseHeartbeat);
        if (sseAbortListener)
          request.signal.removeEventListener('abort', sseAbortListener);
        if (sseController) {
          try {
            sseController.close();
          } catch {
            // Stream controller may already be closed/cancelled.
          }
          sseController = null;
        }
        res.onStreamClose?.();
      };

      const res: AxiomifyResponse = {
        status(code) {
          responseStatusCode = code;
          return this;
        },
        header(key, value) {
          if (!isValidHeaderName(key) || HEADER_INJECTION_PATTERN.test(value)) {
            throw new Error(
              '[@axiomify/serverless] header() rejected invalid name or CR/LF/NUL value (response splitting prevention)',
            );
          }
          responseHeaders.set(key, value);
          return this;
        },
        getHeader(key) {
          return responseHeaders.get(key) || undefined;
        },
        removeHeader(key) {
          responseHeaders.delete(key);
          return this;
        },
        cookie(name, value, options) {
          // Headers.append is the Fetch-spec mechanism for multiple
          // Set-Cookie lines; set() would fold them into one invalid header.
          responseHeaders.append(
            'set-cookie',
            serializeCookie(name, value, options),
          );
          return this;
        },
        clearCookie(name, options) {
          responseHeaders.append(
            'set-cookie',
            serializeCookie(name, '', {
              ...options,
              expires: new Date(0),
              maxAge: 0,
            }),
          );
          return this;
        },
        send(data, message) {
          if (headersSent) return;
          headersSent = true;

          // Route every response through the configured serializer so the
          // envelope (status/message/data), custom serializers, and error
          // metadata are identical to the native adapter. Raw/unwrapped
          // payloads remain available via sendRaw().
          const payload = serialize({
            data,
            message,
            statusCode: responseStatusCode,
            isError: responseStatusCode >= 400,
            req,
          });

          if (payload === null || payload === undefined) {
            responseBody = null;
          } else {
            responseBody = JSON.stringify(payload);
            if (!responseHeaders.has('content-type')) {
              responseHeaders.set(
                'content-type',
                'application/json; charset=utf-8',
              );
            }
          }

          // HEAD and null-body statuses (204/205/304) must not carry a body —
          // the Fetch Response constructor throws otherwise.
          const finalBody =
            method === 'HEAD' || NULL_BODY_STATUSES.has(responseStatusCode)
              ? null
              : responseBody;

          resolve(
            new Response(finalBody, {
              status: responseStatusCode,
              headers: responseHeaders,
            }),
          );
        },
        sendRaw(payload, contentType) {
          if (headersSent) return;
          if (contentType && HEADER_INJECTION_PATTERN.test(contentType)) {
            throw new Error(
              '[@axiomify/serverless] sendRaw() rejected CR/LF/NUL in contentType (response splitting prevention)',
            );
          }
          headersSent = true;

          responseBody = payload as BodyInit;
          if (contentType) {
            responseHeaders.set('content-type', contentType);
          }

          const finalBody =
            method === 'HEAD' || NULL_BODY_STATUSES.has(responseStatusCode)
              ? null
              : responseBody;
          resolve(
            new Response(finalBody, {
              status: responseStatusCode,
              headers: responseHeaders,
            }),
          );
        },
        stream(readable, contentType) {
          if (headersSent) return;
          if (contentType && HEADER_INJECTION_PATTERN.test(contentType)) {
            throw new Error(
              '[@axiomify/serverless] stream() rejected CR/LF/NUL in contentType (response splitting prevention)',
            );
          }
          headersSent = true;

          if (contentType) {
            responseHeaders.set('content-type', contentType);
          }

          if (method === 'HEAD' || NULL_BODY_STATUSES.has(responseStatusCode)) {
            if (typeof (readable as any)?.destroy === 'function') {
              (readable as any).destroy();
            }
            resolve(
              new Response(null, {
                status: responseStatusCode,
                headers: responseHeaders,
              }),
            );
            return;
          }

          isStreaming = true;

          let streamClosed = false;
          const triggerClose = () => {
            if (!streamClosed) {
              streamClosed = true;
              if (res.onStreamClose) {
                res.onStreamClose();
              }
            }
          };

          const webStream = toWebReadableStream(readable, triggerClose);
          resolve(
            new Response(webStream, {
              status: responseStatusCode,
              headers: responseHeaders,
            }),
          );
        },
        sseInit(sseHeartbeatMs) {
          if (headersSent) return;
          headersSent = true;

          if (method === 'HEAD' || NULL_BODY_STATUSES.has(responseStatusCode)) {
            resolve(
              new Response(null, {
                status: responseStatusCode,
                headers: responseHeaders,
              }),
            );
            return;
          }

          isStreaming = true;
          responseHeaders.set('content-type', 'text/event-stream');
          if (!responseHeaders.has('cache-control'))
            responseHeaders.set('cache-control', 'no-cache');
          if (!responseHeaders.has('connection'))
            responseHeaders.set('connection', 'keep-alive');

          const webSseStream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseController = controller;
            },
            cancel() {
              closeSse();
            },
          });

          sseAbortListener = () => closeSse();
          request.signal.addEventListener('abort', sseAbortListener, {
            once: true,
          });

          resolve(
            new Response(webSseStream, {
              status: responseStatusCode,
              headers: responseHeaders,
            }),
          );

          if (sseHeartbeatMs && sseHeartbeatMs > 0) {
            sseHeartbeat = setInterval(
              () => res.sseSend?.(null, 'ping'),
              sseHeartbeatMs,
            );
            (sseHeartbeat as { unref?: () => void }).unref?.();
          }
        },
        sseSend(data, event, meta?: SseFrameMeta) {
          const frame = formatSseFrame(data, event, meta);
          if (!headersSent) res.sseInit?.();
          if (!sseController || sseClosed) return;
          sseController.enqueue(textEncoder.encode(frame));
        },
        async sse(source: AsyncIterable<SseEvent>, options?: SseStreamOptions) {
          await streamSseAsyncIterable(res, source, options, request.signal);
          closeSse();
        },
        capabilities: { sse: true, streaming: true },
        get statusCode() {
          return responseStatusCode;
        },
        raw: null,
        get headersSent() {
          return headersSent;
        },
        get isStreaming() {
          return isStreaming;
        },
        set isStreaming(val) {
          isStreaming = !!val;
        },
        onStreamClose: null,
      };

      this.app.handle(req, res).catch((err) => {
        if (!headersSent) {
          reject(err);
        }
      });
    });
  }
}
