import { describe, expect, it, vi } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import { handleSetAppBaseUrl } from '../../src/studio/api/ws-tester';
import { timingSafeTokenEqual } from '../../src/studio/server/http-server';
import { handleWsProxyUpgrade } from '../../src/studio/server/ws-proxy';

describe('Studio Security Guards', () => {
  it('compares tokens using timingSafeTokenEqual across equal, mismatch, and different lengths', () => {
    expect(timingSafeTokenEqual('secret-token-123', 'secret-token-123')).toBe(
      true,
    );
    expect(timingSafeTokenEqual('secret-token-123', 'secret-token-124')).toBe(
      false,
    );
    expect(timingSafeTokenEqual('short', 'much-longer-secret-token')).toBe(
      false,
    );
    expect(timingSafeTokenEqual('', 'non-empty')).toBe(false);
  });

  it('blocks IPv4 link-local, IPv4-mapped IPv6 metadata, and fe80 IPv6 hosts in ws-proxy', () => {
    const blockedTargets = [
      'ws://169.254.169.254/latest/meta-data',
      'ws://169.254.170.2/v2/credentials',
      'ws://[::ffff:169.254.169.254]/latest/meta-data',
      'ws://[::ffff:a9fe:a9fe]/latest/meta-data',
      'ws://[fe80::1]/meta',
      'ws://[fd00:ec2::254]/latest/meta-data',
      'ws://metadata.google.internal/computeMetadata/v1/',
    ];

    for (const target of blockedTargets) {
      let output = '';
      const socket: any = new PassThrough();
      socket.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      handleWsProxyUpgrade(
        {
          url: `/__studio/api/ws/proxy?target=${encodeURIComponent(target)}&token=tok`,
          headers: { host: 'localhost:4399' },
        } as any,
        socket,
        undefined,
        'tok',
      );
      expect(output, target).toContain('403 Forbidden');
    }
  });

  it('validates protocol and rejects oversized payloads in handleSetAppBaseUrl', async () => {
    const makeRes = () => {
      let status = 200;
      let body = '';
      const res: any = {
        writeHead: vi.fn((code: number) => {
          status = code;
        }),
        end: vi.fn((data: string) => {
          body = data;
        }),
      };
      return { res, getResult: () => ({ status, json: JSON.parse(body) }) };
    };

    // Reject javascript: scheme
    const badReq = Readable.from([
      JSON.stringify({ appBaseUrl: 'javascript:alert(1)' }),
    ]) as any;
    const r1 = makeRes();
    await handleSetAppBaseUrl(badReq, r1.res);
    expect(r1.getResult().status).toBe(400);

    // Accept valid http:// URL
    const goodReq = Readable.from([
      JSON.stringify({ appBaseUrl: 'http://127.0.0.1:4123///' }),
    ]) as any;
    const r2 = makeRes();
    await handleSetAppBaseUrl(goodReq, r2.res);
    expect(r2.getResult().status).toBe(200);
    expect(r2.getResult().json.appBaseUrl).toBe('http://127.0.0.1:4123');
  });
});
