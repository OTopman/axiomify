import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';

export interface PasswordHashOptions {
  /**
   * scrypt CPU/memory cost parameter `N` (must be a power of 2, 2^10..2^20).
   * @default 32768 (2^15, OWASP recommended minimum for r=8, p=1)
   */
  cost?: number;
  /** scrypt block size `r` (1..32). @default 8 */
  blockSize?: number;
  /** scrypt parallelization `p` (1..16). @default 1 */
  parallelization?: number;
  /** Derived key length in bytes (16..128). @default 32 */
  keyLength?: number;
  /** Random salt length in bytes (16..64). @default 16 */
  saltLength?: number;
}

const DEFAULT_COST = 32_768; // 2^15
const DEFAULT_BLOCK_SIZE = 8;
const DEFAULT_PARALLELIZATION = 1;
const DEFAULT_KEY_LENGTH = 32;
const DEFAULT_SALT_LENGTH = 16;

const MIN_LN = 10; // N = 1024
const MAX_LN = 20; // N = 1_048_576
const MAX_BLOCK_SIZE = 32;
const MAX_PARALLELIZATION = 16;
const MIN_KEY_LENGTH = 16;
const MAX_KEY_LENGTH = 128;

interface ResolvedScryptParams {
  ln: number;
  cost: number;
  r: number;
  p: number;
  keyLength: number;
  saltLength: number;
}

function resolveParams(
  options: PasswordHashOptions = {},
): ResolvedScryptParams {
  const cost = options.cost ?? DEFAULT_COST;
  const r = options.blockSize ?? DEFAULT_BLOCK_SIZE;
  const p = options.parallelization ?? DEFAULT_PARALLELIZATION;
  const keyLength = options.keyLength ?? DEFAULT_KEY_LENGTH;
  const saltLength = options.saltLength ?? DEFAULT_SALT_LENGTH;

  if (!Number.isInteger(cost) || cost < 1 || (cost & (cost - 1)) !== 0) {
    throw new Error(
      '[axiomify/auth] scrypt cost (N) must be a positive power of two.',
    );
  }
  const ln = Math.round(Math.log2(cost));
  if (ln < MIN_LN || ln > MAX_LN) {
    throw new Error(
      `[axiomify/auth] scrypt cost (N) must be between 2^${MIN_LN} and 2^${MAX_LN}.`,
    );
  }
  if (!Number.isInteger(r) || r < 1 || r > MAX_BLOCK_SIZE) {
    throw new Error(
      `[axiomify/auth] scrypt blockSize (r) must be an integer in [1, ${MAX_BLOCK_SIZE}].`,
    );
  }
  if (!Number.isInteger(p) || p < 1 || p > MAX_PARALLELIZATION) {
    throw new Error(
      `[axiomify/auth] scrypt parallelization (p) must be an integer in [1, ${MAX_PARALLELIZATION}].`,
    );
  }
  if (
    !Number.isInteger(keyLength) ||
    keyLength < MIN_KEY_LENGTH ||
    keyLength > MAX_KEY_LENGTH
  ) {
    throw new Error(
      `[axiomify/auth] scrypt keyLength must be an integer in [${MIN_KEY_LENGTH}, ${MAX_KEY_LENGTH}].`,
    );
  }
  if (!Number.isInteger(saltLength) || saltLength < 16 || saltLength > 64) {
    throw new Error(
      '[axiomify/auth] scrypt saltLength must be an integer in [16, 64].',
    );
  }

  return { ln, cost, r, p, keyLength, saltLength };
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keyLength: number,
  cost: number,
  r: number,
  p: number,
): Promise<Buffer> {
  // OpenSSL requires maxmem > 128 * N * r. Default 32 MiB fails at N=32768, r=8
  // (exact boundary 33,554,432 bytes), so size maxmem safely to 256 * N * r.
  const maxmem = Math.max(64 * 1024 * 1024, 256 * cost * r);
  return new Promise((resolve, reject) => {
    scryptCb(
      password,
      salt,
      keyLength,
      { N: cost, r, p, maxmem },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      },
    );
  });
}

