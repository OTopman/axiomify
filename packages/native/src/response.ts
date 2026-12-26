import type {
  Axiomify,
  AxiomifyResponse,
  CookieOptions,
  HttpMethod,
  ResponseCapabilities,
  SerializerInput,
} from '@axiomify/core';
import {
  HEADER_INJECTION_PATTERN,
  formatSseFrame,
  isValidHeaderName,
  serializeCookie,
  streamSseAsyncIterable,
  type SseEvent,
  type SseFrameMeta,
  type SseStreamOptions,
} from '@axiomify/core';
import type { HttpResponse as UWSResponse } from 'uWebSockets.js';
import { ErrorCache, statusLine } from './error-cache';
import type { NativeRequest } from './request';

const NATIVE_CAPABILITIES: ResponseCapabilities = {
  sse: true,
  streaming: true,
  trailers: false,
};

const BODYLESS_STATUS_CODES = new Set([204, 205, 304]);

// Bounded cache of RFC 9110 validated header names -> lowercase form.
// Eliminates repeated regex validation and `.toLowerCase()` string allocations
// for the fixed set of standard response headers while capping size against
// attacker-controlled dynamic header names.
const VALIDATED_HEADER_NAME_CACHE = new Map<string, string>();
const HEADER_NAME_CACHE_LIMIT = 512;

function validateAndNormalizeHeaderName(key: string): string | null {
  const cached = VALIDATED_HEADER_NAME_CACHE.get(key);
  if (cached !== undefined) return cached;
  if (!isValidHeaderName(key)) return null;
  const lower = key.toLowerCase();
  if (VALIDATED_HEADER_NAME_CACHE.size < HEADER_NAME_CACHE_LIMIT) {
    VALIDATED_HEADER_NAME_CACHE.set(key, lower);
  }
  return lower;
}

/** SIMD-backed CR/LF/NUL injection check — equivalent to /[\r\n\0]/. */
function hasHeaderInjection(value: string): boolean {
  return (
    value.indexOf('\r') !== -1 ||
    value.indexOf('\n') !== -1 ||
    value.indexOf('\0') !== -1
  );
}

/** Pre-validated static header tuple: `[lowercaseName, originalName, value]`. */
export type PrevalidatedHeaderTuple = readonly [string, string, string];

/**
 * `AxiomifyResponse` implementation backed by uWebSockets.js.
 *
 * Hot-path architecture:
 *   - `_headers` is lazily allocated (`null` until a header is set) and keyed
 *     by lowercase header name (`Record<string, [string, string]>`), giving
 *     O(1) case-insensitive set/get/delete with zero `Object.keys()` scans.
 *   - `_helmetHeaders` + `_blockedHeaders` allow `@axiomify/helmet` to apply
 *     startup-validated static headers and enforce late header stripping via
 *     two pointer assignments (zero `Object.defineProperty`, zero per-request
 *     closures, zero V8 hidden-class deopt).
 *   - When `_inSyncCallback` is true (inside uWS's already-corked synchronous
 *     `onHttp` callback), `send()` writes directly without a redundant
 *     JS→C++ `cork()` closure bounce and skips `writeStatus('200 OK')` (uWS
 *     defaults to `200 OK`). Async sends always `cork()`.
 */
export class NativeResponse implements AxiomifyResponse {
  public statusCode = 200;
  public headersSent = false;
  public aborted = false;
  public isStreaming = false;
  public onStreamClose: (() => void) | null = null;
  public raw: UWSResponse;
  public readonly capabilities: ResponseCapabilities = NATIVE_CAPABILITIES;
  public payload?: unknown;
  public responseMessage?: string;

  /**
   * True ONLY while executing synchronously inside uWS's auto-corked `onHttp`
   * callback. Cleared to `false` by `NativeAdapter` before returning from the
   * callback so every async write properly enters `raw.cork(...)`.
   * @internal
   */
  public _inSyncCallback = false;

  private readonly _app: Axiomify;
  private readonly _req: NativeRequest;
  private readonly _method: HttpMethod;
  private readonly _serialize: (input: SerializerInput) => unknown;
  private readonly _errorCache: ErrorCache;

  // Lazy O(1) case-insensitive header store: lowerKey -> value (no tuple allocs)
  private _headers: Record<string, string> | null = null;

  // Pre-validated startup-constant headers & blocked header names from Helmet.
  private _helmetHeaders: readonly PrevalidatedHeaderTuple[] | null = null;
  private _helmetHeaderMap: Record<string, string> | null = null;
  private _removedHelmetHeaders: Set<string> | null = null;
  private _blockedHeaders: ReadonlySet<string> | null = null;

  // Set-Cookie lines are kept out of _headers: RFC 6265 forbids folding.
  private _cookies: string[] | null = null;

