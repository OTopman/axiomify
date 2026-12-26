export interface SanitizerOptions {
  xssProtection?: boolean;
  prototypePollutionProtection?: boolean;
  nullByteProtection?: boolean;
  maxDepth?: number;
}

const PROTOTYPE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const MAX_SANITIZE_ITERATIONS = 10;

const RE_SCRIPT_TAG =
  /<script\b[^<]*(?:(?!<\/script\s*[^>]*>)<[^<]*)*<\/script\s*[^>]*>/gi;
const RE_JS_URI = /j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:/gi;
const RE_DATA_URI = /d\s*a\s*t\s*a\s*:/gi;
const RE_EVENT_HANDLER = /\bon\w+\s*=/gi;
const RE_DANGEROUS_TAG = /<\s*\/?\s*(iframe|object|embed|base)\b[^>]*>/gi;
const RE_SVG_TAG = /<\s*\/?\s*svg\b[^>]*>/gi;

function replaceUntilStable(
  input: string,
  pattern: RegExp,
  replacement: string,
): string {
  let previous: string;
  let iterations = 0;
  do {
    previous = input;
    input = input.replace(pattern, replacement);
    if (++iterations >= MAX_SANITIZE_ITERATIONS) break;
  } while (input !== previous);
  return input;
}

/**
 * Sound necessary-character pre-checks skip regex scans on benign strings
 * without ANY possible false negative:
 *   - `<script>`, `<iframe>`/`<object>`/`<embed>`/`<base>`, `<svg>` all require `<`
 *   - `javascript:`, `data:` both require `:`
 *   - `\bon\w+\s*=` requires `=`
 */
function sanitizeXss(value: string): string {
  let s = value;

  if (s.indexOf('<') !== -1) {
    s = replaceUntilStable(s, RE_SCRIPT_TAG, '');
  }

  if (s.indexOf(':') !== -1) {
    s = replaceUntilStable(s, RE_JS_URI, '');
    if (s.indexOf(':') !== -1) {
      s = replaceUntilStable(s, RE_DATA_URI, '');
    }
  }

  if (s.indexOf('=') !== -1) {
    s = replaceUntilStable(s, RE_EVENT_HANDLER, '');
  }

  if (s.indexOf('<') !== -1) {
    s = replaceUntilStable(s, RE_DANGEROUS_TAG, '');
    if (s.indexOf('<') !== -1) {
      s = replaceUntilStable(s, RE_SVG_TAG, '');
    }
  }

  return s;
}

function isPlainObject(val: unknown): boolean {
  if (typeof val !== 'object' || val === null) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto === null) return true;
  return Object.getPrototypeOf(proto) === null || proto.constructor === Object;
}

const DEFAULT_SANITIZE_OPTIONS: SanitizerOptions = {
  xssProtection: true,
  prototypePollutionProtection: true,
  nullByteProtection: true,
  maxDepth: 64,
};

export function sanitizeInput(
  input: unknown,
  options: SanitizerOptions = DEFAULT_SANITIZE_OPTIONS,
  depth = 0,
): unknown {
  const maxDepth = options.maxDepth ?? 64;
  if (depth > maxDepth) return undefined;

  if (typeof input === 'string') {
    const withoutNullBytes =
      options.nullByteProtection && input.indexOf('\0') !== -1
        ? input.replace(/\0/g, '')
        : input;
    return options.xssProtection
      ? sanitizeXss(withoutNullBytes)
      : withoutNullBytes;
  }

  if (Array.isArray(input)) {
    const len = input.length;
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = sanitizeInput(input[i], options, depth + 1);
    }
    return out;
  }

  if (input && typeof input === 'object') {
    if (!isPlainObject(input)) return input;
    const sanitized: Record<string, unknown> = Object.create(null);
    const obj = input as Record<string, unknown>;
    const checkOwn = Object.getPrototypeOf(obj) !== null;
    const stripProto = options.prototypePollutionProtection;
    for (const key in obj) {
      if (checkOwn && !Object.prototype.hasOwnProperty.call(obj, key)) continue;
      if (stripProto && PROTOTYPE_KEYS.has(key)) continue;
      sanitized[key] = sanitizeInput(obj[key], options, depth + 1);
    }
    return sanitized;
  }

  return input;
}

export function normalizeHpp(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;

  const obj = input as Record<string, unknown>;
  const checkOwn = Object.getPrototypeOf(obj) !== null;

  // Fast-path: if no value is an array, avoid allocating a copy altogether.
  let hasArray = false;
  for (const key in obj) {
    if (checkOwn && !Object.prototype.hasOwnProperty.call(obj, key)) continue;
    if (Array.isArray(obj[key])) {
      hasArray = true;
      break;
    }
  }
  if (!hasArray) return input;

  const normalized: Record<string, unknown> = Object.create(null);
  for (const key in obj) {
    if (checkOwn && !Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const value = obj[key];
    normalized[key] = Array.isArray(value) ? value[value.length - 1] : value;
  }
  return normalized;
}
