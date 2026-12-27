import type { ZodTypeAny } from 'zod';
import { defaultLogger, type AxiomifyLogger } from './internal';
import type { AxiomifyRequest, RouteSchema } from './types';

// ─── AJV 2020-12 (lazily loaded on first schema compile) ──────────────────────
// Deferring require('ajv/dist/2020') and require('ajv-formats') until the first
// route with a schema is compiled avoids ~80–120 ms cold-start latency and
// ~12 MB idle RSS for apps that don't register schemas, while keeping graceful
// Zod-only fallback when ajv is absent.

type AjvValidateFn = ((data: unknown) => boolean) & {
  errors?: Array<{
    instancePath: string;
    keyword: string;
    message?: string;
  }> | null;
};

type AjvInstance = {
  compile: (schema: object) => AjvValidateFn;
};

type AjvClass = {
  new (opts: Record<string, unknown>): AjvInstance;
};

let _ajvLoaded = false;
let Ajv2020: AjvClass | null = null;
let addAjvFormats: ((ajv: unknown) => void) | null = null;

function loadAjvModules(): void {
  if (_ajvLoaded) return;
  _ajvLoaded = true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('ajv/dist/2020');
    Ajv2020 = mod.default ?? mod;
  } catch {
    Ajv2020 = null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('ajv-formats');
    addAjvFormats = mod.default ?? mod;
  } catch {
    addAjvFormats = null;
  }
}

// Lazily constructed — one instance per process, shared across all routes.
let _ajv: AjvInstance | null = null;
let _ajvStrip: AjvInstance | null = null;

function createAjvInstance(removeAdditional: boolean): AjvInstance | null {
  loadAjvModules();
  if (!Ajv2020) return null;
  const instance = new Ajv2020({
    strict: false, // permits keywords from zod-to-json-schema / z.toJSONSchema
    allErrors: true, // collect all field errors in a single pass
    coerceTypes: false, // never auto-coerce — controlled preCoerce handles strings
    ...(removeAdditional ? { removeAdditional: true } : {}),
  });
  try {
    addAjvFormats?.(instance);
  } catch {
    /* validation falls back to AJV's configured behaviour */
  }
  return instance;
}

function getAjv(): AjvInstance | null {
  if (!_ajv) _ajv = createAjvInstance(false);
  return _ajv;
}

function getAjvStrip(): AjvInstance | null {
  if (!_ajvStrip) _ajvStrip = createAjvInstance(true);
  return _ajvStrip;
}

// ─── Error formatting & class ─────────────────────────────────────────────────

export interface ValidationFailure {
  readonly statusCode: number;
  readonly message: string;
  readonly errors: Record<string, Record<string, string>>;
}

export function formatValidationMessage(
  message: string,
  errors: Record<string, Record<string, string>>,
): string {
  if (
    (message === 'Request validation failed' ||
      message === 'Response validation failed') &&
    errors
  ) {
    const parts: string[] = [];
    for (const [location, fieldErrors] of Object.entries(errors)) {
      if (fieldErrors && typeof fieldErrors === 'object') {
        for (const [field, msg] of Object.entries(fieldErrors)) {
          parts.push(`${location}.${field} (${msg})`);
        }
      }
    }
    if (parts.length > 0) {
      return `Validation failed: ${parts.join(', ')}`;
    }
  }
  return message;
}

export class ValidationError extends Error {
  public readonly errors: Record<string, Record<string, string>>;
  public readonly statusCode: number;

  constructor(
    message: string,
    errors: Record<string, Record<string, string>>,
    statusCode = 400,
  ) {
    super(formatValidationMessage(message, errors));
    this.name = 'ValidationError';
    this.errors = errors;
    this.statusCode = statusCode;
  }
}

// ─── Schema helpers ───────────────────────────────────────────────────────────

function isZodSchema(value: unknown): value is ZodTypeAny {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).safeParse === 'function'
  );
}

// ─── Type coercion ────────────────────────────────────────────────────────────
// Precomputed coercion plan eliminates Object.keys() / full-schema walks on
// hot JSON bodies. For JSON bodies, AJV validates first; preCoerce runs ONLY
// when AJV fails and the schema actually declares coercible number/boolean
// fields, and returns a boolean indicating whether any value was coerced so
// invalid payloads skip a redundant second AJV pass.

