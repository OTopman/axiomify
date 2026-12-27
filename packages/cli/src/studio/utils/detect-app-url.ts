/**
 * Backend Port & URL Auto-Detection for Axiomify Studio.
 *
 * Dynamically discovers the host, port, and base URL where the user's
 * backend API application is running or configured to listen.
 *
 * Checks in order of precedence:
 *   1. Explicit CLI/Studio user option (`--app-url`)
 *   2. Active Axiomify app instance (`app._adapterPort`, `app._port`, `app.server`)
 *   3. Loaded module exports (`exports.adapter.port`, `exports.PORT`, etc.)
 *   4. Runtime environment variables (`PORT`, `APP_PORT`, `SERVER_PORT`, `API_PORT`)
 *   5. Local dotenv files (`.env`, `.env.local`, `.env.development`)
 *   6. Fallback default (port 3000 on localhost)
 */
import fs from 'node:fs';
import path from 'node:path';

export interface DetectAppUrlOptions {
  app?: any;
  loadedExports?: Record<string, any>;
  userUrl?: string;
  cwd?: string;
}

export type DetectedUrlSource =
  | 'cli-option'
  | 'adapter'
  | 'app'
  | 'exports'
  | 'env-var'
  | 'dotenv-file'
  | 'default';

export interface DetectedAppUrlResult {
  url: string;
  port: number;
  host: string;
  protocol: 'http' | 'https';
  source: DetectedUrlSource;
}

function parsePortNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isNaN(value) && value > 0 && value <= 65535) {
      return Math.floor(value);
    }
  } else if (typeof value === 'string') {
    const cleaned = value.trim().replace(/^['"]|['"]$/g, '');
    const num = parseInt(cleaned, 10);
    if (!Number.isNaN(num) && num > 0 && num <= 65535) {
      return num;
    }
  }
  return null;
}

function normalizeHost(rawHost: string | undefined): string {
  if (!rawHost) return 'localhost';
  const trimmed = rawHost.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed || trimmed === '0.0.0.0' || trimmed === '::') {
    return 'localhost';
  }
  return trimmed;
}

function parseDotenvFile(filePath: string): {
  port?: number;
  host?: string;
  https?: boolean;
} {
  try {
    if (!fs.existsSync(filePath)) return {};
    const content = fs.readFileSync(filePath, 'utf-8');

    let port: number | undefined;
    let host: string | undefined;
    let https: boolean | undefined;

    const portMatch = content.match(
      /(?:^|\n)\s*(?:PORT|APP_PORT|SERVER_PORT|API_PORT)\s*=\s*["']?(\d+)["']?/m,
    );
    if (portMatch) {
      const p = parsePortNumber(portMatch[1]);
      if (p !== null) port = p;
    }

    const hostMatch = content.match(
      /(?:^|\n)\s*(?:HOST|APP_HOST)\s*=\s*["']?([^"'\r\n\s]+)["']?/m,
    );
    if (hostMatch) {
      host = normalizeHost(hostMatch[1]);
    }

    const httpsMatch = content.match(
      /(?:^|\n)\s*(?:HTTPS|SSL)\s*=\s*["']?(true|1)["']?/im,
    );
    if (httpsMatch) {
      https = true;
    }

    return { port, host, https };
  } catch {
    return {};
  }
}

export function detectAppBaseUrl(
  options: DetectAppUrlOptions = {},
): DetectedAppUrlResult {
  const cwd = options.cwd || process.cwd();

  // 1. Explicit user CLI option
  if (options.userUrl) {
    try {
      const parsed = new URL(options.userUrl);
      const port = parsed.port
        ? parseInt(parsed.port, 10)
        : parsed.protocol === 'https:'
          ? 443
          : 80;
      return {
        url: options.userUrl.replace(/\/+$/, ''),
        port,
        host: parsed.hostname,
        protocol: parsed.protocol === 'https:' ? 'https' : 'http',
        source: 'cli-option',
      };
    } catch {
      // invalid URL format, proceed to detection
    }
  }

  // 2. Axiomify App instance & Adapter properties
  const app = options.app;
  if (app) {
    const candidatePorts = [
      app._adapterPort,
      app._port,
      app.port,
      app.options?.port,
      app._adapter?.port,
      app._adapter?._port,
      app.server?.address?.()?.port,
      app._server?.address?.()?.port,
    ];

    for (const raw of candidatePorts) {
      const p = parsePortNumber(raw);
      if (p !== null) {
        const host = normalizeHost(process.env.HOST || process.env.APP_HOST);
        const protocol: 'http' | 'https' =
          app._isTls || app._tls || process.env.HTTPS === 'true'
            ? 'https'
            : 'http';
        return {
          url: `${protocol}://${host}:${p}`,
          port: p,
          host,
          protocol,
          source: app._adapterPort ? 'adapter' : 'app',
        };
      }
    }
  }

  // 3. Loaded module exports
  const loadedExports = options.loadedExports;
  if (loadedExports) {
    const candidatePorts = [
      loadedExports.adapter?.port,
      loadedExports.adapter?._port,
      loadedExports.PORT,
      loadedExports.port,
      loadedExports.server?.address?.()?.port,
      loadedExports.server?.port,
    ];

    for (const raw of candidatePorts) {
      const p = parsePortNumber(raw);
      if (p !== null) {
        const host = normalizeHost(process.env.HOST || process.env.APP_HOST);
        const protocol: 'http' | 'https' =
          process.env.HTTPS === 'true' || process.env.SSL === 'true'
            ? 'https'
            : 'http';
        return {
          url: `${protocol}://${host}:${p}`,
          port: p,
          host,
          protocol,
          source: 'exports',
        };
      }
    }
  }

  // 4. Runtime environment variables
  const envPortRaw =
    process.env.PORT ||
    process.env.APP_PORT ||
    process.env.SERVER_PORT ||
    process.env.API_PORT ||
    process.env.BACKEND_PORT;

  if (envPortRaw) {
    const p = parsePortNumber(envPortRaw);
    if (p !== null) {
      const host = normalizeHost(process.env.HOST || process.env.APP_HOST);
      const protocol: 'http' | 'https' =
        process.env.HTTPS === 'true' || process.env.SSL === 'true'
          ? 'https'
          : 'http';
      return {
        url: `${protocol}://${host}:${p}`,
        port: p,
        host,
        protocol,
        source: 'env-var',
      };
    }
  }

  // 5. Check dotenv files in project root
  const dotenvFiles = ['.env', '.env.local', '.env.development', '.env.dev'];
  for (const filename of dotenvFiles) {
    const fullPath = path.resolve(cwd, filename);
    const parsed = parseDotenvFile(fullPath);
    if (parsed.port) {
      const host =
        parsed.host || normalizeHost(process.env.HOST || process.env.APP_HOST);
      const protocol: 'http' | 'https' =
        parsed.https ||
        process.env.HTTPS === 'true' ||
        process.env.SSL === 'true'
          ? 'https'
          : 'http';
      return {
        url: `${protocol}://${host}:${parsed.port}`,
        port: parsed.port,
        host,
        protocol,
        source: 'dotenv-file',
      };
    }
  }

  // 6. Default fallback
  const defaultPort = 3000;
  const defaultHost = normalizeHost(process.env.HOST || process.env.APP_HOST);
  const defaultProtocol: 'http' | 'https' =
    process.env.HTTPS === 'true' ? 'https' : 'http';

  return {
    url: `${defaultProtocol}://${defaultHost}:${defaultPort}`,
    port: defaultPort,
    host: defaultHost,
    protocol: defaultProtocol,
    source: 'default',
  };
}
