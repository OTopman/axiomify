import http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { handleWsProxyUpgrade } from '../../src/studio/server/ws-proxy';

describe('Studio WebSocket Proxy', () => {
  it('returns 400 when target parameter is missing', () => {
    let output = '';
    const socket = new PassThrough();
    socket.on('data', (chunk) => {
      output += chunk.toString();
    });

    const req = {
      url: '/__studio/api/ws/proxy',
      headers: { host: 'localhost:4399' },
    } as any;

    handleWsProxyUpgrade(req, socket);

    expect(output).toContain('HTTP/1.1 400 Bad Request');
    expect(output).toContain('Missing target parameter');
  });

  it('returns 400 when target parameter is invalid', () => {
    let output = '';
    const socket = new PassThrough();
    socket.on('data', (chunk) => {
      output += chunk.toString();
    });

    const req = {
      url: '/__studio/api/ws/proxy?target=not-a-valid-url-://///',
      headers: { host: 'localhost:4399' },
    } as any;

    handleWsProxyUpgrade(req, socket);

    expect(output).toContain('HTTP/1.1 400 Bad Request');
  });

  it('proxies WebSocket upgrade to target with custom headers and RFC 6455 headers', async () => {
    let capturedHeaders: Record<string, string | string[]> = {};

    // Start a mock target HTTP server that handles WebSocket upgrades
    const targetServer = http.createServer();
    targetServer.on('upgrade', (req, targetSocket) => {
      capturedHeaders = req.headers;
      targetSocket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n',
      );
    });

    await new Promise<void>((resolve) => {
      targetServer.listen(0, '127.0.0.1', () => resolve());
    });

    const port = (targetServer.address() as any).port;

    const clientSocket = new PassThrough();
    let clientOutput = '';
    clientSocket.on('data', (chunk) => {
      clientOutput += chunk.toString();
    });

    const customHeaders = {
      Platform: 'web',
      Authorization: 'Bearer test-jwt-token',
      'X-Custom-Tenant': 'tenant-123',
    };

    const targetUrl = `ws://127.0.0.1:${port}/ws/chat`;
    const req = {
      url: `/__studio/api/ws/proxy?target=${encodeURIComponent(targetUrl)}&headers=${encodeURIComponent(JSON.stringify(customHeaders))}`,
      headers: {
        host: 'localhost:4399',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-version': '13',
      },
    } as any;

    handleWsProxyUpgrade(req, clientSocket);

    // Wait for the upgrade handshake to complete
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(clientOutput).toContain('HTTP/1.1 101 Switching Protocols');
    expect(capturedHeaders['platform']).toBe('web');
    expect(capturedHeaders['authorization']).toBe('Bearer test-jwt-token');
    expect(capturedHeaders['x-custom-tenant']).toBe('tenant-123');
    expect(capturedHeaders['upgrade']).toBe('websocket');
    expect(capturedHeaders['connection']).toBe('Upgrade');

    targetServer.close();
  });

  it('enforces studio token, blocks metadata IPs, and rejects cross-site origins', () => {
    let output1 = '';
    const s1: any = {
      destroyed: false,
      write: (d: string) => {
        output1 += d;
      },
      destroy: () => {
        s1.destroyed = true;
      },
    };
    handleWsProxyUpgrade(
      {
        url: '/__studio/api/ws/proxy?target=ws://127.0.0.1:9000/ws',
        headers: { host: 'localhost:4399' },
      } as any,
      s1,
      undefined,
      'expected-token',
    );
    expect(output1).toContain('401 Unauthorized');

    let output2 = '';
    const s2: any = {
      destroyed: false,
      write: (d: string) => {
        output2 += d;
      },
      destroy: () => {
        s2.destroyed = true;
      },
    };
    handleWsProxyUpgrade(
      {
        url: '/__studio/api/ws/proxy?target=ws://169.254.169.254/latest/meta-data&token=expected-token',
        headers: { host: 'localhost:4399' },
      } as any,
      s2,
      undefined,
      'expected-token',
    );
    expect(output2).toContain('403 Forbidden');

    let output3 = '';
    const s3: any = {
      destroyed: false,
      write: (d: string) => {
        output3 += d;
      },
      destroy: () => {
        s3.destroyed = true;
      },
    };
    handleWsProxyUpgrade(
      {
        url: '/__studio/api/ws/proxy?target=ws://127.0.0.1:9000/ws&token=expected-token',
        headers: {
          host: 'localhost:4399',
          origin: 'https://evil.example.com',
        },
      } as any,
      s3,
      undefined,
      'expected-token',
    );
    expect(output3).toContain('403 Forbidden');
  });
});