type CoerceNode =
  | { kind: 'number' }
  | { kind: 'boolean' }
  | { kind: 'array'; item: CoerceNode }
  | { kind: 'object'; props: Array<[string, CoerceNode]> };

function buildCoercePlan(
  jsonSchema: Record<string, unknown> | null | undefined,
): CoerceNode | null {
  if (!jsonSchema || typeof jsonSchema !== 'object') return null;

  const schemaType = jsonSchema.type as string | string[] | undefined;
  const targetType = Array.isArray(schemaType) ? schemaType[0] : schemaType;

  if (targetType === 'number' || targetType === 'integer') {
    return { kind: 'number' };
  }
  if (targetType === 'boolean') {
    return { kind: 'boolean' };
  }
  if (targetType === 'array') {
    const itemPlan = buildCoercePlan(
      jsonSchema.items as Record<string, unknown> | undefined,
    );
    return itemPlan ? { kind: 'array', item: itemPlan } : null;
  }
  if (targetType === 'object' && jsonSchema.properties) {
    const properties = jsonSchema.properties as Record<
      string,
      Record<string, unknown>
    >;
    const props: Array<[string, CoerceNode]> = [];
    for (const key of Object.keys(properties)) {
      const child = buildCoercePlan(properties[key]);
      if (child) props.push([key, child]);
    }
    return props.length > 0 ? { kind: 'object', props } : null;
  }
  return null;
}

function applyCoercePlan(
  data: unknown,
  plan: CoerceNode,
  state: { changed: boolean },
): unknown {
  if (data === null || data === undefined) return data;

  if (plan.kind === 'number') {
    if (typeof data === 'string' && data.trim() !== '') {
      const n = Number(data);
      if (!Number.isNaN(n)) {
        state.changed = true;
        return n;
      }
    }
    return data;
  }

  if (plan.kind === 'boolean') {
    if (data === 'true') {
      state.changed = true;
      return true;
    }
    if (data === 'false') {
      state.changed = true;
      return false;
    }
    return data;
  }

  if (plan.kind === 'array') {
    if (Array.isArray(data)) {
      const itemPlan = plan.item;
      for (let i = 0; i < data.length; i++) {
        data[i] = applyCoercePlan(data[i], itemPlan, state);
      }
    }
    return data;
  }

  // object
  if (typeof data === 'object' && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    const props = plan.props;
    for (let i = 0; i < props.length; i++) {
      const key = props[i][0];
      if (key in obj) {
        obj[key] = applyCoercePlan(obj[key], props[i][1], state);
      }
    }
  }
  return data;
}

// ─── Compiled validator type ──────────────────────────────────────────────────

type ValidateFunction = (data: unknown) => {
  valid: boolean;
  data?: unknown;
  errors?: Record<string, string>;
};

// ─── JSON Schema extraction & pure-structural analysis ────────────────────────

interface ZodV4Schema {
  toJSONSchema(options?: { io?: 'input' | 'output' }): object;
}

function asZodV4(schema: ZodTypeAny): ZodV4Schema | null {
  const candidate = schema as unknown as { toJSONSchema?: unknown };
  return candidate && typeof candidate.toJSONSchema === 'function'
    ? (candidate as ZodV4Schema)
    : null;
}

function safeZodDef(schema: any): Record<string, any> {
  if (!schema || typeof schema !== 'object') return {};
  const d = schema.def ?? schema._def;
  if (!d || typeof d !== 'object') return {};
  return d;
}

function isStrictZodObject(schema: any): boolean {
  const d = safeZodDef(schema);
  if (d.unknownKeys === 'strict') return true;
  if (d.catchall?.type === 'never' || d.catchall?.typeName === 'ZodNever')
    return true;
  return false;
}

function isPassthroughZodObject(schema: any): boolean {
  const d = safeZodDef(schema);
  if (d.unknownKeys === 'passthrough') return true;
  if (d.catchall?.type === 'unknown' || d.catchall?.typeName === 'ZodUnknown')
    return true;
  return false;
}

function isZodObject(schema: any): boolean {
  const d = safeZodDef(schema);
  const typeName = schema?.constructor?.name || d.typeName || d.type;
  return (
    typeName === 'ZodObject' ||
    d.typeName === 'ZodObject' ||
    d.type === 'object'
  );
}

function unwrapZodSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return schema;
  const d = safeZodDef(schema);
  const typeName = schema.constructor?.name || d.typeName || d.type;

  if (
    typeName === 'ZodOptional' ||
    typeName === 'ZodNullable' ||
    typeName === 'ZodDefault'
  ) {
    return unwrapZodSchema(d.inner || d.innerType);
  }
  if (typeName === 'ZodEffects') {
    return unwrapZodSchema(d.schema);
  }
  return schema;
}

const PURE_STRING_CHECKS = new Set([
  'min_length',
  'max_length',
  'length_equals',
  'string_format',
]);
const PURE_STRING_FORMATS = new Set([
  'email',
  'uuid',
  'url',
  'regex',
  'starts_with',
  'ends_with',
  'includes',
  'date',
  'time',
  'datetime',
  'ipv4',
  'ipv6',
]);
const PURE_NUMBER_CHECKS = new Set([
  'number_format',
  'greater_than',
  'less_than',
  'multiple_of',
]);
const PURE_ARRAY_CHECKS = new Set([
  'min_length',
  'max_length',
  'length_equals',
]);

type StructuralMode = 'strip' | 'strict' | 'none';

/**
 * Conservatively determines whether a Zod v4 schema can be validated in a
 * single compiled AJV pass with 100% identical runtime semantics (including
 * unknown-property stripping or strict rejection), avoiding a redundant
 * second `schema.parse()` pass on valid requests.
 *
 * Fail-safe allowlist: returns `'none'` for any `.transform()`, `.pipe()`,
 * `.refine()`, `.superRefine()`, `.default()`, `.catch()`, `.trim()`,
 * `.toLowerCase()` (`overwrite`), `z.coerce.*`, unions/intersections,
 * passthrough/custom-catchall objects, Zod v3 schemas, or custom mocks.
 */
function analyzePureStructuralZod(
  schema: any,
  expectedMode?: 'strip' | 'strict',
): StructuralMode {
  if (!schema || typeof schema !== 'object') return 'none';
  // Must be a real Zod v4 schema (has `.def` and `.toJSONSchema`)
  const d = schema.def;
  if (
    !d ||
    typeof d !== 'object' ||
    typeof schema.toJSONSchema !== 'function'
  ) {
    return 'none';
  }
  if (d.coerce === true) return 'none';

  const type = d.type;
  const checks: any[] = Array.isArray(d.checks) ? d.checks : [];

  if (type === 'string') {
    for (let i = 0; i < checks.length; i++) {
      const cdef = checks[i]?._zod?.def ?? checks[i]?.def;
      if (!cdef || !PURE_STRING_CHECKS.has(cdef.check)) return 'none';
      if (
        cdef.check === 'string_format' &&
        !PURE_STRING_FORMATS.has(cdef.format)
      ) {
        return 'none';
      }
    }
    return expectedMode ?? 'strip';
  }

  if (type === 'number') {
    for (let i = 0; i < checks.length; i++) {
      const cdef = checks[i]?._zod?.def ?? checks[i]?.def;
      if (!cdef || !PURE_NUMBER_CHECKS.has(cdef.check)) return 'none';
    }
    return expectedMode ?? 'strip';
  }

  if (type === 'boolean' || type === 'enum' || type === 'literal') {
    return checks.length === 0 ? (expectedMode ?? 'strip') : 'none';
  }

  if (type === 'optional' || type === 'nullable') {
    if (checks.length > 0) return 'none';
    return analyzePureStructuralZod(d.innerType, expectedMode);
  }

  if (type === 'array') {
    for (let i = 0; i < checks.length; i++) {
      const cdef = checks[i]?._zod?.def ?? checks[i]?.def;
      if (!cdef || !PURE_ARRAY_CHECKS.has(cdef.check)) return 'none';
    }
    return analyzePureStructuralZod(d.element, expectedMode);
  }

  if (type === 'object') {
    if (checks.length > 0) return 'none';
    const strict = isStrictZodObject(schema);
    const passthrough = isPassthroughZodObject(schema);
    if (passthrough) return 'none';
    // Reject arbitrary custom catchall schemas
    if (d.catchall && !strict) return 'none';

    const mode: 'strip' | 'strict' = strict ? 'strict' : 'strip';
    if (expectedMode && expectedMode !== mode) return 'none';

    const shape = typeof d.shape === 'function' ? d.shape() : d.shape;
    if (!shape || typeof shape !== 'object') return 'none';
    for (const key of Object.keys(shape)) {
      if (analyzePureStructuralZod(shape[key], mode) === 'none') {
        return 'none';
      }
    }
    return mode;
  }

  return 'none';
}

