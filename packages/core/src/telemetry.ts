import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { Axiomify } from './app';
import { compiledStates } from './compiled';
import type { RouteDefinition } from './types';

const telemetryRequestStorage = new AsyncLocalStorage<string>();

let cachedRequire: NodeRequire | undefined;
function getRuntimeRequire(): NodeRequire | undefined {
  if (cachedRequire) return cachedRequire;
  if (typeof require === 'function') {
    cachedRequire = require;
    return cachedRequire;
  }
  const candidates = [
    path.join(process.cwd(), 'package.json'),
    ...(process.argv[1] ? [path.resolve(process.argv[1])] : []),
  ];
  for (const base of candidates) {
    try {
      cachedRequire = createRequire(base);
      return cachedRequire;
    } catch {
      // Try next base path
    }
  }
  return undefined;
}

function loadOptionalPackage(pkgName: string): any | undefined {
  const runtimeRequire = getRuntimeRequire();
  if (!runtimeRequire) return undefined;
  try {
    return runtimeRequire(pkgName);
  } catch {
    return undefined;
  }
}

function loadPackage(pkgName: string): any {
  const runtimeRequire = getRuntimeRequire();
  if (!runtimeRequire) {
    throw new Error(
      `[Axiomify Tracing] Module loader is unavailable. Tracing requires Node.js environment.`,
    );
  }
  try {
    return runtimeRequire(pkgName);
  } catch {
    throw new Error(
      `[Axiomify Tracing] Missing package "${pkgName}". Please run:\n` +
        `  npm install @opentelemetry/api @opentelemetry/sdk-trace @opentelemetry/context-async-hooks @opentelemetry/sdk-metrics @opentelemetry/sdk-logs @opentelemetry/exporter-trace-otlp-http @opentelemetry/exporter-metrics-otlp-http @opentelemetry/exporter-logs-otlp-http @opentelemetry/resources @opentelemetry/semantic-conventions`,
    );
  }
}

