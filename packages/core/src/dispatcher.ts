import { getCompiledState, type CompiledState } from './compiled';
import type { HookManager } from './lifecycle';
import type { Router } from './router';
import type {
  AxiomifyRequest,
  AxiomifyResponse,
  RouteDefinition,
} from './types';
import type { ValidationCompiler } from './validation';
import { ValidationError } from './validation';

const MATCHED_ROUTE_SYMBOL = Symbol.for('axiomify.matchedRoute');

function isThenable(value: unknown): value is Promise<void> {
  return (
    value !== undefined &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Checks request abort state WITHOUT eagerly triggering `NativeRequest`'s
 * lazy `signal` getter (which allocates an `AbortController`). Falls back to
 * `req.signal?.aborted` for plain/custom request objects.
 */
function isRequestAborted(req: AxiomifyRequest): boolean {
  const fast = (req as unknown as { isAborted?: () => boolean }).isAborted;
  if (typeof fast === 'function') return fast.call(req);
  return req.signal?.aborted === true;
}

function recordMatchedRoute(
  req: AxiomifyRequest,
  route: RouteDefinition,
): void {
  if ('_matchedRoute' in req) {
    (req as unknown as { _matchedRoute?: RouteDefinition })._matchedRoute =
      route;
  } else {
    (req as unknown as Record<symbol, RouteDefinition>)[MATCHED_ROUTE_SYMBOL] =
      route;
  }
}

/** @internal Retrieves the matched route definition recorded on a request. */
export function getMatchedRouteForRequest(
  req: AxiomifyRequest,
): RouteDefinition | undefined {
  return (
    (req as unknown as { _matchedRoute?: RouteDefinition })._matchedRoute ??
    (req as unknown as Record<symbol, RouteDefinition | undefined>)[
      MATCHED_ROUTE_SYMBOL
    ]
  );
}

export class RequestDispatcher {
  private _notFoundHandler: (
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ) => void | Promise<void> = (req, res) => {
    res.status(404).send(null, 'Route not found');
  };

  private _methodNotAllowedHandler: (
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ) => void | Promise<void> = (req, res) => {
    res.status(405).send(null, 'Method Not Allowed');
  };

  public setNotFoundHandler(
    handler: (
      req: AxiomifyRequest,
      res: AxiomifyResponse,
    ) => void | Promise<void>,
  ): void {
    this._notFoundHandler = handler;
  }

  public setMethodNotAllowedHandler(
    handler: (
      req: AxiomifyRequest,
      res: AxiomifyResponse,
    ) => void | Promise<void>,
  ): void {
    this._methodNotAllowedHandler = handler;
  }

  constructor(
    private readonly router: Router,
    private readonly hooks: HookManager,
    private readonly validator: ValidationCompiler,
  ) {}

  public async handle(
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ): Promise<void> {
    try {
      const onRequestRet = this.hooks.run('onRequest', req, res);
      if (onRequestRet) await onRequestRet;
      if (res.headersSent) return;

      const reqParams = req.params as Record<string, string>;
      const match = this.router.lookup(req.method, req.path, reqParams);
      if (!match) {
        await this._notFoundHandler(req, res);
        return;
      }
      if ('error' in match) {
        const allowed = [...match.allowed];
        if (!allowed.includes('OPTIONS')) {
          allowed.push('OPTIONS');
        }
        res.header('Allow', allowed.join(', '));
        await this._methodNotAllowedHandler(req, res);
        return;
      }

      const execRet = this._executeMatchedRouteSync(
        req,
        res,
        match.route,
        reqParams,
      );
      if (execRet) await execRet;
    } catch (err) {
      await this.handleError(err, req, res);
    } finally {
      const closeRet = this._finalizeClose(req, res);
      if (closeRet) await closeRet;
    }
  }

  /**
   * Async entry point for adapters that perform their own routing (uWS)
   * and hand off a pre-resolved route + params to the dispatcher.
   *
   * @internal — adapter use only. Not part of the public Axiomify API.
   */
  public async handleMatchedRoute(
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string>,
  ): Promise<void> {
    const ret = this.handleMatchedRouteFast(req, res, route, params);
    if (ret) await ret;
  }

  /**
   * Zero-Promise synchronous-first entry point for pre-routed adapters.
   * Returns `undefined` synchronously when hooks and route handler complete
   * synchronously; transitions seamlessly to a Promise only if any step
   * yields a thenable or throws asynchronously.
   *
   * @internal — adapter use only.
   */
  public handleMatchedRouteFast(
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string> | undefined,
    compiledState?: CompiledState,
  ): void | Promise<void> {
    try {
      const hooks = this.hooks.hooks;

      // Ultra-fast straight-line path when no lifecycle hooks, no response
      // schema, non-HEAD, and single-step pipeline (e.g. GET /ping, params,
      // GET /protected). Zero intermediate frames, zero lazy params allocation.
      if (
        compiledState !== undefined &&
        !compiledState.hasResponseSchema &&
        req.method !== 'HEAD' &&
        hooks.onRequest.length === 0 &&
        hooks.onPreHandler.length === 0 &&
        hooks.onPostHandler.length === 0 &&
        hooks.onClose.length === 0 &&
        hooks.onError.length === 0 &&
        compiledState.pipeline.length === 1
      ) {
        if (params !== undefined && req.params !== params) {
          Object.assign(req.params as Record<string, string>, params);
        }
        const ret = compiledState.pipeline[0](req, res);
        if (isThenable(ret)) {
          return this._wrapAsyncCompletion(ret, req, res);
        }
        return;
      }

      if (hooks.onRequest.length > 0) {
        const onRequestRet = this.hooks.run('onRequest', req, res);
        if (isThenable(onRequestRet)) {
          return this._resumeAfterOnRequest(
            onRequestRet,
            req,
            res,
            route,
            params,
            compiledState,
          );
        }
        if (res.headersSent) {
          return this._finalizeClose(req, res);
        }
      }

      const execRet = this._executeMatchedRouteSync(
        req,
        res,
        route,
        params,
        compiledState,
      );
      if (isThenable(execRet)) {
        return this._wrapAsyncCompletion(execRet, req, res);
      }

      return this._finalizeClose(req, res);
    } catch (err) {
      return this._handleErrorAndClose(err, req, res);
    }
  }

  private async _resumeAfterOnRequest(
    pending: Promise<void>,
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string> | undefined,
    compiledState?: CompiledState,
  ): Promise<void> {
    try {
      await pending;
      if (!res.headersSent) {
        const execRet = this._executeMatchedRouteSync(
          req,
          res,
          route,
          params,
          compiledState,
        );
        if (execRet) await execRet;
      }
    } catch (err) {
      await this.handleError(err, req, res);
    } finally {
      const closeRet = this._finalizeClose(req, res);
      if (closeRet) await closeRet;
    }
  }

  private async _wrapAsyncCompletion(
    pending: Promise<void>,
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ): Promise<void> {
    try {
      await pending;
    } catch (err) {
      await this.handleError(err, req, res);
    } finally {
      const closeRet = this._finalizeClose(req, res);
      if (closeRet) await closeRet;
    }
  }

  private async _handleErrorAndClose(
    err: unknown,
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ): Promise<void> {
    try {
      await this.handleError(err, req, res);
    } finally {
      const closeRet = this._finalizeClose(req, res);
      if (closeRet) await closeRet;
    }
  }

  private _finalizeClose(
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ): void | Promise<void> {
    if (this.hooks.hooks.onClose.length === 0) return;
    if (res.isStreaming) {
      res.onStreamClose = () => {
        const onCloseRet = this.hooks.runSafe('onClose', req, res);
        if (onCloseRet) onCloseRet.catch(() => {});
      };
      return;
    }
    return this.hooks.runSafe('onClose', req, res);
  }

  private _executeMatchedRouteSync(
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string> | undefined,
    compiledState?: CompiledState,
  ): void | Promise<void> {
    recordMatchedRoute(req, route);

    if (params !== undefined && req.params !== params) {
      Object.assign(req.params as Record<string, string>, params);
    }

    const preHandlerList = this.hooks.hooks.onPreHandler;
    if (preHandlerList.length > 0) {
      const preRet = this.hooks.run('onPreHandler', req, res, {
        route,
        params: (params ?? req.params) as Record<string, string>,
      });
      if (isThenable(preRet)) {
        return this._resumeAfterPreHandler(
          preRet,
          req,
          res,
          route,
          params,
          compiledState,
        );
      }
      if (res.headersSent) return;
    }

    return this._runPipelineSync(req, res, route, params, compiledState);
  }

  private async _resumeAfterPreHandler(
    pending: Promise<void>,
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string> | undefined,
    compiledState?: CompiledState,
  ): Promise<void> {
    await pending;
    if (res.headersSent) return;
    const ret = this._runPipelineSync(req, res, route, params, compiledState);
    if (ret) await ret;
  }

  private _runPipelineSync(
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string> | undefined,
    compiledState?: CompiledState,
  ): void | Promise<void> {
    const state = compiledState ?? getCompiledState(route);
    const pipeline = state.pipeline;
    const needsWrapper = state.hasResponseSchema || req.method === 'HEAD';
    const dispatchRes: AxiomifyResponse = needsWrapper
      ? new ValidatingResponse(
          res,
          this.validator,
          req.method,
          state.routeId ?? `${route.method}:${route.path}`,
        )
      : res;

    if (pipeline.length === 1) {
      if (!isRequestAborted(req)) {
        const ret = pipeline[0](req, dispatchRes);
        if (isThenable(ret)) {
          return this.hooks.hooks.onPostHandler.length > 0
            ? this._resumeAfterPipeline(ret, req, dispatchRes, route, params)
            : ret;
        }
      }
    } else {
      for (let i = 0; i < pipeline.length; i++) {
        if (dispatchRes.headersSent || isRequestAborted(req)) break;
        const ret = pipeline[i](req, dispatchRes);
        if (isThenable(ret)) {
          if (
            i + 1 === pipeline.length &&
            this.hooks.hooks.onPostHandler.length === 0
          ) {
            return ret;
          }
          return this._resumePipelineLoop(
            pipeline,
            i + 1,
            ret,
            req,
            dispatchRes,
            route,
            params,
          );
        }
      }
    }

    if (this.hooks.hooks.onPostHandler.length > 0) {
      return this.hooks.run('onPostHandler', req, dispatchRes, {
        route,
        params: (params ?? req.params) as Record<string, string>,
      });
    }
    return;
  }

  private async _resumeAfterPipeline(
    pending: Promise<void>,
    req: AxiomifyRequest,
    dispatchRes: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string> | undefined,
  ): Promise<void> {
    await pending;
    if (this.hooks.hooks.onPostHandler.length > 0) {
      const postRet = this.hooks.run('onPostHandler', req, dispatchRes, {
        route,
        params: (params ?? req.params) as Record<string, string>,
      });
      if (postRet) await postRet;
    }
  }

  private async _resumePipelineLoop(
    pipeline: CompiledState['pipeline'],
    startIdx: number,
    pending: Promise<void>,
    req: AxiomifyRequest,
    dispatchRes: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string> | undefined,
  ): Promise<void> {
    await pending;
    for (let i = startIdx; i < pipeline.length; i++) {
      if (dispatchRes.headersSent || isRequestAborted(req)) break;
      const ret = pipeline[i](req, dispatchRes);
      if (isThenable(ret)) await ret;
    }
    if (this.hooks.hooks.onPostHandler.length > 0) {
      const postRet = this.hooks.run('onPostHandler', req, dispatchRes, {
        route,
        params: (params ?? req.params) as Record<string, string>,
      });
      if (postRet) await postRet;
    }
  }

  private async handleError(
    err: unknown,
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ): Promise<void> {
    const onErrorRet = this.hooks.runSafe('onError', err, req, res);
    if (onErrorRet) await onErrorRet;
    if (res.headersSent) return;

    const anyErr = err as Record<string, unknown>;

    const statusCode =
      typeof anyErr.statusCode === 'number'
        ? anyErr.statusCode
        : typeof anyErr.status === 'number'
          ? anyErr.status
          : 500;

    const message =
      typeof anyErr.message === 'string'
        ? anyErr.message
        : 'Internal Server Error';

    if (err instanceof ValidationError) {
      res
        .status(err.statusCode || 400)
        .send(err.errors || (anyErr as any).issues, err.message);
      return;
    }

    const isProduction = process.env.NODE_ENV === 'production';
    if (isProduction) {
      if (statusCode < 500) {
        res.status(statusCode).send(null, message);
      } else {
        res
          .status(statusCode)
          .send(
            { error: 'Internal Server Error', code: 'INTERNAL_ERROR' },
            'Internal Server Error',
          );
      }
      return;
    }

    if (typeof anyErr.stack === 'string') {
      console.error('[Axiomify] Unhandled error:', anyErr.stack);
    }

    const errorData = anyErr.issues ?? anyErr.errors ?? undefined;
    res.status(statusCode).send(errorData, message);
  }
}

class ValidatingResponse implements AxiomifyResponse {
  private _sent = false;
  constructor(
    private readonly inner: AxiomifyResponse,
    private readonly validator: ValidationCompiler,
    private readonly method: string,
    private readonly routeId: string,
  ) {}

  status(code: number): this {
    this.inner.status(code);
    return this;
  }
  header(key: string, value: string): this {
    this.inner.header(key, value);
    return this;
  }
  getHeader(key: string): string | undefined {
    return this.inner.getHeader(key);
  }
  removeHeader(key: string): this {
    this.inner.removeHeader(key);
    return this;
  }
  setTrailer(name: string, value: string): this {
    if (
      !this.inner.capabilities?.trailers ||
      typeof this.inner.setTrailer !== 'function'
    ) {
      throw new Error(
        '[Axiomify] The active adapter does not support HTTP trailers.',
      );
    }
    this.inner.setTrailer(name, value);
    return this;
  }
  cookie(
    name: string,
    value: string,
    options?: import('./cookies').CookieOptions,
  ): this {
    if (typeof this.inner.cookie !== 'function') {
      throw new Error(
        '[Axiomify] The active adapter does not implement res.cookie().',
      );
    }
    this.inner.cookie(name, value, options);
    return this;
  }
  clearCookie(
    name: string,
    options?: Pick<
      import('./cookies').CookieOptions,
      'domain' | 'path' | 'secure' | 'sameSite'
    >,
  ): this {
    if (typeof this.inner.clearCookie !== 'function') {
      throw new Error(
        '[Axiomify] The active adapter does not implement res.clearCookie().',
      );
    }
    this.inner.clearCookie(name, options);
    return this;
  }

  send<T>(data: T, message?: string): void {
    if (!this._sent) {
      this._sent = true;
      this.validator.validateResponse(
        this.routeId,
        data,
        this.inner.statusCode,
      );
    }
    this.inner.send(data, message);
  }

  sendRaw(payload: any, contentType?: string): void {
    this.inner.sendRaw(payload, contentType);
  }

  stream(readable: import('stream').Readable, contentType?: string): void {
    this.inner.isStreaming = true;
    this.inner.stream(readable, contentType);
  }

  get capabilities() {
    return this.inner.capabilities ?? { sse: false, streaming: false };
  }
  sseInit(ms?: number): void {
    if (
      !this.inner.capabilities?.sse ||
      typeof this.inner.sseInit !== 'function'
    ) {
      throw new Error(
        '[Axiomify] The active adapter does not implement SSE responses.',
      );
    }
    this.inner.sseInit(ms);
  }
  sseSend(
    data: any,
    event?: string,
    meta?: import('./types').SseFrameMeta,
  ): void {
    if (
      !this.inner.capabilities?.sse ||
      typeof this.inner.sseSend !== 'function'
    ) {
      throw new Error(
        '[Axiomify] The active adapter does not implement SSE responses.',
      );
    }
    if (meta !== undefined) {
      this.inner.sseSend(data, event, meta);
    } else {
      this.inner.sseSend(data, event);
    }
  }
  async sse(
    source: AsyncIterable<import('./types').SseEvent>,
    options?: import('./types').SseStreamOptions,
  ): Promise<void> {
    if (!this.inner.capabilities?.sse || typeof this.inner.sse !== 'function') {
      throw new Error(
        '[Axiomify] The active adapter does not implement SSE responses.',
      );
    }
    await this.inner.sse(source, options);
  }
  get statusCode(): number {
    return this.inner.statusCode;
  }
  get raw(): unknown {
    return this.inner.raw;
  }
  get headersSent(): boolean {
    return this.inner.headersSent;
  }
  get isStreaming(): boolean | undefined {
    return this.inner.isStreaming;
  }
  get onStreamClose(): (() => void) | null | undefined {
    return this.inner.onStreamClose;
  }
  set onStreamClose(cb: (() => void) | null | undefined) {
    this.inner.onStreamClose = cb ?? null;
  }
}
