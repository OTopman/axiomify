export interface SanitizerOptions {
  xssProtection?: boolean;
  prototypePollutionProtection?: boolean;
  nullByteProtection?: boolean;
  maxDepth?: number;
}

const PROTOTYPE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const MAX_SANITIZE_ITERATIONS = 10;

const RE_JS_URI = /j\s*a\s*v\s*a\s*s\s*c\s*r\s*i\s*p\s*t\s*:/gi;
const RE_DATA_URI = /d\s*a\s*t\s*a\s*:/gi;
const RE_EVENT_HANDLER = /\bon\w+\s*=/gi;
const RE_DANGEROUS_TAG = /<\s*(?:\/\s*)?(iframe|object|embed|base)\b[^>]*>/gi;
const RE_SVG_TAG = /<\s*(?:\/\s*)?svg\b[^>]*>/gi;

function isWordCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  );
}

/**
 * Guaranteed O(n) linear `<script ...>...</script...>` stripper (no regex
 * backtracking on crafted whitespace or tag attributes).
 */
function stripScriptTagsOnce(input: string): string {
  const lower = input.toLowerCase();
  let pos = 0;
  let out = '';

  while (pos < input.length) {
    const openIdx = lower.indexOf('<script', pos);
    if (openIdx === -1) {
      return pos === 0 ? input : out + input.slice(pos);
    }

    const afterOpen = openIdx + 7;
    if (
      afterOpen < lower.length &&
      isWordCharCode(lower.charCodeAt(afterOpen))
    ) {
      out += input.slice(pos, afterOpen);
      pos = afterOpen;
      continue;
    }

    let searchFrom = afterOpen;
    let closeEnd = -1;
    while (searchFrom < lower.length) {
      const closeStart = lower.indexOf('</script', searchFrom);
      if (closeStart === -1) break;
      const afterClose = closeStart + 8;
      if (
        afterClose < lower.length &&
        isWordCharCode(lower.charCodeAt(afterClose))
      ) {
        searchFrom = afterClose;
        continue;
      }
      const gtIdx = lower.indexOf('>', afterClose);
      if (gtIdx === -1) break;
      closeEnd = gtIdx;
      break;
    }

    if (closeEnd === -1) {
      return pos === 0 ? input : out + input.slice(pos);
    }

    out += input.slice(pos, openIdx);
    pos = closeEnd + 1;
  }

  return out;
}

function stripScriptTagsUntilStable(input: string): string {
  let previous: string;
  let iterations = 0;
  do {
    previous = input;
    input = stripScriptTagsOnce(input);
    if (++iterations >= MAX_SANITIZE_ITERATIONS) break;
  } while (input !== previous);
  return input;
}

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
 * Sound necessary-character pre-checks skip scans on benign strings
 * without ANY possible false negative:
 *   - `<script>`, `<iframe>`/`<object>`/`<embed>`/`<base>`, `<svg>` all require `<`
 *   - `javascript:`, `data:` both require `:`
 *   - `\bon\w+\s*=` requires `=`
 */
function sanitizeXss(value: string): string {
  let s = value;

  if (s.indexOf('<') !== -1) {
    s = stripScriptTagsUntilStable(s);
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
