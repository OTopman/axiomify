const SAFE_JS_IDENT = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const SAFE_GENERAL_IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SAFE_PACKAGE_IDENT = /^[a-zA-Z_][a-zA-Z0-9_.-]*$/;
const CONTROL_CHARS = /[\x00-\x1F\x7F]/;

export function assertSafeIdentifier(
  value: string,
  kind: string,
  mode: 'js' | 'general' | 'package' = 'general',
): string {
  const regex =
    mode === 'js'
      ? SAFE_JS_IDENT
      : mode === 'package'
        ? SAFE_PACKAGE_IDENT
        : SAFE_GENERAL_IDENT;
  if (!value || CONTROL_CHARS.test(value) || !regex.test(value)) {
    throw new Error(
      `Unsafe ${kind} identifier for code generation: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function assertSafeStringValue(value: string, kind: string): string {
  if (CONTROL_CHARS.test(value)) {
    throw new Error(
      `Unsafe control characters in ${kind}: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function toSafeMethodIdent(
  value: string,
  fallback = 'operation',
): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9_$]/g, '_')
    .replace(/^[0-9]/, '_$&');
  return cleaned && SAFE_JS_IDENT.test(cleaned) ? cleaned : fallback;
}

export function toSafeSnakeIdent(value: string): string {
  const snake = value
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/^_+/, '')
    .replace(/^[0-9]/, '_$&');
  return snake || 'param';
}

export function toSafeCamelIdent(value: string): string {
  const camel = value
    .replace(/[^a-zA-Z0-9_]+([a-zA-Z0-9])/g, (_, c: string) => c.toUpperCase())
    .replace(/[^a-zA-Z0-9]/g, '')
    .replace(/^[A-Z]/, (c) => c.toLowerCase())
    .replace(/^[0-9]/, '_$&');
  return camel || 'param';
}

export function toSafePascalIdent(value: string): string {
  const camel = toSafeCamelIdent(value);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

export function escapeDocComment(text: string): string {
  return text.replace(/\*\//g, '*\\/');
}

export function escapePythonDocstring(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"');
}

export function escapeSingleQuoted(text: string): string {
  assertSafeStringValue(text, 'string literal');
  return text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

export function escapeDoubleQuoted(text: string): string {
  assertSafeStringValue(text, 'string literal');
  return text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

export function escapeDartString(text: string): string {
  assertSafeStringValue(text, 'string literal');
  return text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\$/g, '\\$');
}

export function escapeKotlinString(text: string): string {
  assertSafeStringValue(text, 'string literal');
  return text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\$/g, '\\$');
}

export function escapeSwiftString(text: string): string {
  // escapeDoubleQuoted escapes `\` -> `\\`, which neutralizes Swift `\(...)` interpolation too.
  return escapeDoubleQuoted(text);
}

export function escapeTemplateLiteral(text: string): string {
  assertSafeStringValue(text, 'path template');
  return text
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');
}
