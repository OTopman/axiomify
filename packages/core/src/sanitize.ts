/**
 * Recursively sanitizes plain objects/arrays to strip prototype-pollution keys.
 */
function isPlainObject(val: unknown): boolean {
  if (typeof val !== 'object' || val === null) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto === null) return true;
  // Cross-realm safe AND catches `{ __proto__: { x: 1 } }` where `proto` itself is a plain object.
  return Object.getPrototypeOf(proto) === null || proto.constructor === Object;
}

const MAX_SANITIZE_DEPTH = 64;

export function sanitizeInput<T>(obj: T, depth = 0): T {
  if (depth > MAX_SANITIZE_DEPTH) return undefined as T;
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeInput(item, depth + 1)) as T;
  }
  if (!isPlainObject(obj)) return obj;
  const clean: Record<string, unknown> = Object.create(null);
  for (const key in obj as Record<string, unknown>) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    clean[key] = sanitizeInput(
      (obj as Record<string, unknown>)[key],
      depth + 1,
    );
  }
  return clean as T;
}