function adjustAdditionalProperties(jsonSchema: any, zodSchema: any): void {
  if (!jsonSchema || typeof jsonSchema !== 'object') return;
  if (!zodSchema || typeof zodSchema !== 'object') return;

  const unwrapped = unwrapZodSchema(zodSchema);
  const typeName =
    unwrapped?.constructor?.name ||
    unwrapped?._def?.typeName ||
    unwrapped?.def?.type;

  if (jsonSchema.anyOf && Array.isArray(jsonSchema.anyOf)) {
    const options =
      unwrapped?.options || unwrapped?.def?.options || unwrapped?._def?.options;
    for (let i = 0; i < jsonSchema.anyOf.length; i++) {
      const subZod = Array.isArray(options) ? options[i] : unwrapped;
      adjustAdditionalProperties(jsonSchema.anyOf[i], subZod);
    }
    return;
  }
  if (jsonSchema.oneOf && Array.isArray(jsonSchema.oneOf)) {
    const options =
      unwrapped?.options || unwrapped?.def?.options || unwrapped?._def?.options;
    for (let i = 0; i < jsonSchema.oneOf.length; i++) {
      const subZod = Array.isArray(options) ? options[i] : unwrapped;
      adjustAdditionalProperties(jsonSchema.oneOf[i], subZod);
    }
    return;
  }

  if (isZodObject(unwrapped)) {
    const strict = isStrictZodObject(unwrapped);
    const passthrough = isPassthroughZodObject(unwrapped);

    if (jsonSchema.type === 'object') {
      if (!strict && !passthrough) {
        jsonSchema.additionalProperties = true;
      }

      if (jsonSchema.properties && unwrapped.shape) {
        const shape =
          typeof unwrapped.shape === 'function'
            ? unwrapped.shape()
            : unwrapped.shape;
        for (const key of Object.keys(jsonSchema.properties)) {
          if (shape[key]) {
            adjustAdditionalProperties(jsonSchema.properties[key], shape[key]);
          }
        }
      }
    }
  } else if (typeName === 'ZodArray' && jsonSchema.type === 'array') {
    const element =
      unwrapped.element || unwrapped.def?.element || unwrapped._def?.type;
    if (element && jsonSchema.items) {
      adjustAdditionalProperties(jsonSchema.items, element);
    }
  } else if (typeName === 'ZodIntersection') {
    const left = unwrapped.left || unwrapped.def?.left || unwrapped._def?.left;
    const right =
      unwrapped.right || unwrapped.def?.right || unwrapped._def?.right;
    if (jsonSchema.allOf && Array.isArray(jsonSchema.allOf)) {
      if (jsonSchema.allOf[0] && left)
        adjustAdditionalProperties(jsonSchema.allOf[0], left);
      if (jsonSchema.allOf[1] && right)
        adjustAdditionalProperties(jsonSchema.allOf[1], right);
    }
  }
}

/**
 * Ensures `additionalProperties: false` is set on every object schema in the
 * JSON Schema tree so AJV `removeAdditional: true` strips unknown keys at all
 * nesting depths identically to Zod's default strip behavior.
 */
function enforceStripAdditionalProperties(jsonSchema: any): void {
  if (!jsonSchema || typeof jsonSchema !== 'object') return;
  if (jsonSchema.type === 'object' && jsonSchema.properties) {
    jsonSchema.additionalProperties = false;
    for (const key of Object.keys(jsonSchema.properties)) {
      enforceStripAdditionalProperties(jsonSchema.properties[key]);
    }
  } else if (jsonSchema.type === 'array' && jsonSchema.items) {
    enforceStripAdditionalProperties(jsonSchema.items);
  }
}

function extractRawJsonSchema(
  schema: ZodTypeAny,
  io: 'input' | 'output',
): object | null {
  const v4 = asZodV4(schema);
  if (v4) {
    try {
      return v4.toJSONSchema({ io });
    } catch {
      /* fall through to zod-to-json-schema */
    }
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { zodToJsonSchema } = require('zod-to-json-schema');
    return zodToJsonSchema(schema, {
      target: 'jsonSchema7',
      $refStrategy: 'none',
    });
  } catch {
    return null;
  }
}

