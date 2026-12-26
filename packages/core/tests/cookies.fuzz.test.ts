/**
 * Deterministic property-based fuzz tests for `@axiomify/core` cookie
 * parsing, serialization, and HMAC signing/unsigning.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  parseCookieHeader,
  serializeCookie,
  signCookieValue,
  unsignCookieValue,
} from '../src/cookies';

const SEED = 20261226;
const SECRET = 'cookie-fuzz-secret-at-least-32-bytes-long!!';

const tokenChar = fc.constantFrom(
  ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'.split(
    '',
  ),
);
const validCookieName = fc
  .array(tokenChar, { minLength: 1, maxLength: 24 })
  .map((a) => a.join(''));

describe('@axiomify/core cookies — deterministic property-based fuzz', () => {
  it('parseCookieHeader never throws and always returns a null-prototype string map', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2048 }), (header) => {
        const parsed = parseCookieHeader(header);
        expect(Object.getPrototypeOf(parsed)).toBeNull();
        for (const [k, v] of Object.entries(parsed)) {
          expect(typeof k).toBe('string');
          expect(typeof v).toBe('string');
        }
      }),
      { seed: SEED, numRuns: 400 },
    );
  });

  it('serializeCookie output never contains CR, LF, or NUL bytes and round-trips through parseCookieHeader', () => {
    fc.assert(
      fc.property(
        validCookieName,
        fc.string({ maxLength: 128 }),
        (name, value) => {
          const line = serializeCookie(name, value, {
            httpOnly: true,
            sameSite: 'lax',
          });
          expect(/[\r\n\0]/.test(line)).toBe(false);

          const cookiePair = line.split(';')[0];
          const parsed = parseCookieHeader(cookiePair);
          expect(parsed[name]).toBe(value);
        },
      ),
      { seed: SEED + 1, numRuns: 300 },
    );
  });

  it('signCookieValue / unsignCookieValue round-trips valid values and rejects single-char tampering', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 128 }), (value) => {
        const signed = signCookieValue(value, SECRET);
        expect(unsignCookieValue(signed, SECRET)).toEqual({
          valid: true,
          value,
        });

        // Mutating the signature segment must fail verification
        const last = signed[signed.length - 1];
        const flipped = last === 'A' ? 'B' : 'A';
        const tampered = signed.slice(0, -1) + flipped;
        expect(unsignCookieValue(tampered, SECRET).valid).toBe(false);
      }),
      { seed: SEED + 2, numRuns: 250 },
    );
  });
});