  private static readonly SSE_PENDING_BYTE_CAP = 1 * 1024 * 1024;
  private _pendingSse: string[] | null = null;
  private _pendingSseBytes = 0;
  private _flushingSse = false;

  private readonly _onHeadersSent?: () => void;

  constructor(
    res: UWSResponse,
    app: Axiomify,
    req: NativeRequest,
    method: HttpMethod,
    serialize: (input: SerializerInput) => unknown,
    errorCache: ErrorCache,
    onHeadersSent?: () => void,
  ) {
    this.raw = res;
    this._app = app;
    this._req = req;
    this._method = method;
    this._serialize = serialize;
    this._errorCache = errorCache;
    this._onHeadersSent = onHeadersSent;
  }

  /**
   * Zero-allocation fast-path for `@axiomify/helmet`.
   * All tuples in `staticHeaders` MUST already have been validated at startup
   * with `isValidHeaderName()` and `HEADER_INJECTION_PATTERN`.
   * @internal
   */
  public _applyHelmetFast(
    staticHeaders: readonly PrevalidatedHeaderTuple[],
    staticHeaderMap: Record<string, string>,
    blockedHeaders: ReadonlySet<string> | null,
  ): void {
    this._helmetHeaders = staticHeaders;
    this._helmetHeaderMap = staticHeaderMap;
    this._blockedHeaders = blockedHeaders;
    if (blockedHeaders !== null && this._headers !== null) {
      for (const lower of blockedHeaders) {
        delete this._headers[lower];
      }
    }
  }