function formatAjvErrors(ajvValidate: AjvValidateFn): Record<string, string> {
  const errors: Record<string, string> = {};
  const list = ajvValidate.errors;
  if (!list) return errors;
  for (let i = 0; i < list.length; i++) {
    const err = list[i];
    const ip = err.instancePath;
    const path = ip.length === 0 ? '_root' : ip.slice(1).replace(/\//g, '.');
    const isRootMissing =
      ip === '' && (err.keyword === 'type' || err.keyword === 'required');
    errors[path] = isRootMissing
      ? 'The request body is missing or empty'
      : (err.message ?? 'Invalid value');
  }
  return errors;
}

// ─── Validator source hint ────────────────────────────────────────────────────

type ValidatorSource = 'body' | 'query' | 'params' | 'response';

// ─── Validator factory ────────────────────────────────────────────────────────

function buildValidator(
  schema: ZodTypeAny,
  source: ValidatorSource = 'body',
  logger?: AxiomifyLogger,
  routeId?: string,
): ValidateFunction {
  const rawJsonSchema = extractRawJsonSchema(
    schema,
    source === 'response' ? 'output' : 'input',
  );
  const coercePlan =
    source === 'response'
      ? null
      : buildCoercePlan(rawJsonSchema as Record<string, unknown> | null);

  // ── Query / Params: Zod-only path with precomputed coercion plan ──────────
  if (source === 'query' || source === 'params') {
    const zodValidate = createZodValidator(schema);
    if (!coercePlan) return zodValidate;
    return (data: unknown) => {
      const coerced = applyCoercePlan(data, coercePlan, { changed: false });
      return zodValidate(coerced);
    };
  }

  // ── Body / Response: compiled AJV fast-path ───────────────────────────────
  const ajv = getAjv();
  let fallbackReason: string | null = null;

  if (ajv) {
    if (rawJsonSchema) {
      const structuralMode =
        source === 'body' ? analyzePureStructuralZod(schema) : 'none';

      // Fast single-pass AJV path for pure structural Zod v4 schemas:
      // validates structure AND strips/rejects unknown properties in a single
      // JIT-compiled AJV call — zero Zod re-parse, zero preCoerce walk when
      // JSON types already match!
      if (structuralMode === 'strip' || structuralMode === 'strict') {
        try {
          const targetAjv = structuralMode === 'strip' ? getAjvStrip() : ajv;
          if (targetAjv) {
            if (structuralMode === 'strip') {
              enforceStripAdditionalProperties(rawJsonSchema);
            }
            const ajvValidate = targetAjv.compile(rawJsonSchema);
            return (data: unknown) => {
              if (ajvValidate(data)) {
                return { valid: true, data };
              }
              if (coercePlan && data !== null && typeof data === 'object') {
                const state = { changed: false };
                const coerced = applyCoercePlan(data, coercePlan, state);
                if (state.changed && ajvValidate(coerced)) {
                  return { valid: true, data: coerced };
                }
              }
              return { valid: false, errors: formatAjvErrors(ajvValidate) };
            };
          }
        } catch {
          // Fall through to standard AJV + Zod hybrid path below.
        }
      }

      // Hybrid AJV fast-rejection + Zod parse path (for schemas with
      // .transform(), .default(), .refine(), unions, passthrough, or mocks).
      adjustAdditionalProperties(rawJsonSchema, schema);
      try {
        const ajvValidate = ajv.compile(rawJsonSchema);
        const zodFallback = createZodValidator(schema);

        return (data: unknown) => {
          let target = data;
          let valid = ajvValidate(target);
          if (
            !valid &&
            coercePlan &&
            target !== null &&
            typeof target === 'object'
          ) {
            const state = { changed: false };
            target = applyCoercePlan(target, coercePlan, state);
            if (state.changed) {
              valid = ajvValidate(target);
            }
          }

          if (!valid) {
            return { valid: false, errors: formatAjvErrors(ajvValidate) };
          }

          try {
            const parsed = schema.parse(target);
            return { valid: true, data: parsed };
          } catch {
            return zodFallback(target);
          }
        };
      } catch (err) {
        fallbackReason =
          err instanceof Error ? err.message : 'AJV compile error';
      }
    } else {
      fallbackReason = 'schema is not representable as JSON Schema';
    }

    if (fallbackReason && logger) {
      const target = routeId ? `${routeId} (${source})` : source;
      logger.warn(
        `[axiomify/validation] AJV fast-path unavailable for ${target} (${fallbackReason}); falling back to Zod safeParse.`,
        { routeId, source, reason: fallbackReason },
      );
    }
  }

  // ── Fallback: Zod-only with precomputed coercion plan for body ────────────
  const zodValidate = createZodValidator(schema);
  if (source === 'body' && coercePlan) {
    return (data: unknown) => {
      const coerced = applyCoercePlan(data, coercePlan, { changed: false });
      return zodValidate(coerced);
    };
  }

  return zodValidate;
}

/**
 * Pure Zod validator — used when AJV is unavailable or the schema cannot be
 * expressed in JSON Schema.
 */
function createZodValidator(schema: ZodTypeAny): ValidateFunction {
  return (data: unknown) => {
    const result = schema.safeParse(data);
    if (result.success) return { valid: true, data: result.data };

    const errors: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const path = issue.path.length > 0 ? issue.path.join('.') : '_root';
      const isRootMissing =
        issue.path.length === 0 &&
        issue.code === 'invalid_type' &&
        (data === null || data === undefined);
      errors[path] = isRootMissing
        ? 'The request body is missing or empty'
        : issue.message;
    }
    return { valid: false, errors };
  };
}

