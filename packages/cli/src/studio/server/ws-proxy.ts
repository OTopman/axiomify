import type { IncomingMessage } from 'node:http';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { URL } from 'node:url';
import {
  isAllowedLocalOrigin,
  isLoopbackHost,
  timingSafeTokenEqual,
} from './http-server';

const HEADER_CRLF_PATTERN = /[\r\n\0]/;
const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'connection',
  'upgrade',
  'content-length',
  'transfer-encoding',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-authenticate',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
]);

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata',
]);

function isBlockedMetadataHost(rawHostname: string): boolean {
  let host = rawHostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx);
  }
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (host.startsWith('169.254.')) return true;
  if (host.startsWith('fe80:')) return true;
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (mapped.startsWith('169.254.') || mapped.startsWith('a9fe:')) {
      return true;
    }
  }
  return false;
}

/**
 * Handles incoming WebSocket upgrade requests to the Studio WebSocket proxy.
 *
 * Allows browser-based WebSocket testers to transmit arbitrary HTTP handshake
 * headers (Authorization, Platform, cookies, custom headers) by routing the
 * connection through the local Studio CLI server.
 */
export function handleWsProxyUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head?: Buffer,
  expectedToken?: string,
): void {
  try {
    if (!isLoopbackHost(req.headers.host)) {
      socket.write(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nForbidden: invalid Host header',
      );
      socket.destroy();
      return;
    }

    if (
      req.headers.origin !== undefined &&
      !isAllowedLocalOrigin(req.headers.origin)
    ) {
      socket.write(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nForbidden: invalid Origin',
      );
      socket.destroy();
      return;
    }

    const parsedUrl = new URL(
      req.url ?? '/',
      `http://${req.headers.host ?? 'localhost'}`,
    );

    if (expectedToken) {
      const authHeader = req.headers['authorization'];
      const bearer = authHeader?.startsWith('Bearer ')
        ? authHeader.substring(7)
        : '';
      const token = bearer || parsedUrl.searchParams.get('token') || '';
      if (!timingSafeTokenEqual(token, expectedToken)) {
        socket.write(
          'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nUnauthorized',
        );
        socket.destroy();
        return;
      }
    }

    const target = parsedUrl.searchParams.get('target');
    if (!target) {
      socket.write(
        'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nMissing target parameter',
      );
      socket.destroy();
      return;
    }

    let targetUrl: URL;
    try {
      let cleanTarget = target.trim();
      if (cleanTarget.startsWith('ws://')) {
        cleanTarget = 'http://' + cleanTarget.slice(5);
      } else if (cleanTarget.startsWith('wss://')) {
        cleanTarget = 'https://' + cleanTarget.slice(6);
      }
      targetUrl = new URL(cleanTarget);
      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        throw new Error('Unsupported protocol');
      }
      if (isBlockedMetadataHost(targetUrl.hostname)) {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nBlocked target host',
        );
        socket.destroy();
        return;
      }
    } catch {
      socket.write(
        'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nInvalid target URL',
      );
      socket.destroy();
      return;
    }

    let customHeaders: Record<string, string> = {};
    const rawHeaders = parsedUrl.searchParams.get('headers');
    if (rawHeaders) {
      try {
        customHeaders = JSON.parse(rawHeaders);
      } catch {
        // Ignore parse error; customHeaders remains empty
      }
    }

    const isSecure =
      targetUrl.protocol === 'https:' || target.trim().startsWith('wss://');
    const requestModule = isSecure ? https : http;

    const outboundHeaders: Record<string, string | string[]> = {};

    // 1. Normalize custom headers case-insensitively and strip CR/LF & hop-by-hop headers
    if (customHeaders && typeof customHeaders === 'object') {
      for (const [k, v] of Object.entries(customHeaders)) {
        if (typeof v !== 'string') continue;
        const lower = k.trim().toLowerCase();
        if (!lower || HOP_BY_HOP_HEADERS.has(lower)) continue;
        if (HEADER_CRLF_PATTERN.test(k) || HEADER_CRLF_PATTERN.test(v))
          continue;
        outboundHeaders[lower] = v;
      }
    }

    // 2. Set RFC 6455 required upgrade headers
    outboundHeaders['host'] = targetUrl.host;
    outboundHeaders['upgrade'] = 'websocket';
    outboundHeaders['connection'] = 'Upgrade';

    if (req.headers['sec-websocket-key']) {
      outboundHeaders['sec-websocket-key'] = req.headers['sec-websocket-key'];
    }
    if (req.headers['sec-websocket-version']) {
      outboundHeaders['sec-websocket-version'] =
        req.headers['sec-websocket-version'];
    }
    if (req.headers['sec-websocket-protocol']) {
      outboundHeaders['sec-websocket-protocol'] =
        req.headers['sec-websocket-protocol'];
    }
    if (req.headers['sec-websocket-extensions']) {
      outboundHeaders['sec-websocket-extensions'] =
        req.headers['sec-websocket-extensions'];
    }

    const targetReq = requestModule.request({
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isSecure ? 443 : 80),
      path: `${targetUrl.pathname || '/'}${targetUrl.search}`,
      method: 'GET',
      headers: outboundHeaders,
      timeout: 15000,
    });

    targetReq.on('upgrade', (targetRes, targetSocket, targetHead) => {
      const responseLines = [
        `HTTP/1.1 101 ${targetRes.statusMessage || 'Switching Protocols'}`,
      ];
      for (const [key, value] of Object.entries(targetRes.headers)) {
        if (Array.isArray(value)) {
          for (const v of value) responseLines.push(`${key}: ${v}`);
        } else if (value !== undefined) {
          responseLines.push(`${key}: ${value}`);
        }
      }
      responseLines.push('\r\n');
      socket.write(responseLines.join('\r\n'));

      if (head && head.length > 0) {
        targetSocket.write(head);
      }
      if (targetHead && targetHead.length > 0) {
        socket.write(targetHead);
      }

      socket.pipe(targetSocket);
      targetSocket.pipe(socket);

      socket.on('error', () => targetSocket.destroy());
      targetSocket.on('error', () => socket.destroy());
      socket.on('close', () => targetSocket.destroy());
      targetSocket.on('close', () => socket.destroy());
    });

    targetReq.on('response', (targetRes) => {
      targetRes.resume();
      if (!socket.destroyed) {
        const status = targetRes.statusCode ?? 502;
        socket.write(
          `HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nUpstream target did not upgrade to WebSocket (status ${status})`,
        );
        socket.destroy();
      }
    });

    targetReq.on('error', (err) => {
      if (!socket.destroyed) {
        socket.write(
          `HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nWebSocket proxy error: ${err.message}`,
        );
        socket.destroy();
      }
    });

    targetReq.end();
  } catch (err: any) {
    if (!socket.destroyed) {
      socket.write(
        `HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${err?.message || 'WebSocket Proxy Internal Error'}`,
      );
      socket.destroy();
    }
  }
}
