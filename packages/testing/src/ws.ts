import type {
  Axiomify,
  RequestState,
  SerializerInput,
  WsClient,
  WsRouteDefinition,
} from '@axiomify/core';
import { makeSerialize } from '@axiomify/core';
import type { QueryValue } from './client';
import { TestRequest } from './request';
import { TestResponse } from './response';

const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_VALUE_PATTERN = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

export interface WsConnectOptions {
  /** Additional query parameters merged with any query string in `url`. */
  query?: Record<string, QueryValue | QueryValue[]>;
  /** Upgrade request headers (lowercased automatically). */
  headers?: Record<string, string | string[]>;
  /** Cookies serialized into the upgrade `Cookie` header. */
  cookies?: Record<string, string>;
  /** Source IP seen via `req.ip`. Defaults to `127.0.0.1`. */
  ip?: string;
  /** Entries pre-populated into `req.state` before upgrade hooks run. */
  state?: Record<string, unknown>;
}

export interface PublishedWsMessage {
  topic: string;
  message: string | Buffer | unknown;
  isBinary?: boolean;
}

/**
 * Match a WebSocket route path supporting static segments, `:param` segments,
 * and a terminal `*` wildcard. Populates `params` on match.
 */
function matchWsRoute(
  routes: readonly WsRouteDefinition<any, any>[],
  reqPath: string,
): {
  route: WsRouteDefinition<any, any>;
  params: Record<string, string>;
} | null {
  const reqSegs = reqPath.split('/').filter(Boolean);

  for (const route of routes) {
    if (route.path === reqPath) {
      return { route, params: Object.create(null) };
    }
    const routeSegs = route.path.split('/').filter(Boolean);
    const params: Record<string, string> = Object.create(null);
    let matched = true;

    for (let i = 0; i < routeSegs.length; i++) {
      const seg = routeSegs[i];
      if (seg === '*') {
        params['*'] = reqSegs.slice(i).join('/');
        return { route, params };
      }
      if (i >= reqSegs.length) {
        matched = false;
        break;
      }
      if (seg.startsWith(':')) {
        params[seg.slice(1)] = decodeURIComponent(reqSegs[i]);
      } else if (seg !== reqSegs[i]) {
        matched = false;
        break;
      }
    }

    if (matched && routeSegs.length === reqSegs.length) {
      return { route, params };
    }
  }

  return null;
}

/**
 * In-memory WebSocket connection handle returned by `client.ws(url, options)`.
 * Runs upgrade hooks (`onRequest`, `onPreHandler`, route `plugins`), validates
 * incoming messages through `app.validator` when `schema.message` is declared,
 * and captures all outbound `send()` / `publish()` calls with zero sockets.
 */
export class TestWsConnection {
  public readonly upgraded: boolean;
  public readonly upgradeStatusCode: number;
  public readonly upgradeResponse: TestResponse | null;
  public readonly state: RequestState;
  public readonly sentMessages: Array<string | Buffer | unknown> = [];
  public readonly publishedMessages: PublishedWsMessage[] = [];
  public readonly subscriptions = new Set<string>();

  private _closed = false;
  private _closeCode?: number;
  private _closeReason?: string;
  private _readCursor = 0;
  private _messageWaiters: Array<(msg: unknown) => void> = [];

  private readonly _app: Axiomify;
  private readonly _route: WsRouteDefinition<any, any> | null;
  private readonly _wsClient: WsClient<RequestState> | null;

  constructor(params: {
    app: Axiomify;
    route: WsRouteDefinition<any, any> | null;
    state: RequestState;
    upgraded: boolean;
    upgradeStatusCode: number;
    upgradeResponse: TestResponse | null;
  }) {
    this._app = params.app;
    this._route = params.route;
    this.state = params.state;
    this.upgraded = params.upgraded;
    this.upgradeStatusCode = params.upgradeStatusCode;
    this.upgradeResponse = params.upgradeResponse;
    this._closed = !params.upgraded;

    if (params.upgraded && params.route) {
      const self = this;
      this._wsClient = {
        state: params.state,
        send(message: string | Buffer | object, _isBinary?: boolean) {
          if (self._closed) return;
          self._enqueueSent(message);
        },
        close() {
          self.close(1000, '');
        },
        subscribe(topic: string) {
          self.subscriptions.add(topic);
        },
        unsubscribe(topic: string) {
          self.subscriptions.delete(topic);
        },
        publish(
          topic: string,
          message: string | Buffer | object,
          isBinary?: boolean,
        ) {
          if (self._closed) return;
          self.publishedMessages.push({ topic, message, isBinary });
        },
      };
    } else {
      this._wsClient = null;
    }
  }

