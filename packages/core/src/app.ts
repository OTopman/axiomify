import type { CompiledState } from './compiled';
import { getMatchedRouteForRequest, RequestDispatcher } from './dispatcher';
import { AxiomifyError } from './errors';
import {
  ADAPTER_LOCK_TOKEN,
  AdapterCapability,
  AxiomifyLogger,
  defaultLogger,
} from './internal';
import { HookHandlerMap, HookManager } from './lifecycle';
import { sanitizeRequestId } from './net';
import { RouteRegistry } from './registry';
import { makeSerialize } from './serialize';
import { RequestStateImpl } from './state';
import { setupTelemetry } from './telemetry';
import type {
  AppConfigurator,
  AppContext,
  AppModule,
  AppServices,
  AxiomifyOptions,
  AxiomifyRequest,
  AxiomifyResponse,
  EncapsulatedPlugin,
  HookType,
  RegisterPluginOptions,
  RouteDefinition,
  RouteGroup,
  RouteGroupOptions,
  RouteMiddleware,
  RouteSchema,
  ScopedAxiomify,
  SerializerFn,
  SerializerInput,
  WsRouteDefinition,
} from './types';
import { vaultScope } from './vault-proxy-shim';

export type {
  AppConfigurator,
  AppContext,
  AppModule,
  EncapsulatedPlugin,
  RegisterPluginOptions,
  ScopedAxiomify,
};

function joinRoutePath(prefix: string, path: string): string {
  return (prefix + path).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
}

function mergePlugins(
  inherited: RouteMiddleware[] | undefined,
  local: RouteMiddleware[] | undefined,
): RouteMiddleware[] | undefined {
  if (!inherited?.length) return local;
  if (!local?.length) return [...inherited];
  return [...inherited, ...local];
}

/**
 * Compile a group prefix into a request-path matcher for prefix-scoped hooks.
 * `:param` segments match any single path segment; a terminal `*` matches the
 * rest of the path. `/api/v1` matches `/api/v1` and `/api/v1/...` but NOT
 * `/api/v10`.
 */
