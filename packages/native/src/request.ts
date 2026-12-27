import type {
  AxiomifyRequest,
  HttpMethod,
  RequestState,
  RouteDefinition,
} from '@axiomify/core';
import {
  parseCookieHeader,
  RequestStateImpl,
  sanitizeRequestId,
} from '@axiomify/core';
import { Readable } from 'stream';
import type {
  HttpRequest as UWSRequest,
  HttpResponse as UWSResponse,
} from 'uWebSockets.js';
import { collectHeaders } from './headers';
import { fastParseQuery } from './query';

let _nativeReqCounter = 0;
const _nativePidHex = process.pid.toString(36);

function nextNativeRequestId(): string {
  return `${_nativePidHex}-${(++_nativeReqCounter).toString(36)}`;
}

// Shared frozen empty params object for parameter-less routes (e.g. GET /ping).
// Replaced with a fresh mutable object on assignment or if params are present.
const EMPTY_QUERY: Record<string, string | string[]> = Object.freeze(
  Object.create(null),
);

export type IpExtractorFn = (
  res: UWSResponse,
  headers?: Record<string, string | string[]>,
) => string;

/**
 * Truly allocation-minimal `AxiomifyRequest` implementation for `@axiomify/native`.
 *
 * Every expensive sub-object (`state` Proxy, `stream` Readable, `headers` map,
 * `ip` string, `query`, `cookies`, `signal` AbortController, `raw` bag) is
 * deferred until actually read. For async handlers or body-carrying requests,
 * `materializeBeforeAsync()` snapshots the stack-allocated `uWS.HttpRequest`
 * headers & IP synchronously before control returns to the uWS event loop so
 * no stale C++ pointer can ever be dereferenced.
 */
export class NativeRequest implements AxiomifyRequest {
  /** Signals `ensureRequestState()` in core not to eagerly trigger `get state()`. */
  public readonly _lazyState = true;
  /** Pre-declared slot for `RequestDispatcher` route tracking (avoids hidden-class transitions). */
  public _matchedRoute?: RouteDefinition = undefined;

  public method: HttpMethod;
  public url: string;
  public path: string;
  public body: unknown;

  private _params: Record<string, string> | null;
  private _ip: string | null;
  private _headers: Record<string, string | string[]> | null;
  private _queryStr: string | null;
  private _parsedQuery?: Record<string, string | string[]>;
  private _cookies?: Record<string, string>;
  private _id?: string;
  private _state?: RequestState;
  private _stream?: Readable;
  private _rawObj?: { req: UWSRequest | null; res: UWSResponse | null };
  private _controller?: AbortController;
  private _aborted = false;

  // Ephemeral uWS handles for lazy extraction during synchronous execution.
  // `_uwsReq` is ALWAYS cleared to `null` before the sync uWS callback returns.
  private _uwsReq: UWSRequest | null;
  private _uwsRes: UWSResponse | null;
  private _ipExtractor: IpExtractorFn | null;

  // Lazy raw body backing store for non-multipart POST requests if a handler
  // happens to read `req.stream`.
  private _rawBodyBuf?: Buffer;
  private _rawBodyStr?: string;

  constructor(
    method: HttpMethod,
    url: string,
    ip: string | null,
    headers: Record<string, string | string[]> | null,
    queryStr: string | null,
    body: unknown,
    params?: Record<string, string> | null,
    uwsReq: UWSRequest | null = null,
    uwsRes: UWSResponse | null = null,
    ipExtractor: IpExtractorFn | null = null,
  ) {
    this.method = method;
    this.url = url;
    this.path = url;
    this._ip = ip;
    this._headers = headers;
    this._queryStr = queryStr;
    this.body = body;
    this._params = params ?? null;
    this._uwsReq = uwsReq;
    this._uwsRes = uwsRes;
    this._ipExtractor = ipExtractor;
  }

  get params(): Record<string, string> {
    if (this._params === null) {
      this._params = Object.create(null);
    }
    return this._params!;
  }

  set params(val: Record<string, string>) {
    this._params = val;
  }

  /** Fast check used by `@axiomify/security` to skip empty params sanitization without allocating. */
  public hasParams(): boolean {
    if (this._params === null) return false;
    for (const _ in this._params) return true;
    return false;
  }

  /** Fast O(1) check used by `RequestDispatcher` without constructing an AbortController. */
  public isAborted(): boolean {
    return (
      this._aborted ||
      (this._controller !== undefined && this._controller.signal.aborted)
    );
  }

  /** Fast check used by `@axiomify/security` to skip empty query parsing. */
  public hasQuery(): boolean {
    if (this._parsedQuery !== undefined) {
      for (const _ in this._parsedQuery) return true;
      return false;
    }
    if (this._queryStr === null) {
      this._queryStr =
        this._uwsReq !== null ? this._uwsReq.getQuery() || '' : '';
    }
    return this._queryStr.length > 0;
  }

  /**
   * Single-header O(1) lookup via uWS C++ `getHeader()` when the full header
   * map has not yet been materialized. Only used where single-value semantics
   * are safe (e.g. `X-Request-Id`).
   */
  public getHeaderFast(lowerName: string): string | string[] | undefined {
    if (this._headers !== null) {
      return this._headers[lowerName];
    }
    if (this._uwsReq !== null) {
      const val = this._uwsReq.getHeader(lowerName);
      return val === '' ? undefined : val;
    }
    return undefined;
  }

