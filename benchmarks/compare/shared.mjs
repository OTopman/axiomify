/**
 * Shared validation schemas, constants, and security header baselines
 * used across every framework server in benchmarks/compare/servers/.
 *
 * Guarantees identical validation semantics, identical response shapes,
 * and identical auth/request-id checks across all competitors.
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { z } = require('zod');

export const AUTH_TOKEN = 'Bearer bench-secret-token-2026';

export const USER_ZOD_SCHEMA = z.object({
  name: z.string().min(2).max(80),
  email: z.string().email(),
  age: z.number().int().min(18).max(120),
  role: z.enum(['admin', 'member', 'viewer']),
  tags: z.array(z.string().min(1).max(32)).max(10),
  bio: z.string().max(300).optional(),
});

export const USER_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'email', 'age', 'role', 'tags'],
  properties: {
    name: { type: 'string', minLength: 2, maxLength: 80 },
    email: { type: 'string', format: 'email' },
    age: { type: 'integer', minimum: 18, maximum: 120 },
    role: { type: 'string', enum: ['admin', 'member', 'viewer'] },
    tags: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', minLength: 1, maxLength: 32 },
    },
    bio: { type: 'string', maxLength: 300 },
  },
};

export const USER_RESPONSE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    email: { type: 'string' },
    age: { type: 'integer' },
    role: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    bio: { type: 'string' },
  },
};

export const VALID_USER_PAYLOAD = JSON.stringify({
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  age: 36,
  role: 'admin',
  tags: ['math', 'computing', 'engines'],
  bio: 'First computer programmer working on the Analytical Engine.',
  extraUnknownField: 'MUST_BE_STRIPPED',
});

export const INVALID_USER_PAYLOAD = JSON.stringify({
  name: 'A',
  email: 'not-an-email',
  age: 12,
  role: 'superuser',
  tags: 'not-an-array',
});

export const STANDARD_SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'x-xss-protection': '0',
  'referrer-policy': 'no-referrer',
  'strict-transport-security': 'max-age=15552000; includeSubDomains',
  'content-security-policy':
    "default-src 'self'; base-uri 'self'; frame-ancestors 'none'",
};

let _reqSeq = 0;
const _pidHex = process.pid.toString(36);
export function nextRequestId(incoming) {
  if (typeof incoming === 'string' && incoming.length > 0 && incoming.length <= 128) {
    return incoming;
  }
  return `${_pidHex}-${(++_reqSeq).toString(36)}`;
}

export function getMemorySnapshot() {
  const m = process.memoryUsage();
  return {
    rssMB: +(m.rss / 1024 / 1024).toFixed(2),
    heapUsedMB: +(m.heapUsed / 1024 / 1024).toFixed(2),
    heapTotalMB: +(m.heapTotal / 1024 / 1024).toFixed(2),
  };
}

export function readNodeBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