export function setupTelemetry(app: Axiomify) {
  // Load standard OTel packages dynamically to prevent core package bloat.
  // Supports both OpenTelemetry JS v3 (@opentelemetry/sdk-trace + api.logs)
  // and v2 (@opentelemetry/sdk-trace-node + @opentelemetry/api-logs).
  const api = loadPackage('@opentelemetry/api');
  const logsApi = api.logs ?? loadPackage('@opentelemetry/api-logs').logs;
  const traceSdk =
    loadOptionalPackage('@opentelemetry/sdk-trace') ??
    loadPackage('@opentelemetry/sdk-trace-node');
  const TracerProviderCtor =
    traceSdk.TracerProvider ?? traceSdk.NodeTracerProvider;
  const { SimpleSpanProcessor } = traceSdk;
  const { MeterProvider, PeriodicExportingMetricReader } = loadPackage(
    '@opentelemetry/sdk-metrics',
  );
  const { LoggerProvider, SimpleLogRecordProcessor } = loadPackage(
    '@opentelemetry/sdk-logs',
  );
  const { OTLPTraceExporter } = loadPackage(
    '@opentelemetry/exporter-trace-otlp-http',
  );
  const { OTLPMetricExporter } = loadPackage(
    '@opentelemetry/exporter-metrics-otlp-http',
  );
  const { OTLPLogExporter } = loadPackage(
    '@opentelemetry/exporter-logs-otlp-http',
  );
  const { resourceFromAttributes } = loadPackage('@opentelemetry/resources');
  const { ATTR_SERVICE_NAME } = loadPackage(
    '@opentelemetry/semantic-conventions',
  );

  // Verify if already registered to avoid duplicate setup
  if ((app as any).__otelInitialized) return;
  (app as any).__otelInitialized = true;

  const serviceName = process.env.OTEL_SERVICE_NAME || 'axiomify-app';

  // 1. Build Resource
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: serviceName,
  });

  // Determine export URLs if Studio is active
  const isStudio = process.env.AXIOMIFY_STUDIO === 'true';
  const studioPort = process.env.AXIOMIFY_STUDIO_PORT || '4399';
  const studioToken = process.env.AXIOMIFY_STUDIO_TOKEN || '';

  const traceExporterOptions: any = {};
  const metricExporterOptions: any = {};
  const logExporterOptions: any = {};

  const studioUrl = `http://localhost:${studioPort}/__studio/otlp`;
  const headers = studioToken
    ? { Authorization: `Bearer ${studioToken}` }
    : undefined;

  if (
    isStudio ||
    (!process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT &&
      !process.env.OTEL_EXPORTER_OTLP_ENDPOINT)
  ) {
    traceExporterOptions.url = `${studioUrl}/v1/traces`;
    if (headers) {
      traceExporterOptions.headers = headers;
    }
  }

  if (
    isStudio ||
    (!process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT &&
      !process.env.OTEL_EXPORTER_OTLP_ENDPOINT)
  ) {
    metricExporterOptions.url = `${studioUrl}/v1/metrics`;
    if (headers) {
      metricExporterOptions.headers = headers;
    }
  }

  if (
    isStudio ||
    (!process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT &&
      !process.env.OTEL_EXPORTER_OTLP_ENDPOINT)
  ) {
    logExporterOptions.url = `${studioUrl}/v1/logs`;
    if (headers) {
      logExporterOptions.headers = headers;
    }
  }

  // 2. Setup Tracer
  const traceExporter = new OTLPTraceExporter(traceExporterOptions);
  const tracerProvider = new TracerProviderCtor({
    resource,
    spanProcessors: [new SimpleSpanProcessor(traceExporter)],
  });
  if (typeof tracerProvider.register === 'function') {
    tracerProvider.register();
  } else {
    const asyncHooks = loadOptionalPackage(
      '@opentelemetry/context-async-hooks',
    );
    if (asyncHooks?.AsyncLocalStorageContextManager) {
      const contextManager = new asyncHooks.AsyncLocalStorageContextManager();
      contextManager.enable();
      api.context.setGlobalContextManager(contextManager);
    }
    api.trace.setGlobalTracerProvider(tracerProvider);
  }

  // 3. Setup Metrics
  const metricExporter = new OTLPMetricExporter(metricExporterOptions);
  const meterProvider = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis: 5000,
      }),
    ],
  });
  api.metrics.setGlobalMeterProvider(meterProvider);

  // 4. Setup Logs
  const logExporter = new OTLPLogExporter(logExporterOptions);
  const loggerProvider = new LoggerProvider({
    resource,
    processors: [new SimpleLogRecordProcessor(logExporter)],
  });
  logsApi.setGlobalLoggerProvider(loggerProvider);

  // Hook standard logs, errors, and writes to emit to OpenTelemetry Logs
  if (!(globalThis as any).__axiomifyOtelLogsInstrumented) {
    (globalThis as any).__axiomifyOtelLogsInstrumented = true;
    instrumentOtelLogs(loggerProvider);
  }

  const tracer = api.trace.getTracer('axiomify');
  const meter = api.metrics.getMeter('axiomify');

  // Define metrics
  const requestCounter = meter.createCounter('http_requests_total', {
    description: 'Total number of HTTP requests.',
  });
  const durationHistogram = meter.createHistogram('http_request_duration_ms', {
    description: 'Duration of HTTP requests in ms.',
  });

  // Helper to wrap route pipeline steps
  function wrapRoutePipeline(route: RouteDefinition) {
    const state = compiledStates.get(route);
    if (!state || (state as any).__otelWrapped) return;

    const wrappedPipeline = state.pipeline.map((fn, index) => {
      const stepName = fn.name || `step-${index}`;
      const isHandler = index === state.pipeline.length - 1;
      const typeStr = isHandler ? 'handler' : 'middleware';
      const label = isHandler
        ? `Handler: ${stepName}`
        : `Middleware: ${stepName}`;

      return async function otelWrappedStep(req: any, res: any) {
        const activeSpan = api.trace.getActiveSpan();
        if (!activeSpan) {
          return fn(req, res);
        }

        const span = tracer.startSpan(label, {
          attributes: {
            'axiomify.type': typeStr,
          },
        });

        const reqSpan = req.state?.get('_otelSpan');
        const activeParent = reqSpan
          ? api.trace.setSpan(api.context.active(), reqSpan)
          : api.context.active();

        return api.context.with(
          api.trace.setSpan(activeParent, span),
          async () => {
            try {
              const ret = fn(req, res);
              if (ret instanceof Promise) await ret;
            } catch (err: any) {
              span.recordException(err);
              span.setStatus({
                code: api.SpanStatusCode.ERROR,
                message: err.message,
              });
              throw err;
            } finally {
              span.end();
            }
          },
        );
      };
    });

    state.pipeline = wrappedPipeline;
    (state as any).__otelWrapped = true;
  }

  // Helper to wrap DI service methods
  function wrapServiceMethods(appInstance: any) {
    const services = appInstance._services;
    if (!(services instanceof Map)) return;

    for (const [token, service] of services.entries()) {
      if (!service || typeof service !== 'object') continue;
      const tokenStr = String(token).toLowerCase();

      const isNamedService =
        tokenStr.length > 2 &&
        ![
          'config',
          'options',
          'env',
          'logger',
          'tokenstore',
          'limiter',
          'metrics',
        ].some((w) => tokenStr.includes(w));
      if (!isNamedService) continue;

      const proto = Object.getPrototypeOf(service);
      const methods =
        proto && proto !== Object.prototype
          ? Object.getOwnPropertyNames(proto).filter(
              (k) => k !== 'constructor' && typeof service[k] === 'function',
            )
          : Object.keys(service).filter(
              (k) => typeof service[k] === 'function',
            );

      for (const method of methods) {
        const original = service[method];
        if (typeof original !== 'function' || (original as any).__otelWrapped)
          continue;

        service[method] = function (...args: any[]) {
          const activeSpan = api.trace.getActiveSpan();
          if (!activeSpan) {
            return original.apply(this, args);
          }

          const label = `Service Call: ${tokenStr}.${method}`;
          const span = tracer.startSpan(label, {
            attributes: {
              // SEC-004: Do NOT serialize method arguments into span attributes.
              // Arguments may contain secrets, PII, or sensitive tokens.
              // Log method name and token only — safe for all observability backends.
              'axiomify.type': 'service',
              'service.method': method,
              'service.token': tokenStr,
            },
          });

          return api.context.with(
            api.trace.setSpan(api.context.active(), span),
            () => {
              try {
                const ret = original.apply(this, args);
                if (ret instanceof Promise) {
                  return ret
                    .then((val) => {
                      span.end();
                      return val;
                    })
                    .catch((err: any) => {
                      span.recordException(err);
                      span.setStatus({
                        code: api.SpanStatusCode.ERROR,
                        message: err.message,
                      });
                      span.end();
                      throw err;
                    });
                }
                span.end();
                return ret;
              } catch (err: any) {
                span.recordException(err);
                span.setStatus({
                  code: api.SpanStatusCode.ERROR,
                  message: err.message,
                });
                span.end();
                throw err;
              }
            },
          );
        };
        (service[method] as any).__otelWrapped = true;
      }
    }
  }

  // 5. Instrument HTTP requests via onRequest hook (public API, no private access).
  //
  // The previous implementation monkey-patched dispatcher.handle and
  // dispatcher.handleMatchedRoute directly — accessing private internals via
  // `(app as any).dispatcher`. This was fragile and broke if dispatcher was
  // refactored. The onRequest/onPostHandler hooks are the correct integration
  // points for cross-cutting concerns like tracing.
  // End spans idempotently across normal completion, errors, 404/405,
  // early hook short-circuits, and aborted sockets so no spans leak.
  const finishRequestSpan = (req: any, status: number, err?: unknown): void => {
    if (!req?.state) return;
    if (req.state.get('_otelSpanEnded')) return;
    const span = req.state.get('_otelSpan');
    if (!span) return;
    req.state.set('_otelSpanEnded', true);

    const startTime = req.state.get('_otelStartTime');
    const duration = startTime != null ? performance.now() - startTime : 0;

    span.setAttribute('http.status_code', status);
    if (err instanceof Error) {
      span.recordException(err);
      span.setStatus({ code: api.SpanStatusCode.ERROR, message: err.message });
    } else if (status >= 500) {
      span.setStatus({ code: api.SpanStatusCode.ERROR });
    }
    span.end();

    const routeLabel =
      req.state.get('metricsRouteLabel') ||
      req.state.get('_otelMatchedRoute') ||
      '__unmatched__';
    const labels = {
      method: req.method,
      route: String(routeLabel),
      status: String(status),
    };
    requestCounter.add(1, labels);
    durationHistogram.record(duration, labels);
  };

  app.addHook('onRequest', (req: any, _res: any) => {
    if (req.path.startsWith('/__studio/')) return;

    const requestId = req.id || '';
    if (req.state) req.state.set('_otelRequestId', requestId);

    const startTime = performance.now();
    const span = tracer.startSpan(`${req.method} ${req.path}`, {
      kind: api.SpanKind.SERVER,
      attributes: {
        'http.method': req.method,
        'http.url': req.url || req.path,
        'http.target': req.path,
        'http.client_ip': req.ip || '',
        'http.user_agent': req.headers['user-agent'] || '',
        'x-request-id': requestId,
      },
    });

    if (req.state) {
      req.state.set('_otelSpan', span);
      req.state.set('_otelStartTime', startTime);
    }
  });

  app.addHook('onPreHandler', (req: any, _res: any, match: any) => {
    if (
      req?.state &&
      match?.route?.path &&
      !req.state.get('_otelMatchedRoute')
    ) {
      req.state.set('_otelMatchedRoute', String(match.route.path));
    }
  });

  app.addHook('onPostHandler', (req: any, res: any, match: any) => {
    if (
      req?.state &&
      match?.route?.path &&
      !req.state.get('_otelMatchedRoute')
    ) {
      req.state.set('_otelMatchedRoute', String(match.route.path));
    }
    finishRequestSpan(req, res?.statusCode || 200);
  });

  app.addHook('onError', (err: any, req: any, res: any) => {
    const status =
      typeof err?.statusCode === 'number'
        ? err.statusCode
        : typeof err?.status === 'number'
          ? err.status
          : res?.statusCode || 500;
    finishRequestSpan(req, status, err);
  });

  app.addHook('onClose', (req: any, res: any) => {
    finishRequestSpan(req, res?.statusCode || 499);
  });

  // Wrap all pipelines currently registered
  for (const route of app.registeredRoutes) {
    wrapRoutePipeline(route);
  }

  // Wrap all services currently registered
  wrapServiceMethods(app);

  // Patch methods to wrap future registrations
  const originalRoute = app.route;
  app.route = function (definition: any) {
    const result = originalRoute.call(this, definition);
    wrapRoutePipeline(definition);
    return result;
  };

  const originalWs = app.ws;
  app.ws = function (definition: any) {
    const result = originalWs.call(this, definition);
    wrapRoutePipeline(definition as any);
    return result;
  };

  const originalUse = app.use;
  app.use = function (configurator: any) {
    const result = originalUse.call(this, configurator);
    wrapServiceMethods(app);
    return result;
  };
}

