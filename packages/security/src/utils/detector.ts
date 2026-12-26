export interface DetectorOptions {
  noSqlPatterns?: RegExp[];
  blockedUserAgentPatterns?: RegExp[];
}

/**
 * ⚠️  HEURISTIC ONLY — NOT A RELIABLE NOSQL INJECTION DEFENSE.
 *
 * MongoDB operator injection (`$where`, `$ne`, etc.) is best prevented by
 * schema validation (Zod) that strips unexpected keys before they reach the
 * database driver. These patterns are a supplementary heuristic.
 */
export const DEFAULT_NOSQL_PATTERNS = [
  /\$(?:ne|gt|gte|lt|lte|regex|where|expr|jsonSchema|elemMatch|slice|pull|lookup)\b/i,
  /\{\s*\$where/i,
];

export const DEFAULT_BLOCKED_UA_PATTERNS = [
  /sqlmap/i,
  /nikto/i,
  /acunetix/i,
  /nessus/i,
  /nmap/i,
  /masscan/i,
  /zgrab/i,
];

const COMBINED_DEFAULT_BLOCKED_UA =
  /sqlmap|nikto|acunetix|nessus|nmap|masscan|zgrab/i;

function isPlainObject(val: unknown): boolean {
  if (typeof val !== 'object' || val === null) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto === null) return true;
  return proto.constructor === Object;
}

export function hasPatternMatch(
  input: unknown,
  patterns: RegExp[],
  depth = 0,
): boolean {
  if (depth > 64) return false;
  if (typeof input === 'string') {
    for (let i = 0; i < patterns.length; i++) {
      if (patterns[i].test(input)) return true;
    }
    return false;
  }
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      if (hasPatternMatch(input[i], patterns, depth + 1)) return true;
    }
    return false;
  }
  if (input && typeof input === 'object') {
    if (!isPlainObject(input)) return false;
    const obj = input as Record<string, unknown>;
    const checkOwn = Object.getPrototypeOf(obj) !== null;
    for (const key in obj) {
      if (checkOwn && !Object.prototype.hasOwnProperty.call(obj, key)) continue;
      for (let i = 0; i < patterns.length; i++) {
        if (patterns[i].test(key)) return true;
      }
      if (hasPatternMatch(obj[key], patterns, depth + 1)) return true;
    }
    return false;
  }
  return false;
}

export function detectNoSqlInjection(
  input: unknown,
  patterns = DEFAULT_NOSQL_PATTERNS,
): boolean {
  return hasPatternMatch(input, patterns);
}

export function isSuspiciousUserAgent(
  userAgent: string | undefined,
  patterns = DEFAULT_BLOCKED_UA_PATTERNS,
): boolean {
  const value = userAgent ?? '';
  if (patterns === DEFAULT_BLOCKED_UA_PATTERNS) {
    return value.length > 0 && COMBINED_DEFAULT_BLOCKED_UA.test(value);
  }
  for (let i = 0; i < patterns.length; i++) {
    if (patterns[i].test(value)) return true;
  }
  return false;
}