function toUnpaddedBase64(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '');
}

function fromBase64(encoded: string): Buffer | null {
  if (!encoded || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) return null;
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const buf = Buffer.from(normalized, 'base64');
  return buf.length > 0 ? buf : null;
}

interface ParsedPhcHash {
  ln: number;
  cost: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

function parsePhcScrypt(encodedHash: string): ParsedPhcHash | null {
  if (typeof encodedHash !== 'string') return null;
  // Format: $scrypt$ln=<ln>,r=<r>,p=<p>$<saltB64>$<hashB64>
  const parts = encodedHash.split('$');
  if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'scrypt') {
    return null;
  }

  const paramPairs = parts[2].split(',');
  let ln = NaN;
  let r = NaN;
  let p = NaN;
  for (const pair of paramPairs) {
    const [k, v] = pair.split('=');
    const num = Number(v);
    if (!Number.isInteger(num)) return null;
    if (k === 'ln') ln = num;
    else if (k === 'r') r = num;
    else if (k === 'p') p = num;
    else return null;
  }

  if (
    !Number.isInteger(ln) ||
    ln < MIN_LN ||
    ln > MAX_LN ||
    !Number.isInteger(r) ||
    r < 1 ||
    r > MAX_BLOCK_SIZE ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > MAX_PARALLELIZATION
  ) {
    return null;
  }

  const salt = fromBase64(parts[3]);
  const hash = fromBase64(parts[4]);
  if (
    !salt ||
    !hash ||
    salt.length < 8 ||
    hash.length < MIN_KEY_LENGTH ||
    hash.length > MAX_KEY_LENGTH
  ) {
    return null;
  }

  return { ln, cost: 1 << ln, r, p, salt, hash };
}

/**
 * Hashes a password asynchronously using Node's native `crypto.scrypt`
 * (libuv threadpool — never blocks the event loop) and encodes it as a PHC
 * string: `$scrypt$ln=15,r=8,p=1$<salt>$<hash>`.
 */
export async function hashPassword(
  password: string,
  options: PasswordHashOptions = {},
): Promise<string> {
  if (typeof password !== 'string') {
    throw new Error('[axiomify/auth] Password must be a string.');
  }
  const params = resolveParams(options);
  const salt = randomBytes(params.saltLength);
  const derived = await scryptAsync(
    password,
    salt,
    params.keyLength,
    params.cost,
    params.r,
    params.p,
  );
  return `$scrypt$ln=${params.ln},r=${params.r},p=${params.p}$${toUnpaddedBase64(salt)}$${toUnpaddedBase64(derived)}`;
}

/**
 * Verifies a plaintext password against a PHC-encoded `$scrypt$...` hash
 * using constant-time comparison (`crypto.timingSafeEqual`). Returns `false`
 * for any malformed hash rather than throwing.
 */
export async function verifyPassword(
  password: string,
  encodedHash: string,
): Promise<boolean> {
  if (typeof password !== 'string' || typeof encodedHash !== 'string') {
    return false;
  }
  const parsed = parsePhcScrypt(encodedHash);
  if (!parsed) return false;

  const derived = await scryptAsync(
    password,
    parsed.salt,
    parsed.hash.length,
    parsed.cost,
    parsed.r,
    parsed.p,
  );
  return (
    derived.length === parsed.hash.length &&
    timingSafeEqual(derived, parsed.hash)
  );
}

/**
 * Returns `true` when `encodedHash` is malformed or was hashed with weaker /
 * different parameters than `options` (signalling the app to re-hash on login).
 */
export function needsRehash(
  encodedHash: string,
  options: PasswordHashOptions = {},
): boolean {
  const parsed = parsePhcScrypt(encodedHash);
  if (!parsed) return true;
  const target = resolveParams(options);
  return (
    parsed.ln !== target.ln ||
    parsed.r !== target.r ||
    parsed.p !== target.p ||
    parsed.hash.length !== target.keyLength ||
    parsed.salt.length !== target.saltLength
  );
}