function redactTelemetryLogText(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '••••••••')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ••••••••')
    .replace(
      /((?:password|secret|token|apiKey|api_key)\s*[:=]\s*["']?)[^\s"',}]+/gi,
      '$1••••••••',
    );
}

function instrumentOtelLogs(loggerProvider: any): void {
  const otelLogger = loggerProvider.getLogger('axiomify');

  const methods: Array<'log' | 'info' | 'warn' | 'error' | 'debug' | 'trace'> =
    ['log', 'info', 'warn', 'error', 'debug', 'trace'];

  let inConsoleCall = false;

  const originalConsole: Record<string, any> = {};
  methods.forEach((method) => {
    originalConsole[method] = (console as any)[method];
    (console as any)[method] = function (...args: any[]) {
      originalConsole[method].apply(console, args);

      if (inConsoleCall) return;
      inConsoleCall = true;

      try {
        let message = '';
        try {
          message = redactTelemetryLogText(
            args
              .map((arg) => {
                if (arg instanceof Error) {
                  return arg.stack || arg.message;
                }
                if (typeof arg === 'object' && arg !== null) {
                  try {
                    return JSON.stringify(arg);
                  } catch {
                    return String(arg);
                  }
                }
                return String(arg);
              })
              .join(' '),
          );
        } catch {
          message = '[Unformattable Log Message]';
        }

        let severityText = 'INFO';
        let severityNumber = 9;
        if (method === 'warn') {
          severityText = 'WARN';
          severityNumber = 13;
        } else if (method === 'error') {
          severityText = 'ERROR';
          severityNumber = 17;
        } else if (method === 'debug') {
          severityText = 'DEBUG';
          severityNumber = 5;
        } else if (method === 'trace') {
          severityText = 'TRACE';
          severityNumber = 1;
        }

        const attributes: Record<string, any> = {};
        const requestId = telemetryRequestStorage.getStore();
        if (requestId) {
          attributes['request_id'] = requestId;
        }

        // Capture source code location
        try {
          const err = new Error();
          const rawStack = err.stack || '';
          const lines = rawStack.split('\n');
          const callerLine = lines.find((line) => {
            return (
              !line.includes('node:internal') &&
              !line.includes('telemetry.js') &&
              !line.includes('telemetry.ts') &&
              !line.includes('console.ts') &&
              !line.includes('Error')
            );
          });
          if (callerLine) {
            const match = /(?:\(|at\s+)([^\s()]+?):(\d+)(?::(\d+))?\)?$/.exec(
              callerLine.trim(),
            );
            if (match) {
              const filePath = match[1];
              const relativePath = path.isAbsolute(filePath)
                ? path.relative(process.cwd(), filePath)
                : filePath;
              attributes['code.filepath'] = relativePath;
              attributes['code.lineno'] = parseInt(match[2], 10);
            }
          }
        } catch {
          // ignore
        }

        otelLogger.emit({
          body: message,
          severityText,
          severityNumber,
          attributes,
        });
      } catch {
        // ignore
      } finally {
        inConsoleCall = false;
      }
    };
  });

  // Intercept process.stdout.write
  const originalStdoutWrite = process.stdout.write;
  process.stdout.write = function (
    chunk: any,
    encoding?: any,
    callback?: any,
  ): boolean {
    if (inConsoleCall) {
      return originalStdoutWrite.call(
        process.stdout,
        chunk,
        encoding,
        callback,
      );
    }
    inConsoleCall = true;
    try {
      const message =
        typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (message.trim()) {
        const attributes: Record<string, any> = {};
        const requestId = telemetryRequestStorage.getStore();
        if (requestId) {
          attributes['request_id'] = requestId;
        }
        otelLogger.emit({
          body: message,
          severityText: 'INFO',
          severityNumber: 9,
          attributes,
        });
      }
    } catch {
      // Ignore
    } finally {
      inConsoleCall = false;
    }
    return originalStdoutWrite.call(process.stdout, chunk, encoding, callback);
  } as any;

  // Intercept process.stderr.write
  const originalStderrWrite = process.stderr.write;
  process.stderr.write = function (
    chunk: any,
    encoding?: any,
    callback?: any,
  ): boolean {
    if (inConsoleCall) {
      return originalStderrWrite.call(
        process.stderr,
        chunk,
        encoding,
        callback,
      );
    }
    inConsoleCall = true;
    try {
      const message =
        typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (message.trim()) {
        const attributes: Record<string, any> = {};
        const requestId = telemetryRequestStorage.getStore();
        if (requestId) {
          attributes['request_id'] = requestId;
        }
        otelLogger.emit({
          body: message,
          severityText: 'ERROR',
          severityNumber: 17,
          attributes,
        });
      }
    } catch {
      // Ignore
    } finally {
      inConsoleCall = false;
    }
    return originalStderrWrite.call(process.stderr, chunk, encoding, callback);
  } as any;
}