  /**
   * Fast-path for trusted internal core headers (e.g. `X-Request-Id` already
   * validated by `sanitizeRequestId()` against RFC 9110 token characters).
   * @internal
   */
  public _setTrustedHeader(
    lowerKey: string,
    _key: string,
    value: string,
  ): void {
    const headers = this._headers ?? (this._headers = Object.create(null));
    headers[lowerKey] = value;
    if (this._removedHelmetHeaders !== null) {
      this._removedHelmetHeaders.delete(lowerKey);
    }
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  header(key: string, value: string): this {
    const lower = validateAndNormalizeHeaderName(key);
    if (lower === null || hasHeaderInjection(value)) {
      throw new Error(
        `[Axiomify/native] header() rejected invalid name or CR/LF/NUL value ` +
          `(response splitting prevention). Use RFC 9110 header tokens and strip control characters before ` +
          `passing user-controlled data to res.header().`,
      );
    }
    const headers = this._headers ?? (this._headers = Object.create(null));
    headers[lower] = value;
    if (this._removedHelmetHeaders !== null) {
      this._removedHelmetHeaders.delete(lower);
    }
    return this;
  }

  getHeader(key: string): string | undefined {
    const lower = VALIDATED_HEADER_NAME_CACHE.get(key) ?? key.toLowerCase();
    if (this._headers !== null) {
      const val = this._headers[lower];
      if (val !== undefined) return val;
    }
    if (
      this._helmetHeaderMap !== null &&
      (this._removedHelmetHeaders === null ||
        !this._removedHelmetHeaders.has(lower))
    ) {
      return this._helmetHeaderMap[lower];
    }
    return undefined;
  }

  removeHeader(key: string): this {
    const lower = VALIDATED_HEADER_NAME_CACHE.get(key) ?? key.toLowerCase();
    if (this._headers !== null) {
      delete this._headers[lower];
    }
    if (
      this._helmetHeaderMap !== null &&
      this._helmetHeaderMap[lower] !== undefined
    ) {
      (this._removedHelmetHeaders ??= new Set()).add(lower);
    }
    return this;
  }

  setTrailer(_name: string, _value: string): this {
    throw new Error(
      '[Axiomify/native] NativeResponse (uWebSockets.js) does not support HTTP trailers. Use Http2Adapter when HTTP trailers are required.',
    );
  }

  cookie(name: string, value: string, options?: CookieOptions): this {
    (this._cookies ??= []).push(serializeCookie(name, value, options));
    return this;
  }

  clearCookie(
    name: string,
    options?: Pick<CookieOptions, 'domain' | 'path' | 'secure' | 'sameSite'>,
  ): this {
    return this.cookie(name, '', {
      ...options,
      expires: new Date(0),
      maxAge: 0,
    });
  }

  private _writeCookies(): void {
    if (this._cookies === null) return;
    for (let i = 0; i < this._cookies.length; i++) {
      this.raw.writeHeader('Set-Cookie', this._cookies[i]);
    }
  }

  private _mustSuppressBody(): boolean {
    return (
      this._method === 'HEAD' || BODYLESS_STATUS_CODES.has(this.statusCode)
    );
  }

  private _hasContentType(): boolean {
    if (this._headers !== null && this._headers['content-type'] !== undefined) {
      return true;
    }
    if (
      this._helmetHeaderMap !== null &&
      this._helmetHeaderMap['content-type'] !== undefined &&
      (this._removedHelmetHeaders === null ||
        !this._removedHelmetHeaders.has('content-type'))
    ) {
      return true;
    }
    return false;
  }

  private _writeAllHeaders(): void {
    const raw = this.raw;
    const headers = this._headers;
    const helmet = this._helmetHeaders;
    const blocked = this._blockedHeaders;

    if (helmet !== null) {
      const removed = this._removedHelmetHeaders;
      if (headers === null && removed === null && blocked === null) {
        for (let i = 0; i < helmet.length; i++) {
          const entry = helmet[i];
          raw.writeHeader(entry[1], entry[2]);
        }
      } else {
        for (let i = 0; i < helmet.length; i++) {
          const entry = helmet[i];
          const lower = entry[0];
          if (
            (headers !== null && headers[lower] !== undefined) ||
            (removed !== null && removed.has(lower)) ||
            (blocked !== null && blocked.has(lower))
          ) {
            continue;
          }
          raw.writeHeader(entry[1], entry[2]);
        }
      }
    }

    if (headers !== null) {
      if (blocked === null) {
        for (const lower in headers) {
          raw.writeHeader(lower, headers[lower]);
        }
      } else {
        for (const lower in headers) {
          if (blocked.has(lower)) {
            delete headers[lower];
            continue;
          }
          raw.writeHeader(lower, headers[lower]);
        }
      }
    }
  }

  private _commitJsonSend(body: string): void {
    const raw = this.raw;
    if (this.statusCode !== 200) {
      raw.writeStatus(statusLine(this.statusCode));
    }
    if (!this._hasContentType()) {
      raw.writeHeader('Content-Type', 'application/json');
    }
    if (this._helmetHeaders !== null || this._headers !== null) {
      this._writeAllHeaders();
    }
    if (this._cookies !== null) {
      this._writeCookies();
    }
    raw.end(this._mustSuppressBody() ? '' : body);
  }

  send<T>(data: T, message?: string): void {
    if (this.headersSent || this.aborted) return;
    this.headersSent = true;
    this._onHeadersSent?.();

    const payload = this._serialize({
      data,
      message,
      statusCode: this.statusCode,
      isError: this.statusCode >= 400,
      req: this._req,
    });

    this.payload = payload;
    this.responseMessage = message;

    const body = JSON.stringify(payload);

    if (this._inSyncCallback) {
      this._commitJsonSend(body);
    } else {
      this.raw.cork(() => {
        this._commitJsonSend(body);
      });
    }
  }

  sendRaw(payload: unknown, contentType = 'text/plain'): void {
    if (this.headersSent || this.aborted) return;
    if (HEADER_INJECTION_PATTERN.test(contentType)) {
      throw new Error(
        `[Axiomify/native] sendRaw() rejected CR/LF in contentType (response splitting prevention).`,
      );
    }
    this.headersSent = true;
    this._onHeadersSent?.();

    const body =
      typeof payload === 'string'
        ? payload
        : Buffer.isBuffer(payload)
          ? payload
          : String(payload);

    const commit = () => {
      if (this.statusCode !== 200) {
        this.raw.writeStatus(statusLine(this.statusCode));
      }
      if (!this._hasContentType()) {
        this.raw.writeHeader('Content-Type', contentType);
      }
      if (this._helmetHeaders !== null || this._headers !== null) {
        this._writeAllHeaders();
      }
      if (this._cookies !== null) {
        this._writeCookies();
      }
      this.raw.end(this._mustSuppressBody() ? '' : (body as string));
    };

    if (this._inSyncCallback) {
      commit();
    } else {
      this.raw.cork(commit);
    }
  }

  stream(
    readable: import('stream').Readable,
    contentType = 'application/octet-stream',
  ): void {
    if (this.headersSent || this.aborted) return;
    if (HEADER_INJECTION_PATTERN.test(contentType)) {
      throw new Error(
        `[Axiomify/native] stream() rejected CR/LF in contentType (response splitting prevention).`,
      );
    }
    this.headersSent = true;
    this._onHeadersSent?.();

    if (this._mustSuppressBody()) {
      this.removeHeader('content-length');
      this.raw.cork(() => {
        this.raw.writeStatus(statusLine(this.statusCode));
        if (!this._hasContentType()) {
          this.raw.writeHeader('Content-Type', contentType);
        }
        this._writeAllHeaders();
        this._writeCookies();
        this.raw.end('');
      });
      readable.destroy();
      return;
    }

    this.isStreaming = true;

    this.raw.cork(() => {
      this.raw.writeStatus(statusLine(this.statusCode));
      if (!this._hasContentType()) {
        this.raw.writeHeader('Content-Type', contentType);
      }
      this.removeHeader('content-length');
      this.raw.writeHeader('Transfer-Encoding', 'chunked');
      this._writeAllHeaders();
      this._writeCookies();
    });

    const PENDING_BYTE_CAP = 8 * 1024 * 1024;
    const pending: Uint8Array[] = [];
    let pendingBytes = 0;
    let flushing = false;
    const res = this.raw;
    const self = this;

    const flush = (): boolean => {
      if (self.aborted) {
        readable.destroy();
        return true;
      }
      while (pending.length > 0) {
        const chunk = pending[0];
        const ok = res.write(
          chunk.buffer.slice(
            chunk.byteOffset,
            chunk.byteOffset + chunk.byteLength,
          ) as ArrayBuffer,
        );
        if (!ok) {
          readable.pause();
          if (!flushing) {
            flushing = true;
            res.onWritable(() => {
              flushing = false;
              const drained = flush();
              if (drained) readable.resume();
              return drained;
            });
          }
          return false;
        }
        pending.shift();
        pendingBytes -= chunk.byteLength;
      }
      return true;
    };

    readable.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (pendingBytes + buf.byteLength > PENDING_BYTE_CAP) {
        readable.destroy(
          new Error(
            `[Axiomify/native] response stream exceeded pending-bytes cap ` +
              `(${PENDING_BYTE_CAP}). Client is too slow or not consuming.`,
          ),
        );
        return;
      }
      pending.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      pendingBytes += buf.byteLength;
      flush();
    });

