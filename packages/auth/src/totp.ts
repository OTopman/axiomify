import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP = new Map<string, number>();
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  BASE32_LOOKUP.set(BASE32_ALPHABET[i], i);
}

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

export interface TotpOptions {
  /** Time step in seconds (RFC 6238 §4). @default 30 */
  step?: number;
  /** Number of OTP digits (6..8). @default 6 */
  digits?: number;
  /** HMAC algorithm. @default 'SHA1' */
  algorithm?: TotpAlgorithm;
  /** Override current timestamp in milliseconds (defaults to `Date.now()`). */
  timestamp?: number;
}

export interface VerifyTotpOptions extends TotpOptions {
  /**
   * Number of ± time steps allowed for clock drift.
   * `window: 1` accepts `t - step`, `t`, and `t + step`.
   * @default 1
   */
  window?: number;
  /**
   * Optional synchronous replay-guard callback. Invoked with the matched
   * time-step counter and normalized code; return `false` to reject replayed
   * codes (and record the counter when returning `true`).
   */
  onMatch?: (counter: number, code: string) => boolean;
}

export interface VerifyTotpAsyncOptions extends TotpOptions {
  /** Number of ± time steps allowed for clock drift. @default 1 */
  window?: number;
  /**
   * Optional async replay-guard callback (e.g. Redis `SET NX EX` on
   * `totp:<userId>:<counter>`). Return `false` to reject a replayed code.
   */
  onMatch?: (counter: number, code: string) => boolean | Promise<boolean>;
}

export interface OtpAuthUriOptions {
  secret: string;
  issuer: string;
  accountName: string;
  algorithm?: TotpAlgorithm;
  digits?: number;
  period?: number;
}

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return out;
}

function base32Decode(input: string): Buffer {
  const cleaned = input.replace(/[\s=-]+/g, '').toUpperCase();
  if (!cleaned) {
    throw new Error('[axiomify/auth] TOTP secret must not be empty.');
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_LOOKUP.get(cleaned[i]);
    if (idx === undefined) {
      throw new Error(
        `[axiomify/auth] Invalid Base32 character "${cleaned[i]}" in TOTP secret.`,
      );
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function toNodeHashAlgorithm(alg: TotpAlgorithm): 'sha1' | 'sha256' | 'sha512' {
  switch (alg) {
    case 'SHA1':
      return 'sha1';
    case 'SHA256':
      return 'sha256';
    case 'SHA512':
      return 'sha512';
    default:
      throw new Error(
        `[axiomify/auth] Unsupported TOTP algorithm: ${String(alg)}`,
      );
  }
}

function validateDigits(digits: number): number {
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new Error(
      '[axiomify/auth] TOTP digits must be an integer between 6 and 8.',
    );
  }
  return digits;
}

function validateStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) {
    throw new Error('[axiomify/auth] TOTP step must be a positive number.');
  }
  return step;
}

function hotp(
  secretBytes: Buffer,
  counter: bigint,
  digits: number,
  algorithm: TotpAlgorithm,
): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  const digest = createHmac(toNodeHashAlgorithm(algorithm), secretBytes)
    .update(counterBuf)
    .digest();

  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

/**
 * Generate a cryptographically random Base32-encoded TOTP secret.
 * Defaults to 20 bytes (160 bits per RFC 4226 §4); minimum 16 bytes.
 */
export function generateTotpSecret(byteLength = 20): string {
  if (!Number.isInteger(byteLength) || byteLength < 16) {
    throw new Error(
      '[axiomify/auth] TOTP secret byteLength must be an integer >= 16 (128 bits).',
    );
  }
  return base32Encode(randomBytes(byteLength));
}

/**
 * Build a standard `otpauth://totp/...` provisioning URI compatible with
 * Google Authenticator, 1Password, Authy, and Apple Passwords.
 */
export function buildOtpAuthUri(options: OtpAuthUriOptions): string {
  const algorithm = options.algorithm ?? 'SHA1';
  const digits = validateDigits(options.digits ?? 6);
  const period = validateStep(options.period ?? 30);
  // Validate secret is valid Base32
  base32Decode(options.secret);

  const label = `${encodeURIComponent(options.issuer)}:${encodeURIComponent(options.accountName)}`;
  const params = new URLSearchParams({
    secret: options.secret.replace(/[\s=-]+/g, '').toUpperCase(),
    issuer: options.issuer,
    algorithm,
    digits: String(digits),
    period: String(period),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * Compute an RFC 6238 / RFC 4226 TOTP code for the given Base32 secret.
 */
export function generateTotp(
  secret: string,
  options: TotpOptions = {},
): string {
  const step = validateStep(options.step ?? 30);
  const digits = validateDigits(options.digits ?? 6);
  const algorithm = options.algorithm ?? 'SHA1';
  const timestamp = options.timestamp ?? Date.now();
  const counter = BigInt(Math.floor(timestamp / 1000 / step));
  return hotp(base32Decode(secret), counter, digits, algorithm);
}

function findMatchingCounter(
  secret: string,
  code: string,
  options: TotpOptions & { window?: number },
): { counter: number; normalizedCode: string } | null {
  if (typeof code !== 'string') return null;
  const digits = validateDigits(options.digits ?? 6);
  const normalized = code.replace(/\s+/g, '');
  if (normalized.length !== digits || !/^\d+$/.test(normalized)) {
    return null;
  }

  const step = validateStep(options.step ?? 30);
  const algorithm = options.algorithm ?? 'SHA1';
  const window = options.window ?? 1;
  if (!Number.isInteger(window) || window < 0 || window > 10) {
    throw new Error(
      '[axiomify/auth] TOTP verification window must be an integer in [0, 10].',
    );
  }

  const secretBytes = base32Decode(secret);
  const baseCounter = Math.floor(
    (options.timestamp ?? Date.now()) / 1000 / step,
  );
  const suppliedBuf = Buffer.from(normalized, 'utf8');

  let matchedCounter: number | null = null;
  // Evaluate the entire window without short-circuiting to minimize timing leakage.
  for (let delta = -window; delta <= window; delta++) {
    const candidateCounter = baseCounter + delta;
    if (candidateCounter < 0) continue;
    const expected = hotp(
      secretBytes,
      BigInt(candidateCounter),
      digits,
      algorithm,
    );
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      expectedBuf.length === suppliedBuf.length &&
      timingSafeEqual(expectedBuf, suppliedBuf) &&
      matchedCounter === null
    ) {
      matchedCounter = candidateCounter;
    }
  }

  return matchedCounter === null
    ? null
    : { counter: matchedCounter, normalizedCode: normalized };
}

/**
 * Synchronously verifies an RFC 6238 TOTP code in constant time across
 * `[-window, +window]` time steps.
 */
export function verifyTotp(
  secret: string,
  code: string,
  options: VerifyTotpOptions = {},
): boolean {
  const matched = findMatchingCounter(secret, code, options);
  if (!matched) return false;
  if (options.onMatch) {
    return options.onMatch(matched.counter, matched.normalizedCode) === true;
  }
  return true;
}

/**
 * Async variant of {@link verifyTotp} supporting distributed replay-guard
 * stores (e.g., Redis `SET NX EX` on `(userId, counter)`).
 */
export async function verifyTotpAsync(
  secret: string,
  code: string,
  options: VerifyTotpAsyncOptions = {},
): Promise<boolean> {
  const matched = findMatchingCounter(secret, code, options);
  if (!matched) return false;
  if (options.onMatch) {
    return (
      (await options.onMatch(matched.counter, matched.normalizedCode)) === true
    );
  }
  return true;
}
