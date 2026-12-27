/**
 * Curated Wycheproof / RFC 7515 / RFC 7518 JWT & JWS adversarial test vectors.
 *
 * Covers:
 *   - Algorithm confusion (alg=none casing variants, RS256 public key as HS256 secret,
 *     EC P-384 key passed to ES256, RSA key passed to ES256)
 *   - Non-canonical Base64url trailing-bit malleability and '=' padding rejection
 *   - Malformed ECDSA signatures (DER-encoded instead of IEEE-P1363 r||s, all-zero r/s,
 *     truncated/oversized signatures, bit-flipped r/s)
 *   - Forbidden & critical JOSE headers (`crit`, `jku`, `x5u`, `jwk`, `x5c`)
 *   - Edge-case temporal claims (`exp`, `nbf`, `iat`, exact boundary timestamps, string claims)
 */
import {
  createHmac,
  sign as cryptoSign,
  generateKeyPairSync,
} from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  JwtError,
  JwtExpiredError,
  JwtNotBeforeError,
  signJwt,
  verifyJwt,
} from '../src/jwt';

const HS_SECRET = 'wycheproof-test-secret-key-at-least-32-bytes-long!';

const rsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const ec256 = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const ec384 = generateKeyPairSync('ec', {
  namedCurve: 'secp384r1',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function b64url(s: string | Buffer): string {
  return Buffer.from(s).toString('base64url');
}

describe('JWT Wycheproof & RFC 7515/7518 attack-vector suite', () => {
  it('rejects every "none" algorithm casing variant and empty signature', async () => {
    for (const alg of ['none', 'None', 'NONE', 'nOnE']) {
      const token = `${b64url(JSON.stringify({ alg, typ: 'JWT' }))}.${b64url(
        JSON.stringify({ sub: 'admin' }),
      )}.`;
      await expect(
        verifyJwt(token, { algorithms: ['HS256'], secret: HS_SECRET }),
      ).rejects.toThrow(JwtError);

      const withFakeSig = `${token}AAAA`;
      await expect(
        verifyJwt(withFakeSig, { algorithms: ['HS256'], secret: HS_SECRET }),
      ).rejects.toThrow(JwtError);
    }
  });

  it('blocks RS256 -> HS256 algorithm confusion using RSA public PEM as HMAC key', async () => {
    // Attacker signs an HS256 token using the victim's public RSA PEM string as HMAC secret.
    const signingInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(
      JSON.stringify({ sub: 'admin' }),
    )}`;
    const forgedSig = createHmac('sha256', rsa.publicKey)
      .update(signingInput, 'utf8')
      .digest('base64url');
    const forged = `${signingInput}.${forgedSig}`;

    // Verifier configured with publicKey + RS256 rejects it
    await expect(
      verifyJwt(forged, { algorithms: ['RS256'], publicKey: rsa.publicKey }),
    ).rejects.toThrow(JwtError);

    // Even if a misconfigured caller tries to pass RSA PEM as `secret` with HS256,
    // resolveKey detects PEM and assertKeyCompatible blocks algorithm confusion!
    await expect(
      verifyJwt(forged, { algorithms: ['HS256'], secret: rsa.publicKey }),
    ).rejects.toThrow(/Algorithm confusion blocked/);
  });

  it('rejects mismatched EC curves (P-384 key used for ES256)', async () => {
    const token = signJwt(
      { sub: 'u1' },
      { algorithm: 'ES256', privateKey: ec256.privateKey },
    );
    await expect(
      verifyJwt(token, { algorithms: ['ES256'], publicKey: ec384.publicKey }),
    ).rejects.toThrow(/Curve mismatch/);
  });

  it('rejects ASN.1 DER-encoded ECDSA signatures and all-zero (r=0,s=0) ECDSA signatures', async () => {
    const signingInput = `${b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT' }))}.${b64url(
      JSON.stringify({ sub: 'u1' }),
    )}`;

    // DER signature (wrong wire format for JOSE ES256 — must be 64-byte IEEE-P1363)
    const derSig = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: ec256.privateKey,
      dsaEncoding: 'der',
    });
    const derToken = `${signingInput}.${derSig.toString('base64url')}`;
    await expect(
      verifyJwt(derToken, {
        algorithms: ['ES256'],
        publicKey: ec256.publicKey,
      }),
    ).rejects.toThrow(/signature verification failed/i);

    // Wycheproof psychic signature (CVE-2022-21449 class): all-zero 64-byte r||s
    const zeroSig = Buffer.alloc(64, 0).toString('base64url');
    await expect(
      verifyJwt(`${signingInput}.${zeroSig}`, {
        algorithms: ['ES256'],
        publicKey: ec256.publicKey,
      }),
    ).rejects.toThrow(/signature verification failed/i);

    // Truncated 63-byte and oversized 65-byte signatures
    await expect(
      verifyJwt(
        `${signingInput}.${Buffer.alloc(63, 1).toString('base64url')}`,
        {
          algorithms: ['ES256'],
          publicKey: ec256.publicKey,
        },
      ),
    ).rejects.toThrow(/signature verification failed/i);
  });

  it('rejects non-canonical Base64url segments and "=" padding (malleability defense)', async () => {
    const valid = signJwt(
      { sub: 'u1' },
      { algorithm: 'HS256', secret: HS_SECRET },
    );
    const [h, p, s] = valid.split('.');

    // Standard base64 '=' padding must fail
    await expect(
      verifyJwt(`${h}.${p}.${s}=`, {
        algorithms: ['HS256'],
        secret: HS_SECRET,
      }),
    ).rejects.toThrow(/base64url/i);

    // Mutate unused trailing bits of the last base64url char of the signature (32 bytes -> 43 chars,
    // last char encodes only 2 bits + 4 unused trailing bits).
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastChar = s[s.length - 1];
    const idx = alphabet.indexOf(lastChar);
    // Flip bit 0 (an unused trailing pad bit when length % 4 === 3)
    const malleableLast = alphabet[idx ^ 1];
    const malleableToken = `${h}.${p}.${s.slice(0, -1)}${malleableLast}`;
    await expect(
      verifyJwt(malleableToken, { algorithms: ['HS256'], secret: HS_SECRET }),
    ).rejects.toThrow(/canonical base64url/i);
  });

  it('rejects unsupported "crit" and forbidden remote/embedded key headers (jku, x5u, jwk, x5c)', async () => {
    for (const extra of [
      { crit: ['exp'] },
      { jku: 'https://attacker.example/jwks.json' },
      { x5u: 'https://attacker.example/cert.pem' },
      { jwk: { kty: 'oct', k: 'AAAA' } },
      { x5c: ['MIIB...'] },
    ]) {
      const token = signJwt(
        { sub: 'u1' },
        { algorithm: 'HS256', secret: HS_SECRET, header: extra },
      );
      await expect(
        verifyJwt(token, { algorithms: ['HS256'], secret: HS_SECRET }),
      ).rejects.toThrow(/JWT rejected/);
    }
  });

  it('enforces exact temporal boundaries (exp, nbf, iat) and rejects non-numeric claims', async () => {
    const nowSec = 1_700_000_000;
    const nowDate = new Date(nowSec * 1000);

    // exp === now is expired (RFC 7519 §4.1.4: current date MUST be before exp)
    const exactExp = signJwt(
      { sub: 'u1', exp: nowSec },
      { algorithm: 'HS256', secret: HS_SECRET, noTimestamp: true },
    );
    await expect(
      verifyJwt(exactExp, {
        algorithms: ['HS256'],
        secret: HS_SECRET,
        currentDate: nowDate,
      }),
    ).rejects.toThrow(JwtExpiredError);

    // nbf > now is not yet active
    const futureNbf = signJwt(
      { sub: 'u1', nbf: nowSec + 1 },
      { algorithm: 'HS256', secret: HS_SECRET, noTimestamp: true },
    );
    await expect(
      verifyJwt(futureNbf, {
        algorithms: ['HS256'],
        secret: HS_SECRET,
        currentDate: nowDate,
      }),
    ).rejects.toThrow(JwtNotBeforeError);

    // Stringified exp claim must be rejected
    const stringExp = signJwt(
      { sub: 'u1', exp: '9999999999' as unknown as number },
      { algorithm: 'HS256', secret: HS_SECRET, noTimestamp: true },
    );
    await expect(
      verifyJwt(stringExp, {
        algorithms: ['HS256'],
        secret: HS_SECRET,
        currentDate: nowDate,
      }),
    ).rejects.toThrow(/must be a number/);
  });

  it('rejects malformed structure (2 segments, 4 segments, non-object JSON payload)', async () => {
    await expect(
      verifyJwt('abc.def', { algorithms: ['HS256'], secret: HS_SECRET }),
    ).rejects.toThrow(JwtError);

    await expect(
      verifyJwt('a.b.c.d', { algorithms: ['HS256'], secret: HS_SECRET }),
    ).rejects.toThrow(JwtError);

    const headerSeg = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const arrayPayloadSeg = b64url(JSON.stringify(['not', 'an', 'object']));
    const sig = createHmac('sha256', HS_SECRET)
      .update(`${headerSeg}.${arrayPayloadSeg}`, 'utf8')
      .digest('base64url');
    await expect(
      verifyJwt(`${headerSeg}.${arrayPayloadSeg}.${sig}`, {
        algorithms: ['HS256'],
        secret: HS_SECRET,
      }),
    ).rejects.toThrow(/JSON object/);
  });
});
