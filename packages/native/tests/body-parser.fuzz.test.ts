/**
 * Deterministic property-based fuzz tests for `parseBodyBuffer` in @axiomify/native.
 *
 * Invariants verified:
 *   1. Never crashes with an unhandled exception for any arbitrary byte buffer
 *      or adversarial Content-Type header.
 *   2. URL-encoded parser output always has a null prototype (no prototype pollution).
 *   3. JSON parser never mutates Object.prototype via `__proto__` payloads.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseBodyBuffer } from '../src/body';

const SEED = 20261224;

describe('parseBodyBuffer — deterministic property-based fuzz', () => {
  it('never throws on arbitrary bytes with JSON, urlencoded, text, or unknown content types', () => {
    const contentTypeArb = fc.oneof(
      fc.constant('application/json'),
      fc.constant('application/json; charset=utf-8'),
      fc.constant('application/problem+json'),
      fc.constant('application/x-www-form-urlencoded'),
      fc.constant('text/plain'),
      fc.constant('application/octet-stream'),
      fc.string({ maxLength: 64 }),
    );

    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 2048 }),
        contentTypeArb,
        (bytes, ct) => {
          const buf = Buffer.from(bytes);
          expect(() => parseBodyBuffer(buf, ct)).not.toThrow();
        },
      ),
      { seed: SEED, numRuns: 400 },
    );
  });

  it('produces null-prototype objects for arbitrary urlencoded payloads and never pollutes Object.prototype', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 1024 }), (raw) => {
        const out = parseBodyBuffer(
          Buffer.from(raw, 'utf8'),
          'application/x-www-form-urlencoded',
        );
        expect(typeof out).toBe('object');
        expect(out).not.toBeNull();
        expect(Object.getPrototypeOf(out)).toBeNull();
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      }),
      { seed: SEED + 1, numRuns: 300 },
    );
  });

  it('never pollutes Object.prototype on adversarial JSON payloads', () => {
    const keys = fc.constantFrom(
      '__proto__',
      'constructor',
      'prototype',
      'a',
      'b',
    );
    const jsonLike = fc
      .dictionary(keys, fc.oneof(fc.string({ maxLength: 32 }), fc.integer()))
      .map((obj) => JSON.stringify(obj));

    fc.assert(
      fc.property(jsonLike, (payload) => {
        parseBodyBuffer(Buffer.from(payload, 'utf8'), 'application/json');
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      }),
      { seed: SEED + 2, numRuns: 200 },
    );
  });
});