// ─── ValidationCompiler ───────────────────────────────────────────────────────

interface CompiledRouteValidators {
  body?: ValidateFunction;
  query?: ValidateFunction;
  params?: ValidateFunction;
  response?: ValidateFunction | Record<number, ValidateFunction>;
}

export class ValidationCompiler {
  private compiledSchemas = new Map<string, CompiledRouteValidators>();

  constructor(private readonly logger: AxiomifyLogger = defaultLogger) {}

  public compile(routeId: string, schema: RouteSchema): void {
    const compiled: CompiledRouteValidators = {};

    if (schema.body)
      compiled.body = buildValidator(
        schema.body as ZodTypeAny,
        'body',
        this.logger,
        routeId,
      );
    if (schema.query)
      compiled.query = buildValidator(
        schema.query as ZodTypeAny,
        'query',
        this.logger,
        routeId,
      );
    if (schema.params)
      compiled.params = buildValidator(
        schema.params as ZodTypeAny,
        'params',
        this.logger,
        routeId,
      );

    if (schema.response) {
      if (isZodSchema(schema.response)) {
        compiled.response = buildValidator(
          schema.response,
          'response',
          this.logger,
          routeId,
        );
      } else {
        const responseMap: Record<number, ValidateFunction> = {};
        for (const [code, zodSchema] of Object.entries(schema.response)) {
          responseMap[Number(code)] = buildValidator(
            zodSchema as ZodTypeAny,
            'response',
            this.logger,
            `${routeId}[${code}]`,
          );
        }
        compiled.response = responseMap;
      }
    }

    this.compiledSchemas.set(routeId, compiled);
  }

  /**
   * Returns a pre-bound request validator function for a compiled route,
   * eliminating per-request `Map.get(routeId)` lookups and allowing callers
   * (such as `RouteRegistry`) to handle 400 validation failures without
   * paying V8's `Error.captureStackTrace()` cost when no `onError` hooks exist.
   */
  public getRequestValidator(
    routeId: string,
  ): ((req: AxiomifyRequest) => ValidationFailure | null) | null {
    const validators = this.compiledSchemas.get(routeId);
    if (!validators) return null;
    const bodyVal = validators.body;
    const queryVal = validators.query;
    const paramsVal = validators.params;
    if (!bodyVal && !queryVal && !paramsVal) return null;

    // Specialize the ultra-common single-body-schema case to avoid unused
    // branches and object allocations on valid requests.
    if (bodyVal && !queryVal && !paramsVal) {
      return (req: AxiomifyRequest): ValidationFailure | null => {
        const result = bodyVal(req.body);
        if (result.valid) {
          req.body = result.data;
          return null;
        }
        const errors: Record<string, Record<string, string>> = {
          body: result.errors!,
        };
        return {
          statusCode: 400,
          errors,
          message: formatValidationMessage('Request validation failed', errors),
        };
      };
    }

    return (req: AxiomifyRequest): ValidationFailure | null => {
      let errors: Record<string, Record<string, string>> | null = null;

      if (bodyVal) {
        const result = bodyVal(req.body);
        if (!result.valid) {
          (errors ??= {}).body = result.errors!;
        } else {
          req.body = result.data;
        }
      }

      if (queryVal) {
        const result = queryVal(req.query);
        if (!result.valid) {
          (errors ??= {}).query = result.errors!;
        } else {
          req.query = result.data as Record<string, string | string[]>;
        }
      }

      if (paramsVal) {
        const result = paramsVal(req.params);
        if (!result.valid) {
          (errors ??= {}).params = result.errors!;
        } else {
          req.params = result.data as Record<string, string>;
        }
      }

      if (errors !== null) {
        return {
          statusCode: 400,
          errors,
          message: formatValidationMessage('Request validation failed', errors),
        };
      }
      return null;
    };
  }