  /** @internal */
  public _triggerOpen(req: TestRequest): void {
    if (this.upgraded && this._route?.open && this._wsClient) {
      this._route.open(this._wsClient, req);
    }
  }

  private _enqueueSent(message: string | Buffer | unknown): void {
    this.sentMessages.push(message);
    if (
      this._messageWaiters.length > 0 &&
      this._readCursor < this.sentMessages.length
    ) {
      const waiter = this._messageWaiters.shift()!;
      const next = this.sentMessages[this._readCursor++];
      waiter(next);
    }
  }

  public get closed(): boolean {
    return this._closed;
  }

  public get closeCode(): number | undefined {
    return this._closeCode;
  }

  public get closeReason(): string | undefined {
    return this._closeReason;
  }

  /**
   * Simulate the client sending a WebSocket message to the server.
   * Mirrors `NativeAdapter` semantics:
   * - Binary `Buffer` payloads bypass JSON parsing & schema validation when `isBinary: true`.
   * - When `route.schema.message` is defined, parses JSON (if string/Buffer)
   *   and validates through `app.validator`, emitting `{ error: 'Invalid message', ... }`
   *   back to the client on failure instead of invoking `route.message`.
   */
  public async send(
    payload: string | Buffer | object,
    options?: { isBinary?: boolean },
  ): Promise<void> {
    if (!this.upgraded || this._closed || !this._route || !this._wsClient) {
      throw new Error(
        '[@axiomify/testing] Cannot send() on a closed or non-upgraded WebSocket connection.',
      );
    }
    if (!this._route.message) return;

    const isBinary = options?.isBinary === true;
    if (isBinary) {
      const buf = Buffer.isBuffer(payload)
        ? Buffer.from(payload)
        : Buffer.from(
            typeof payload === 'string' ? payload : JSON.stringify(payload),
            'utf8',
          );
      await this._route.message(this._wsClient, buf);
      return;
    }

    const rawBuffer = Buffer.isBuffer(payload)
      ? Buffer.from(payload)
      : Buffer.from(
          typeof payload === 'string' ? payload : JSON.stringify(payload),
          'utf8',
        );

    let parsedData: unknown = rawBuffer;

    if (this._route.schema?.message) {
      const asStr = rawBuffer.toString('utf8');
      try {
        parsedData = JSON.parse(asStr);
      } catch (err: unknown) {
        const isProduction = process.env.NODE_ENV === 'production';
        this._wsClient.send(
          isProduction
            ? { error: 'Invalid message' }
            : {
                error: 'Invalid message',
                details: { body: { _root: (err as Error).message } },
              },
        );
        return;
      }

      const routeId = `WS:${this._route.path}:message`;
      const validationReq = { body: parsedData } as any;
      try {
        this._app.validator.execute(routeId, validationReq);
        parsedData = validationReq.body;
      } catch (err: unknown) {
        const isProduction = process.env.NODE_ENV === 'production';
        const details = (err as { errors?: unknown }).errors;
        this._wsClient.send(
          isProduction
            ? { error: 'Invalid message' }
            : { error: 'Invalid message', details },
        );
        return;
      }
    }

    await this._route.message(this._wsClient, parsedData);
  }

  /**
   * Returns the next unread message emitted by `client.send(...)`, waiting up
   * to `timeoutMs` (default 2000ms) if none has arrived yet.
   */
  public nextMessage<T = unknown>(timeoutMs = 2000): Promise<T> {
    if (this._readCursor < this.sentMessages.length) {
      return Promise.resolve(this.sentMessages[this._readCursor++] as T);
    }
    return new Promise<T>((resolve, reject) => {
      const onMessage = (msg: unknown) => {
        clearTimeout(timer);
        resolve(msg as T);
      };
      const timer = setTimeout(() => {
        const idx = this._messageWaiters.indexOf(onMessage);
        if (idx !== -1) this._messageWaiters.splice(idx, 1);
        reject(
          new Error(
            `[@axiomify/testing] nextMessage() timed out after ${timeoutMs}ms waiting for a WebSocket message.`,
          ),
        );
      }, timeoutMs);
      this._messageWaiters.push(onMessage);
    });
  }