  /**
   * Snapshots headers (and IP if needed) synchronously before a request
   * suspends asynchronously, then clears the stack-allocated `_uwsReq` handle
   * so it can never be touched after uWS's callback returns.
   */
  public materializeBeforeAsync(responseEnded = false): void {
    if (this._queryStr === null) {
      this._queryStr =
        this._uwsReq !== null ? this._uwsReq.getQuery() || '' : '';
    }
    let headers = this._headers;
    if (headers === null) {
      headers =
        this._uwsReq !== null
          ? collectHeaders(this._uwsReq)
          : (Object.create(null) as Record<string, string | string[]>);
      this._headers = headers;
    }
    if (
      !responseEnded &&
      this._ip === null &&
      this._uwsRes !== null &&
      this._ipExtractor !== null
    ) {
      this._ip = this._ipExtractor(this._uwsRes, headers);
    }
    this._uwsReq = null;
    if (responseEnded) {
      this._uwsRes = null;
      this._ipExtractor = null;
    }
  }

  /**
   * Releases ephemeral uWS handles after a synchronous request finishes.
   * Prevents accidental post-response FFI reads on completed sockets.
   */
  public detachSyncHandles(): void {
    this._uwsReq = null;
    this._uwsRes = null;
    this._ipExtractor = null;
  }

  /** Attaches raw body backing for lazy `req.stream` construction without eager Readable allocation. */
  public _setRawBodyBacking(buf?: Buffer, str?: string): void {
    this._rawBodyBuf = buf;
    this._rawBodyStr = str;
  }

  get headers(): Record<string, string | string[]> {
    let headers = this._headers;
    if (headers === null) {
      headers =
        this._uwsReq !== null
          ? collectHeaders(this._uwsReq)
          : (Object.create(null) as Record<string, string | string[]>);
      this._headers = headers;
    }
    return headers;
  }

  get ip(): string {
    if (this._ip === null) {
      if (
        this._uwsRes !== null &&
        this._ipExtractor !== null &&
        !this._aborted
      ) {
        this._ip = this._ipExtractor(this._uwsRes, this._headers ?? undefined);
      } else {
        this._ip = '';
      }
    }
    return this._ip;
  }

  get state(): RequestState {
    if (this._state === undefined) {
      this._state = new RequestStateImpl();
    }
    return this._state;
  }

  set state(val: RequestState) {
    this._state = val;
  }

  get raw(): { req: UWSRequest | null; res: UWSResponse | null } {
    if (this._rawObj === undefined) {
      this._rawObj = { req: this._uwsReq, res: this._uwsRes };
    }
    return this._rawObj;
  }

  get stream(): Readable {
    if (this._stream === undefined) {
      if (this._rawBodyBuf !== undefined) {
        this._stream =
          this._rawBodyBuf.byteLength > 0
            ? Readable.from([this._rawBodyBuf])
            : Readable.from([]);
      } else if (this._rawBodyStr !== undefined) {
        this._stream =
          this._rawBodyStr.length > 0
            ? Readable.from([Buffer.from(this._rawBodyStr, 'utf8')])
            : Readable.from([]);
      } else {
        const s = new Readable({ read() {} });
        s.push(null);
        this._stream = s;
      }
    }
    return this._stream;
  }

  set stream(val: Readable) {
    this._stream = val;
  }

  get id(): string {
    if (!this._id) {
      this._id = sanitizeRequestId(
        this.getHeaderFast('x-request-id'),
        nextNativeRequestId,
      );
    }
    return this._id;
  }

  /** Lazy query parsing. Multi-value keys preserved as `string[]`. */
  get query(): Record<string, string | string[]> {
    let parsed = this._parsedQuery;
    if (!parsed) {
      if (this._queryStr === null) {
        this._queryStr =
          this._uwsReq !== null ? this._uwsReq.getQuery() || '' : '';
      }
      parsed = this._queryStr
        ? fastParseQuery(this._queryStr)
        : (Object.create(null) as Record<string, string | string[]>);
      this._parsedQuery = parsed;
    }
    return parsed;
  }

  set query(val: Record<string, string | string[]>) {
    this._parsedQuery = val;
  }

  /** Lazy cookie parsing — the Cookie header is only parsed on first read. */
  get cookies(): Record<string, string> {
    if (!this._cookies) {
      const raw = this.getHeaderFast('cookie');
      this._cookies = parseCookieHeader(
        Array.isArray(raw) ? raw[0] : (raw ?? ''),
      );
    }
    return this._cookies;
  }

  /**
   * Lazy AbortSignal — AbortController is never created for requests that
   * don't need cancellation support, saving ~1µs per request.
   */
  get signal(): AbortSignal {
    if (!this._controller) {
      this._controller = new AbortController();
      if (this._aborted)
        this._controller.abort(new Error('Client aborted request'));
    }
    return this._controller.signal;
  }

  /** Called by the adapter when uWS fires the onAborted event. */
  onAbort(): void {
    this._aborted = true;
    this._controller?.abort(new Error('Client aborted request'));
  }
}

void EMPTY_QUERY;