  public execute(routeId: string, req: AxiomifyRequest): void {
    const validators = this.compiledSchemas.get(routeId);
    if (!validators) return;

    const errors: Record<string, Record<string, string>> = {};
    let hasErrors = false;

    if (validators.body) {
      const result = validators.body(req.body);
      if (!result.valid) {
        errors.body = result.errors!;
        hasErrors = true;
      } else req.body = result.data;
    }

    if (validators.query) {
      const result = validators.query(req.query);
      if (!result.valid) {
        errors.query = result.errors!;
        hasErrors = true;
      } else req.query = result.data as Record<string, string | string[]>;
    }

    if (validators.params) {
      const result = validators.params(req.params);
      if (!result.valid) {
        errors.params = result.errors!;
        hasErrors = true;
      } else req.params = result.data as Record<string, string>;
    }

    if (hasErrors)
      throw new ValidationError('Request validation failed', errors);
  }

  public validateResponse(
    routeId: string,
    data: unknown,
    statusCode = 200,
  ): void {
    const validators = this.compiledSchemas.get(routeId);
    if (!validators?.response) return;

    let validator: ValidateFunction;
    if (typeof validators.response === 'function') {
      validator = validators.response;
    } else {
      validator = validators.response[statusCode];
      if (!validator) return;
    }

    const result = validator(data);
    if (!result.valid) {
      const isProduction = process.env['NODE_ENV'] === 'production';
      if (isProduction) {
        this.logger.error(
          `[Axiomify] Response validation failed for ${routeId} (status ${statusCode}). ` +
            `The handler returned data that does not match schema.response. ` +
            `Set NODE_ENV=development to surface this as a thrown error.`,
          { routeId, statusCode, errors: result.errors ?? {} },
        );
        return;
      }
      throw new ValidationError(
        'Response validation failed',
        { response: result.errors ?? {} },
        500,
      );
    }
  }
}

export function createErrorSanitizer(options: { logger?: any } = {}) {
  const logger = options.logger || console;
  return (
    err: unknown,
  ): { statusCode: number; message: string; data?: any } | null => {
    if (!err || typeof err !== 'object') return null;
    const anyErr = err as any;
    const name = anyErr.name || anyErr.constructor?.name || '';

    if (
      name.includes('PrismaClientKnownRequestError') ||
      anyErr.code?.startsWith('P20')
    ) {
      if (anyErr.code === 'P2002') {
        return {
          statusCode: 409,
          message: 'Conflict: Unique constraint failed',
          data: anyErr.meta?.target
            ? { target: anyErr.meta.target }
            : undefined,
        };
      }
      if (anyErr.code === 'P2025') {
        return {
          statusCode: 404,
          message: anyErr.meta?.cause || 'Resource not found',
        };
      }
      return {
        statusCode: 400,
        message: 'Database error: ' + (anyErr.code || 'unknown'),
      };
    }

    if (
      name.includes('QueryFailedError') ||
      name.includes('SequelizeDatabaseError') ||
      name.includes('MongoError')
    ) {
      if (
        anyErr.code === '11000' ||
        anyErr.message?.includes('duplicate key')
      ) {
        return {
          statusCode: 409,
          message: 'Conflict: Unique constraint failed',
        };
      }
      return {
        statusCode: 400,
        message: 'Database operation failed',
      };
    }

    return null;
  };
}
