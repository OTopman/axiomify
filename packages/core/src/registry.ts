import { compiledStates } from './compiled';
import { AxiomifyError } from './errors';
import { defaultLogger, type AxiomifyLogger } from './internal';
import type { HookManager } from './lifecycle';
import { Router } from './router';

import type {
  AxiomifyRequest,
  AxiomifyResponse,
  RouteDefinition,
  RouteSchema,
  WsRouteDefinition,
} from './types';
import { ValidationCompiler, ValidationError } from './validation';

interface RegistryOptions {
  timeout: number;
  telemetry?: {
    startSpan: (
      name: string,
      attributes: Record<string, string>,
    ) => { end(): void };
  };
  logger?: AxiomifyLogger;
  strictSchema?: boolean;
  routeConflict?: 'throw' | 'warn';
}

function createTimeoutError(): Error & { statusCode: number } {
  return Object.assign(new Error('Request timed out'), { statusCode: 408 });
}

export class RouteRegistry {
  public readonly router: Router;
  public readonly validator: ValidationCompiler;
  private readonly routes: RouteDefinition[] = [];
  private readonly wsRoutes: WsRouteDefinition<any, any>[] = [];
  private _schemaLessRoutes: string[] = [];
  private _warningScheduled = false;

  constructor(
    private readonly hooks: HookManager,
    private readonly options: RegistryOptions,
  ) {
    this.validator = new ValidationCompiler(options.logger ?? defaultLogger);
    this.router = new Router({ routeConflict: options.routeConflict });
  }

  private _scheduleWarning() {
    if (this._warningScheduled) return;
    this._warningScheduled = true;
    process.nextTick(() => {
      if (this._schemaLessRoutes.length > 0) {
        console.warn(
          `[Axiomify] Warning: The following routes are schema-less: ${this._schemaLessRoutes.join(', ')}`,
        );
        this._schemaLessRoutes = [];
      }
      this._warningScheduled = false;
    });
  }

  public get registeredRoutes(): readonly RouteDefinition[] {
    return this.routes;
  }

  public get registeredWsRoutes(): readonly WsRouteDefinition<any, any>[] {
    return this.wsRoutes;
  }

  public register<S extends RouteSchema>(definition: RouteDefinition<S>): void {
    const hasSchema = !!definition.schema;
    const hasIgnore = definition.handler
      .toString()
      .includes('@axiomify-ignore-schema');
    if (!hasSchema && !hasIgnore) {
      if (this.options.strictSchema) {
        throw new AxiomifyError(
          `AxiomifyError: Route "${definition.method} ${definition.path}" has a typed handler but no schema defined. Enable a schema or set strictSchema: false to suppress.`,
        );
      } else {
        this._schemaLessRoutes.push(`${definition.method} ${definition.path}`);
        this._scheduleWarning();
      }
    }

    const routeId = `${definition.method}:${definition.path}`;
    if (definition.schema) this.validator.compile(routeId, definition.schema);

    const pipeline: Array<
      (req: AxiomifyRequest, res: AxiomifyResponse) => Promise<void> | void
    > = [];

    // onPreHandler hooks are NOT baked into the per-route pipeline.
    // The dispatcher runs them directly before entering the pipeline so that:
    //   (a) we pay zero cost when no onPreHandler hooks are registered, and
    //   (b) hooks added after route registration still execute — the dispatcher
    //       reads the live hooks list at dispatch time, not at compile time.

    if (definition.plugins) pipeline.push(...definition.plugins);
    if (definition.schema) {
      const validateFn = this.validator.getRequestValidator(routeId);
      if (validateFn) {
        const onErrorHooks = this.hooks.hooks.onError;
        pipeline.push((req, res) => {
          const failure = validateFn(req);
          if (!failure) return;
          if (onErrorHooks.length === 0) {
            res
              .status(failure.statusCode)
              .send(failure.errors, failure.message);
            return;
          }
          throw new ValidationError(
            'Request validation failed',
            failure.errors,
          );
        });
      }
    }

    const effectiveTimeout = definition.timeout ?? this.options.timeout;
    const hasTelemetry = !!this.options.telemetry;

    if (effectiveTimeout > 0 || hasTelemetry) {
      // Full path: supports timeout and/or tracing.
      const telemetry = this.options.telemetry;
      pipeline.push(async (req, res) => {
        let span: { end(): void } | undefined;
        if (telemetry) {
          span = telemetry.startSpan('http.request', {
            method: req.method,
            path: definition.path,
          });
        }
        try {
          if (effectiveTimeout > 0) {
            const timeoutError = createTimeoutError();
            let timer: NodeJS.Timeout | undefined;
            const timedOut = new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(timeoutError), effectiveTimeout);
            });
            try {
              await Promise.race([
                definition.handler(req as never, res),
                timedOut,
              ]);
            } finally {
              clearTimeout(timer);
            }
          } else {
            await definition.handler(req as never, res);
          }
        } finally {
          span?.end();
        }
      });
    } else {
      // Fast path: no timeout, no telemetry — call handler directly.
      const handler = definition.handler;
      pipeline.push((req, res) => handler(req as never, res));
    }

    // Store compiled state in a WeakMap — never mutate the caller's object.
    compiledStates.set(definition as RouteDefinition, {
      pipeline,
      hasResponseSchema: !!definition.schema?.response,
      routeId,
    });

    this.router.register(definition as RouteDefinition);
    this.routes.push(definition as RouteDefinition);
  }

  public registerWs<S extends RouteSchema, M = any>(
    definition: WsRouteDefinition<S, M>,
  ): void {
    const routeId = `WS:${definition.path}`;
    if (definition.schema?.message) {
      // The ValidationCompiler is a request-shape validator (body / query /
      // params / response). WS messages don't fit that shape directly, so
      // we project the message schema into the `body` slot and reuse the
      // same compiled-AJV pipeline. The shape below is a valid RouteSchema
      // structurally — explicit object construction (not a spread + cast)
      // so TypeScript can verify it without a cast escape hatch.
      const messageSchema: RouteSchema = {
        body: definition.schema.message,
        query: definition.schema.query,
        params: definition.schema.params,
        response: definition.schema.response,
        files: definition.schema.files,
      };
      this.validator.compile(routeId + ':message', messageSchema);
    }
    this.wsRoutes.push(definition);
  }
}