  /** Close the WebSocket connection and invoke `route.close()`. */
  public close(code = 1000, reason = ''): void {
    if (this._closed) return;
    this._closed = true;
    this._closeCode = code;
    this._closeReason = reason;
    if (this._route?.close && this._wsClient) {
      this._route.close(this._wsClient, code, reason);
    }
  }
}

export async function connectTestWs(
  app: Axiomify,
  urlInput: string,
  options: WsConnectOptions,
  defaults: { ip?: string; state?: Record<string, unknown> },
): Promise<TestWsConnection> {
  const qIdx = urlInput.indexOf('?');
  const reqPath = qIdx === -1 ? urlInput : urlInput.slice(0, qIdx);
  const search = new URLSearchParams(
    qIdx === -1 ? '' : urlInput.slice(qIdx + 1),
  );
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (Array.isArray(value)) {
        for (const v of value) search.append(key, String(v));
      } else {
        search.append(key, String(value));
      }
    }
  }
  const queryString = search.toString();
  const url = queryString ? `${reqPath}?${queryString}` : reqPath;

  const headers: Record<string, string | string[]> = {
    upgrade: 'websocket',
    connection: 'Upgrade',
  };
  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      headers[key.toLowerCase()] = value;
    }
  }
  if (options.cookies) {
    const pairs: string[] = [];
    for (const [name, value] of Object.entries(options.cookies)) {
      if (!COOKIE_NAME_PATTERN.test(name)) {
        throw new Error(
          `[@axiomify/testing] Invalid cookie name "${name}". Cookie names must be RFC 6265 tokens.`,
        );
      }
      const encoded = COOKIE_VALUE_PATTERN.test(value)
        ? value
        : encodeURIComponent(value);
      pairs.push(`${name}=${encoded}`);
    }
    if (pairs.length > 0) {
      const existing = headers['cookie'];
      const prefix = Array.isArray(existing) ? existing.join('; ') : existing;
      headers['cookie'] = prefix
        ? `${prefix}; ${pairs.join('; ')}`
        : pairs.join('; ');
    }
  }

  const req = new TestRequest({
    method: 'GET',
    url,
    path: reqPath,
    queryString,
    headers,
    body: undefined,
    rawBody: Buffer.alloc(0),
    ip: options.ip ?? defaults.ip ?? '127.0.0.1',
    state: { ...defaults.state, ...options.state },
  });

  const serialize = makeSerialize(app.serializer) as (
    input: SerializerInput,
  ) => unknown;
  const res = new TestResponse('GET', serialize, req);

  const matched = matchWsRoute(app.registeredWsRoutes, reqPath);
  if (!matched) {
    res.status(404).send(null, 'WebSocket route not found');
    return new TestWsConnection({
      app,
      route: null,
      state: req.state,
      upgraded: false,
      upgradeStatusCode: 404,
      upgradeResponse: res,
    });
  }

  Object.assign(req.params, matched.params);

  // Run upgrade pipeline: onRequest -> onPreHandler -> route.plugins
  const onReqRet = app.hooks.run('onRequest', req, res);
  if (onReqRet) await onReqRet;
  if (res.headersSent) {
    return new TestWsConnection({
      app,
      route: matched.route,
      state: req.state,
      upgraded: false,
      upgradeStatusCode: res.statusCode,
      upgradeResponse: res,
    });
  }

  const onPreRet = app.hooks.run('onPreHandler', req, res, {
    route: matched.route as any,
    params: req.params,
  });
  if (onPreRet) await onPreRet;
  if (res.headersSent) {
    return new TestWsConnection({
      app,
      route: matched.route,
      state: req.state,
      upgraded: false,
      upgradeStatusCode: res.statusCode,
      upgradeResponse: res,
    });
  }

  if (matched.route.plugins && matched.route.plugins.length > 0) {
    for (const plugin of matched.route.plugins) {
      await plugin(req, res);
      if (res.headersSent) {
        return new TestWsConnection({
          app,
          route: matched.route,
          state: req.state,
          upgraded: false,
          upgradeStatusCode: res.statusCode,
          upgradeResponse: res,
        });
      }
    }
  }

  const conn = new TestWsConnection({
    app,
    route: matched.route,
    state: req.state,
    upgraded: true,
    upgradeStatusCode: 101,
    upgradeResponse: null,
  });
  conn._triggerOpen(req);
  return conn;
}