    readable.on('end', () => {
      if (self.aborted) return;
      if (flush()) res.end();
      else {
        res.onWritable(() => {
          if (flush()) {
            res.end();
            return true;
          }
          return false;
        });
      }
    });

    readable.on('error', () => {
      if (!self.aborted) res.end();
    });

    if (this._req.signal.aborted) {
      readable.destroy();
    } else {
      const abortListener = () => {
        readable.destroy();
      };
      this._req.signal.addEventListener('abort', abortListener);
      readable.on('close', () => {
        this._req.signal.removeEventListener('abort', abortListener);
        self.onStreamClose?.();
      });
    }
  }

  sseInit(sseHeartbeatMs?: number): void {
    if (this.headersSent || this.aborted) return;
    this.headersSent = true;
    this._onHeadersSent?.();

    this.removeHeader('content-type');
    this.removeHeader('cache-control');
    this.removeHeader('connection');

    this.raw.cork(() => {
      this.raw.writeStatus(statusLine(this.statusCode));
      this.raw.writeHeader('Content-Type', 'text/event-stream');
      this.raw.writeHeader('Cache-Control', 'no-cache');
      this.raw.writeHeader('Connection', 'keep-alive');
      this._writeAllHeaders();
      this._writeCookies();
    });

    if (sseHeartbeatMs) {
      const interval = setInterval(() => {
        this.sseSend(null, 'ping');
      }, sseHeartbeatMs);
      this._req.signal.addEventListener('abort', () => clearInterval(interval));
    }

    this.isStreaming = true;
    const abortListener = () => {
      this.onStreamClose?.();
    };
    this._req.signal.addEventListener('abort', abortListener);
  }

  private _flushSse(): boolean {
    if (this.aborted) return true;
    const queue = this._pendingSse;
    if (!queue) return true;
    const res = this.raw;
    while (queue.length > 0) {
      const chunk = queue[0];
      const ok = res.write(chunk);
      if (!ok) {
        if (!this._flushingSse) {
          this._flushingSse = true;
          res.onWritable(() => {
            this._flushingSse = false;
            return this._flushSse();
          });
        }
        return false;
      }
      queue.shift();
      this._pendingSseBytes -= chunk.length;
    }
    return true;
  }

  sseSend(data: any, event?: string, meta?: SseFrameMeta): void {
    if (this.aborted) return;
    const payload = formatSseFrame(data, event, meta);
    if (!this.headersSent) {
      this.sseInit();
    }

    if (
      this._pendingSseBytes + payload.length >
      NativeResponse.SSE_PENDING_BYTE_CAP
    ) {
      this.aborted = true;
      try {
        this.raw.cork(() => this.raw.end());
      } catch {
        /* already ended */
      }
      return;
    }

    (this._pendingSse ??= []).push(payload);
    this._pendingSseBytes += payload.length;
    this._flushSse();
  }

  async sse(
    source: AsyncIterable<SseEvent>,
    options?: SseStreamOptions,
  ): Promise<void> {
    await streamSseAsyncIterable(this, source, options, this._req.signal);
    if (!this.aborted) {
      try {
        this.raw.cork(() => this.raw.end());
      } catch {
        /* already ended */
      }
      this.onStreamClose?.();
    }
  }
}