function buildPrefixMatcher(prefix: string): RegExp {
  if (prefix === '/' || prefix === '') return /^\//;
  const segments = prefix.split('/');
  const pattern = segments
    .map((segment, index) => {
      if (segment === '') return '';
      if (segment === '*') {
        // Only a terminal wildcard should use a catch-all; intermediate wildcards
        // match a single non-slash segment to avoid super-linear .*.* backtracking.
        return index === segments.length - 1 ? '.*' : '[^/]+';
      }
      if (segment.startsWith(':')) return '[^/]+';
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${pattern}(?:/|$)`);
}

// True per-process state for enableRequestId(). Module-level so that two
// Axiomify instances in the same process share one monotonic sequence
// (avoids collisions across instances) and so that per-instance closure
// allocation overhead disappears.
const _REQUEST_ID_PID = process.pid.toString(36);
let _REQUEST_ID_COUNTER = 0;

function nextProcessRequestId(): string {
  return `${_REQUEST_ID_PID}-${(++_REQUEST_ID_COUNTER).toString(36)}`;
}

/**
 * Adapters and in-memory tools occasionally construct request objects rather
 * than receiving one from the native adapter. Keep those legacy request
 * shapes compatible with the public RequestState contract before hooks or
 * route handlers can access them.
 */
function ensureRequestState(req: AxiomifyRequest): void {
  // Fast-path for adapters (e.g. NativeRequest) whose `state` getter lazily
  // allocates a RequestStateImpl on first read — avoids eagerly constructing
  // a Map + Proxy on every request that never touches `req.state`.
  if ((req as unknown as { _lazyState?: boolean })._lazyState === true) {
    return;
  }
  const existing = req.state as any;
  if (
    existing &&
    typeof existing.get === 'function' &&
    typeof existing.set === 'function'
  ) {
    return;
  }

  const state = new RequestStateImpl();
  if (existing && typeof existing === 'object') {
    for (const [key, value] of Object.entries(existing)) {
      state.set(key, value);
    }
  }
  (req as any).state = state;
}

export class Axiomify {
  public readonly hooks: HookManager;
  private readonly registry: RouteRegistry;
  private readonly dispatcher: RequestDispatcher;
  private readonly _timeout: number;
  private readonly _telemetry?: AxiomifyOptions['telemetry'];
  private readonly _logger: AxiomifyLogger;
  private readonly _services = new Map<string | symbol, unknown>();
  private readonly _modules = new Set<string>();
  private _routesLocked = false;
  private _routesLockedReason?: string;
  private _bootstrapped = false;
  private readonly _allowForceProvide: boolean;
  public readonly routeConflict: 'throw' | 'warn';
  public readonly strictSchema: boolean;
  private _serializer: SerializerFn = ({
    data,
    message,
    statusCode,
    isError,
  }: SerializerInput) => ({
    status: isError || (statusCode && statusCode >= 400) ? 'failed' : 'success',
    message:
      message ||
      (isError || (statusCode && statusCode >= 400)
        ? 'Error'
        : 'Operation successful'),
    data,
  });

  public get registeredRoutes(): readonly RouteDefinition[] {
    return this.registry.registeredRoutes;
  }

  public get registeredWsRoutes(): readonly WsRouteDefinition<any, any>[] {
    return this.registry.registeredWsRoutes;
  }

  public get router() {
    return this.registry.router;
  }

  public get validator() {
    return this.registry.validator;
  }

  public get timeout(): number {
    return this._timeout;
  }

  /** Read-only access to the configured logger. */
  public get logger(): AxiomifyLogger {
    return this._logger;
  }

  /**
   * Default response serializer. Replace via {@link setSerializer}.
   * Read-only — direct assignment from outside the class would bypass
   * arity normalization; use the setter.
   */
  public get serializer(): SerializerFn {
    return this._serializer;
  }

  /**
   * Resolve a registered service from the dependency injection container.
   * Enforces type safety when token exists in AppServices.
   */
  public resolve<K extends keyof AppServices>(token: K): AppServices[K];
  public resolve<T = unknown>(token: string | symbol): T;
  public resolve(token: string | symbol): unknown {
    const svc = this._services.get(token);
    if (svc === undefined) {
      throw new Error(
        `[Axiomify] DI Error: Cannot resolve unregistered service "${String(
          token,
        )}".`,
      );
    }
    return svc;
  }

  constructor(options: AxiomifyOptions = {}) {
    this._timeout = options.timeout ?? 0;
    this._telemetry = options.telemetry;
    this._logger = options.logger ?? defaultLogger;
    this.routeConflict = options.routeConflict ?? 'throw';
    this.strictSchema = options.strictSchema ?? false;
    this._allowForceProvide = options.allowForceProvide ?? false;
    this.hooks = new HookManager(this._logger);
    this.registry = new RouteRegistry(this.hooks, {
      timeout: this._timeout,
      telemetry: this._telemetry,
      logger: this._logger,
      strictSchema: this.strictSchema,
      routeConflict: this.routeConflict,
    });
    this.dispatcher = new RequestDispatcher(
      this.registry.router,
      this.hooks,
      this.registry.validator,
    );
    // No default hooks registered here.
    // The X-Request-Id hook previously baked in here was registering
    // a closure on every request for every app — including apps that never
    // needed request tracing. It is now opt-in via app.enableRequestId().
  }

  /**
   * Opts in to automatic X-Request-Id header injection.
   *
   * Uses a per-process counter (much faster than crypto.randomUUID) and
   * respects upstream `x-request-id` headers when present.
   *
   * Previously this was baked unconditionally into the Axiomify constructor,
   * meaning every application paid the cost regardless of need. It is now
   * explicitly opt-in.
   *
   * The counter is module-level (truly per-process) so that two Axiomify
   * instances in the same process do not produce colliding IDs.
   *
   * @example
   * const app = new Axiomify();
   * app.enableRequestId();
   */
  public enableRequestId(): this {
    this.addHook('onRequest', (req, res) => {
      const fastGet = (
        req as unknown as {
          getHeaderFast?: (name: string) => string | string[] | undefined;
        }
      ).getHeaderFast;
      const rawId =
        typeof fastGet === 'function'
          ? fastGet.call(req, 'x-request-id')
          : req.headers?.['x-request-id'];
      const id = sanitizeRequestId(rawId, nextProcessRequestId);
      const fastSet = (
        res as unknown as {
          _setTrustedHeader?: (
            lowerKey: string,
            key: string,
            val: string,
          ) => void;
        }
      )._setTrustedHeader;
      if (typeof fastSet === 'function') {
        fastSet.call(res, 'x-request-id', 'X-Request-Id', id);
      } else {
        res.header('X-Request-Id', id);
      }
    });
    return this;
  }

  /**
   * Enables native OpenTelemetry tracing, metrics, and logs collection.
   *
   * Automatically exports telemetry to Axiomify Studio if detected in the
   * environment, otherwise configures standard global trace and metrics
   * providers.
   *
   * @example
   * const app = new Axiomify();
   * app.enableTracing();
   */
  public enableTracing(): this {
    setupTelemetry(this);
    return this;
  }

  /**
   * Register a plugin (configurator function or module) with the application.
   *
   * Accepted forms:
   *   - AppConfigurator: (app, context) => void — preferred
   *   - AppModule: named object with register() + optional dependencies[]
   */
  public use(configurator: AppConfigurator | AppModule | AppModule[]): this {
    const context: AppContext = {
      provide: (token: any, value: any) => {
        if (this._bootstrapped) {
          throw new AxiomifyError(
            'AxiomifyError: DI container is sealed. Services cannot be registered after bootstrap.',
          );
        }
        if (this._services.has(token)) {
          throw new AxiomifyError(
            `AxiomifyError: Service token "${String(token)}" is already registered. Use a unique token.`,
          );
        }
        this._services.set(token, value);
      },
      resolve: (token: any) => {
        const svc = this._services.get(token);
        if (svc === undefined) {
          throw new Error(
            `[Axiomify] DI Error: Cannot resolve unregistered service "${String(
              token,
            )}".`,
          );
        }
        return svc;
      },
      vault: {
        scope<T>(moduleName: string, fn: () => T): T {
          return vaultScope(moduleName, fn);
        },
      },
    };

    if (typeof configurator === 'function') {
      // AppConfigurator is the only accepted function shape. 1-arg
      // configurators that ignore `context` still work fine — JS silently
      // drops the extra positional. The legacy `AppPlugin` type alias
      // (1-arg signature) was removed from the prestige API in 5.0.0; the
      // runtime accepts both arities identically.
      configurator(this, context);
      return this;
    }

    const roots = Array.isArray(configurator) ? configurator : [configurator];
    if (!Array.isArray(configurator) && this._modules.has(configurator.name)) {
      return this;
    }

    // Topological resolution: collect modules and verify dependency edges
    // with DFS 3-color cycle detection before executing register().
    const ordered = this._resolveModuleDeps(roots);
    for (const mod of ordered) {
      if (this._modules.has(mod.name)) continue;

      const moduleContext: AppContext = {
        provide: context.provide,
        resolve: context.resolve,
        vault: {
          scope<T>(moduleName: string, fn: () => T): T {
            return vaultScope(moduleName, fn);
          },
        },
      };

      // Run the module registration inside the vault ALS context so that
      // any process.env access during register() is attributed to this module.
      vaultScope(mod.name, () => mod.register(this, moduleContext));
      this._modules.add(mod.name);
    }
    return this;
  }

  /**
   * Register a plugin inside a scoped child container (encapsulated by default).
   *
   * - **DI isolation:** When `encapsulate` is `true` (default), `context.provide()`
   *   registers services visible only to this plugin and its nested children, while
   *   `context.resolve()` / `scope.resolve()` walks up the parent chain. Set
   *   `encapsulate: false` to export services and hooks to the parent scope.
   * - **Hook isolation:** Hooks (`onRequest`, `onPreHandler`, `onPostHandler`,
   *   `onError`, `onClose`) registered on an encapsulated scope fire ONLY for
   *   routes belonging to that scope (and its descendants) — never leaking to
   *   root or sibling scopes.
   * - **Zero hot-path overhead when unused:** Apps that don't call `register()`
   *   pay zero runtime cost.
   */
  public register(
    plugin: EncapsulatedPlugin,
    options: RegisterPluginOptions = {},
  ): this {
    this._createRegisteredScope(
      plugin,
      options,
      '',
      [this._services],
      [],
      [],
      false,
    );
    return this;
  }

  private _createRegisteredScope(
    plugin: EncapsulatedPlugin,
    options: RegisterPluginOptions,
    parentPrefix: string,
    parentServiceChain: Map<string | symbol, unknown>[],
    ancestorMembers: WeakSet<object>[],
    inheritedPlugins: RouteMiddleware[],
    parentEncapsulated: boolean,
  ): void {
    const encapsulate = options.encapsulate !== false;
    const rawPrefix = options.prefix ?? '';
    const effectivePrefix = rawPrefix
      ? joinRoutePath(parentPrefix || '/', rawPrefix)
      : parentPrefix;
    const hasExplicitPrefix = effectivePrefix !== '' && effectivePrefix !== '/';

    // Scoped DI container: isolated Map when encapsulated, shared parent Map otherwise.
    const ownServices = encapsulate
      ? new Map<string | symbol, unknown>()
      : parentServiceChain[0];
    const serviceChain = encapsulate
      ? [ownServices, ...parentServiceChain]
      : parentServiceChain;

    // Route membership tracking for exact hook isolation.
    const members = encapsulate
      ? new WeakSet<object>()
      : (ancestorMembers[ancestorMembers.length - 1] ?? null);
    const allScopes = encapsulate
      ? [...ancestorMembers, members!]
      : [...ancestorMembers];
    const isEffectivelyEncapsulated = encapsulate || parentEncapsulated;

    let prefixMatcher: RegExp | null = null;

    const resolveFromChain = (token: string | symbol): unknown => {
      for (let i = 0; i < serviceChain.length; i++) {
        const svc = serviceChain[i].get(token);
        if (svc !== undefined) return svc;
      }
      throw new Error(
        `[Axiomify] DI Error: Cannot resolve unregistered service "${String(
          token,
        )}".`,
      );
    };

    const provideInScope = (token: string | symbol, value: unknown): void => {
      if (this._bootstrapped) {
        throw new AxiomifyError(
          'AxiomifyError: DI container is sealed. Services cannot be registered after bootstrap.',
        );
      }
      if (ownServices.has(token)) {
        throw new AxiomifyError(
          `AxiomifyError: Service token "${String(token)}" is already registered. Use a unique token.`,
        );
      }
      ownServices.set(token, value);
    };

    const scopeContext: AppContext = {
      provide: provideInScope as AppContext['provide'],
      resolve: resolveFromChain as AppContext['resolve'],
      vault: {
        scope<T>(moduleName: string, fn: () => T): T {
          return vaultScope(moduleName, fn);
        },
      },
    };

    const scopedProxy: ScopedAxiomify = {
      logger: this._logger,
      resolve: resolveFromChain as ScopedAxiomify['resolve'],
      route: <S extends RouteSchema>(def: RouteDefinition<S>) => {
        const finalDef = {
          ...def,
          path: effectivePrefix
            ? joinRoutePath(effectivePrefix, def.path)
            : def.path,
          plugins: mergePlugins(inheritedPlugins, def.plugins),
        };
        for (const scope of allScopes) scope.add(finalDef);
        this.route(finalDef);
        return scopedProxy;
      },
      ws: <S extends RouteSchema, M = any>(def: WsRouteDefinition<S, M>) => {
        const finalDef = {
          ...def,
          path: effectivePrefix
            ? joinRoutePath(effectivePrefix, def.path)
            : def.path,
          plugins: mergePlugins(inheritedPlugins, def.plugins),
        };
        for (const scope of allScopes) scope.add(finalDef);
        this.ws<S, M>(finalDef);
        return scopedProxy;
      },
      group: ((subPrefix, subOptionsOrCallback, subMaybeCallback) => {
        const subOptions =
          typeof subOptionsOrCallback === 'function'
            ? {}
            : subOptionsOrCallback;
        const subCallback =
          typeof subOptionsOrCallback === 'function'
            ? subOptionsOrCallback
            : subMaybeCallback;
        if (!subCallback)
          throw new Error('A route group callback is required.');
        this._createGroup(
          effectivePrefix
            ? joinRoutePath(effectivePrefix, subPrefix)
            : subPrefix,
          { plugins: mergePlugins(inheritedPlugins, subOptions.plugins) },
          subCallback,
          allScopes,
        );
        return scopedProxy;
      }) as ScopedAxiomify['group'],
      addHook: <T extends HookType>(
        type: T,
        handler: HookHandlerMap[T],
      ): ScopedAxiomify => {
        if (!isEffectivelyEncapsulated || !members) {
          this.hooks.add(type, handler);
          return scopedProxy;
        }

        const scopeSet = members;

        if (type === 'onPreHandler' || type === 'onPostHandler') {
          const scoped = (
            req: AxiomifyRequest,
            res: AxiomifyResponse,
            match: { route: RouteDefinition; params: Record<string, string> },
          ) => {
            if (!scopeSet.has(match.route)) return;
            return (
              handler as HookHandlerMap['onPreHandler' | 'onPostHandler']
            )(req, res, match);
          };
          this.hooks.add(type, scoped as HookHandlerMap[T]);
        } else if (type === 'onRequest') {
          if (hasExplicitPrefix) {
            prefixMatcher ??= buildPrefixMatcher(effectivePrefix);
            const matcher = prefixMatcher;
            const scoped = (req: AxiomifyRequest, res: AxiomifyResponse) => {
              if (!matcher.test(req.path)) return;
              return (handler as HookHandlerMap['onRequest'])(req, res);
            };
            this.hooks.add('onRequest', scoped);
          } else {
            // Prefix-less encapsulated onRequest: bind strictly to matched
            // routes in this scope so root and sibling routes are never touched.
            const scoped = (
              req: AxiomifyRequest,
              res: AxiomifyResponse,
              match: { route: RouteDefinition; params: Record<string, string> },
            ) => {
              if (!scopeSet.has(match.route)) return;
              return (handler as HookHandlerMap['onRequest'])(req, res);
            };
            this.hooks.add('onPreHandler', scoped);
          }
        } else if (type === 'onError') {
          if (hasExplicitPrefix) {
            prefixMatcher ??= buildPrefixMatcher(effectivePrefix);
          }
          const matcher = prefixMatcher;
          const scoped = (
            err: unknown,
            req: AxiomifyRequest,
            res: AxiomifyResponse,
          ) => {
            const matched = getMatchedRouteForRequest(req);
            if (matched) {
              if (!scopeSet.has(matched)) return;
            } else if (!matcher || !matcher.test(req.path)) {
              return;
            }
            return (handler as HookHandlerMap['onError'])(err, req, res);
          };
          this.hooks.add('onError', scoped);
        } else {
          // onClose
          if (hasExplicitPrefix) {
            prefixMatcher ??= buildPrefixMatcher(effectivePrefix);
          }
          const matcher = prefixMatcher;
          const scoped = (req: AxiomifyRequest, res: AxiomifyResponse) => {
            const matched = getMatchedRouteForRequest(req);
            if (matched) {
              if (!scopeSet.has(matched)) return;
            } else if (!matcher || !matcher.test(req.path)) {
              return;
            }
            return (handler as HookHandlerMap['onClose'])(req, res);
          };
          this.hooks.add('onClose', scoped);
        }
        return scopedProxy;
      },
      register: (childPlugin, childOptions = {}) => {
        this._createRegisteredScope(
          childPlugin,
          childOptions,
          effectivePrefix,
          serviceChain,
          allScopes,
          inheritedPlugins,
          isEffectivelyEncapsulated,
        );
        return scopedProxy;
      },
      use: (configurator) => {
        if (typeof configurator === 'function') {
          configurator(scopedProxy as unknown as Axiomify, scopeContext);
          return scopedProxy;
        }
        const roots = Array.isArray(configurator)
          ? configurator
          : [configurator];
        const ordered = this._resolveModuleDeps(roots);
        for (const mod of ordered) {
          if (this._modules.has(mod.name)) continue;
          vaultScope(mod.name, () =>
            mod.register(scopedProxy as unknown as Axiomify, scopeContext),
          );
          this._modules.add(mod.name);
        }
        return scopedProxy;
      },
    };

    plugin(scopedProxy, scopeContext);
  }

  /**
   * Produces a topologically-ordered list of AppModule instances using DFS
   * 3-color cycle detection (0 = unvisited, 1 = visiting, 2 = visited),
   * respecting all transitive dependency edges.
   */
  private _resolveModuleDeps(roots: AppModule | AppModule[]): AppModule[] {
    const rootList = Array.isArray(roots) ? roots : [roots];
    const byName = new Map<string, AppModule>();
    for (const r of rootList) {
      if (!byName.has(r.name)) {
        byName.set(r.name, r);
      }
    }

    // Validate all declared dependencies exist either in the current batch
    // or in previously registered modules.
    for (const mod of byName.values()) {
      for (const dep of mod.dependencies ?? []) {
        if (byName.has(dep) || this._modules.has(dep)) continue;
        throw new Error(
          `[Axiomify] Module "${mod.name}" declares dependency "${dep}", ` +
            `but no module with that name has been passed to app.use(). ` +
            `Pass the "${dep}" module to app.use() before or alongside "${mod.name}".`,
        );
      }
    }

    const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited
    const stack: string[] = [];
    const ordered: AppModule[] = [];

    const visit = (name: string): void => {
      const current = state.get(name) ?? 0;
      if (current === 2) return;
      if (current === 1) {
        const cycleStart = stack.indexOf(name);
        const cyclePath = [...stack.slice(cycleStart), name];
        throw new Error(
          `[Axiomify] Circular dependency detected among modules: [${cyclePath.join(' -> ')}]. ` +
            `Break the cycle by extracting shared logic into a dependency-free module.`,
        );
      }

      const mod = byName.get(name);
      if (!mod) return; // already registered in prior app.use()

      state.set(name, 1);
      stack.push(name);
      for (const dep of mod.dependencies ?? []) {
        if (byName.has(dep)) {
          visit(dep);
        }
      }
      stack.pop();
      state.set(name, 2);
      ordered.push(mod);
    };

    for (const name of byName.keys()) {
      visit(name);
    }

    return ordered;
  }

  public addHook<T extends HookType>(
    type: T,
    handler: HookHandlerMap[T],
  ): this {
    this.hooks.add(type, handler);
    return this;
  }

  public route<S extends RouteSchema>(definition: RouteDefinition<S>): this {
    if (this._routesLocked) {
      const reason = this._routesLockedReason
        ? ` (${this._routesLockedReason})`
        : '';
      throw new Error(
        `Cannot register route ${definition.method} ${definition.path} after adapter binding${reason}. ` +
          'Register all routes before creating an adapter.',
      );
    }
    this.registry.register(definition);
    return this;
  }

  public ws<S extends RouteSchema, M = any>(
    definition: WsRouteDefinition<S, M>,
  ): this {
    if (this._routesLocked) {
      throw new Error(
        `[Axiomify] Cannot register WS route "${definition.path}" after the server has started. ` +
          (this._routesLockedReason ?? 'The routes array is locked.'),
      );
    }
    this.registry.registerWs(definition);
    return this;
  }

  /**
   * Test-only override to register or replace a DI service after bootstrap.
   *
   * Fails closed once the container is bootstrapped in non-test environments
   * unless `allowForceProvide: true` was explicitly configured on the app.
   */
  public forceProvide(token: any, value: any): void {
    const isTestEnv =
      process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined;
    if (this._bootstrapped && !this._allowForceProvide && !isTestEnv) {
      throw new AxiomifyError(
        'AxiomifyError: forceProvide() is disabled after bootstrap in non-test environments unless { allowForceProvide: true } is configured.',
      );
    }
    this._services.set(token, value);
  }

  private _sealVault(): void {
    const vault = this._services.get('vault');
    if (vault && typeof (vault as any).seal === 'function') {
      (vault as any).seal();
    }
  }

  public listen(...args: any[]): this {
    this._sealVault();
    this._bootstrapped = true;
    return this;
  }

  public build(): this {
    this._sealVault();
    this._bootstrapped = true;
    return this;
  }

  public lockRoutes(token: AdapterCapability, reason?: string): this {
    // Object-identity check — unforgeable and bundle-safe.
    // The previous implementation used Symbol.for() + stack-trace inspection,
    // which was bypassable (symbol string forgery) and broke after bundling
    // (frame paths vanish in single-file bundles). An object reference check
    // is neither bypassable nor bundle-sensitive.
    if (token !== ADAPTER_LOCK_TOKEN) {
      throw new Error(
        '[Axiomify] lockRoutes() requires the ADAPTER_LOCK_TOKEN imported from @axiomify/core. ' +
          'This API is reserved for adapter packages.',
      );
    }
    if (this._routesLocked) {
      throw new Error(
        `[Axiomify] lockRoutes() has already been called. ` +
          `Routes are locked${this._routesLockedReason ? ` by ${this._routesLockedReason}` : ''}.`,
      );
    }
    this._routesLocked = true;
    this._routesLockedReason = reason;
    this._sealVault();
    this._bootstrapped = true;
    return this;
  }

  public setSerializer(fn: SerializerFn): this {
    // Serializer cannot be changed after an adapter has bound — adapters
    // pre-build error-payload caches (404/413/500) from the current serializer
    // at construction time. Allowing a swap after that produces inconsistent
    // response envelopes between cached fallbacks and live responses.
    if (this._routesLocked) {
      const reason = this._routesLockedReason
        ? ` (${this._routesLockedReason})`
        : '';
      throw new Error(
        `[Axiomify] Cannot replace serializer after adapter binding${reason}. ` +
          'Call setSerializer() before constructing the adapter — error payload ' +
          'caches are sealed at that point.',
      );
    }
    // Normalize to the single-argument form once, so every subsequent call
    // to this.serializer goes through a direct (input) => fn(input) path
    // with no runtime arity check. makeSerialize is shared with adapters.
    this._serializer = makeSerialize(fn) as SerializerFn;
    return this;
  }

  public group(prefix: string, callback: (group: RouteGroup) => void): this;
  public group(
    prefix: string,
    options: RouteGroupOptions,
    callback: (group: RouteGroup) => void,
  ): this;
  public group(
    prefix: string,
    optionsOrCallback: RouteGroupOptions | ((group: RouteGroup) => void),
    maybeCallback?: (group: RouteGroup) => void,
  ): this {
    const options =
      typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
    const callback =
      typeof optionsOrCallback === 'function'
        ? optionsOrCallback
        : maybeCallback;

    if (!callback) throw new Error('A route group callback is required.');

    this._createGroup(prefix, options, callback, []);
    return this;
  }

  /**
   * Group construction with encapsulation support.
   *
   * `ancestorMembers` threads every enclosing group's route-membership set
   * down to nested groups, so HTTP and WebSocket routes registered three
   * levels deep are members of all three scopes.
   */
  private _createGroup(
    prefix: string,
    options: RouteGroupOptions,
    callback: (group: RouteGroup) => void,
    ancestorMembers: WeakSet<object>[],
  ): void {
    // This list is intentionally local to the group closure. `group.use()`
    // can extend it for routes registered later in the scope without changing
    // a parent's middleware or leaking into sibling groups.
    let scopedPlugins = [...(options.plugins ?? [])];
    // Routes registered through THIS group (and its children). WeakSet is
    // safe here because the registry holds strong references to every
    // registered definition for the app's lifetime.
    const members = new WeakSet<object>();
    const allScopes = [...ancestorMembers, members];
    // Lazily compiled — most groups never register prefix-scoped hooks.
    let matcher: RegExp | null = null;

    const groupProxy: RouteGroup = {
      use: (plugin: RouteMiddleware): RouteGroup => {
        scopedPlugins = [...scopedPlugins, plugin];
        return groupProxy;
      },
      route: <S extends RouteSchema>(def: RouteDefinition<S>) => {
        const finalDef = {
          ...def,
          path: joinRoutePath(prefix, def.path),
          plugins: mergePlugins(scopedPlugins, def.plugins),
        };
        // Register membership BEFORE this.route(): the registry stores the
        // exact object, and dispatch compares by identity.
        for (const scope of allScopes) scope.add(finalDef);
        this.route(finalDef);
        return groupProxy;
      },
      ws: <S extends RouteSchema, M = any>(def: WsRouteDefinition<S, M>) => {
        const finalDef = {
          ...def,
          path: joinRoutePath(prefix, def.path),
          plugins: mergePlugins(scopedPlugins, def.plugins),
        };
        for (const scope of allScopes) scope.add(finalDef);
        this.ws<S, M>(finalDef);
        return groupProxy;
      },
      group: ((subPrefix, subOptionsOrCallback, subMaybeCallback) => {
        const subOptions =
          typeof subOptionsOrCallback === 'function'
            ? {}
            : subOptionsOrCallback;
        const subCallback =
          typeof subOptionsOrCallback === 'function'
            ? subOptionsOrCallback
            : subMaybeCallback;
        if (!subCallback)
          throw new Error('A route group callback is required.');

        this._createGroup(
          joinRoutePath(prefix, subPrefix),
          { plugins: mergePlugins(scopedPlugins, subOptions.plugins) },
          subCallback,
          allScopes,
        );
        return groupProxy;
      }) as RouteGroup['group'],
      addHook: <T extends HookType>(
        type: T,
        handler: HookHandlerMap[T],
      ): RouteGroup => {
        if (type === 'onPreHandler' || type === 'onPostHandler') {
          // Exact scoping: these hooks receive the matched route, and the
          // dispatcher passes the identical definition object the group
          // registered — a WeakSet lookup decides membership in O(1).
          const scoped = (
            req: AxiomifyRequest,
            res: AxiomifyResponse,
            match: { route: RouteDefinition; params: Record<string, string> },
          ) => {
            if (!members.has(match.route)) return;
            return (
              handler as HookHandlerMap['onPreHandler' | 'onPostHandler']
            )(req, res, match);
          };
          this.hooks.add(type, scoped as HookHandlerMap[T]);
        } else if (type === 'onError') {
          matcher ??= buildPrefixMatcher(prefix);
          const prefixMatcher = matcher;
          const scoped = (
            err: unknown,
            req: AxiomifyRequest,
            res: AxiomifyResponse,
          ) => {
            if (!prefixMatcher.test(req.path)) return;
            return (handler as HookHandlerMap['onError'])(err, req, res);
          };
          this.hooks.add(type, scoped as HookHandlerMap[T]);
        } else {
          matcher ??= buildPrefixMatcher(prefix);
          const prefixMatcher = matcher;
          const scoped = (req: AxiomifyRequest, res: AxiomifyResponse) => {
            if (!prefixMatcher.test(req.path)) return;
            return (handler as HookHandlerMap['onRequest' | 'onClose'])(
              req,
              res,
            );
          };
          this.hooks.add(type, scoped as HookHandlerMap[T]);
        }
        return groupProxy;
      },
    };
    callback(groupProxy);
  }

  public healthCheck(
    path = '/health',
    checks?: Record<string, () => Promise<boolean>>,
  ): this {
    this.route({
      method: 'GET',
      path,
      handler: async (_req, res) => {
        if (!checks) {
          return res
            .status(200)
            .send({ status: 'ok', uptime: process.uptime() });
        }
        const results: Record<string, boolean> = {};
        let passed = true;
        await Promise.all(
          Object.entries(checks).map(async ([name, fn]) => {
            let timer: NodeJS.Timeout | undefined;
            try {
              const result = await Promise.race([
                fn(),
                new Promise<boolean>((_, reject) => {
                  timer = setTimeout(() => reject(new Error('timeout')), 5000);
                }),
              ]);
              results[name] = result;
              if (!result) passed = false;
            } catch {
              results[name] = false;
              passed = false;
            } finally {
              if (timer !== undefined) clearTimeout(timer);
            }
          }),
        );
        return res
          .status(passed ? 200 : 503)
          .send({ status: passed ? 'ok' : 'degraded', checks: results });
      },
    });
    return this;
  }

  public async handle(
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ): Promise<void> {
    ensureRequestState(req);
    return this.dispatcher.handle(req, res);
  }

  public setNotFoundHandler(
    handler: (
      req: AxiomifyRequest,
      res: AxiomifyResponse,
    ) => void | Promise<void>,
  ): this {
    this.dispatcher.setNotFoundHandler(handler);
    return this;
  }

  public setMethodNotAllowedHandler(
    handler: (
      req: AxiomifyRequest,
      res: AxiomifyResponse,
    ) => void | Promise<void>,
  ): this {
    this.dispatcher.setMethodNotAllowedHandler(handler);
    return this;
  }

  /**
   * Adapter entry point for pre-routed requests.
   *
   * Authenticated by `ADAPTER_LOCK_TOKEN` from `@axiomify/core/internal`.
   *
   * @internal Adapter-only API.
   */
  public async handleMatchedRoute(
    token: AdapterCapability,
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string>,
  ): Promise<void> {
    // Object-identity check — bundle-safe, unforgeable. See lockRoutes() for rationale.
    if (token !== ADAPTER_LOCK_TOKEN) {
      throw new Error(
        '[Axiomify] handleMatchedRoute() requires the ADAPTER_LOCK_TOKEN from @axiomify/core. ' +
          'This API is reserved for adapter packages.',
      );
    }
    ensureRequestState(req);
    return this.dispatcher.handleMatchedRoute(req, res, route, params);
  }

  /**
   * Synchronous-first variant of {@link handleMatchedRoute} for pre-routed
   * adapters. Returns `undefined` synchronously when all hooks and handlers
   * complete synchronously, avoiding Promise/microtask allocations on hot
   * paths.
   *
   * @internal Adapter-only API.
   */
  public handleMatchedRouteSync(
    token: AdapterCapability,
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    route: RouteDefinition,
    params: Record<string, string> | undefined,
    compiledState?: CompiledState,
  ): void | Promise<void> {
    if (token !== ADAPTER_LOCK_TOKEN) {
      throw new Error(
        '[Axiomify] handleMatchedRouteSync() requires the ADAPTER_LOCK_TOKEN from @axiomify/core. ' +
          'This API is reserved for adapter packages.',
      );
    }
    ensureRequestState(req);
    return this.dispatcher.handleMatchedRouteFast(
      req,
      res,
      route,
      params,
      compiledState,
    );
  }
}
