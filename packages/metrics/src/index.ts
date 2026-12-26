import type {
  Axiomify,
  AxiomifyRequest,
  AxiomifyResponse,
} from '@axiomify/core';
import { createHash, timingSafeEqual } from 'crypto';

export interface MetricsOptions {
  path?: string;
  protect?: (req: AxiomifyRequest) => boolean | Promise<boolean>;
  /**
   * Optional WebSocket manager integration. When provided, the metrics endpoint
   * includes `wsConnections` and `wsRooms` from `WsManager.getStats()`.
   * integration.
   */
  wsManager?: {
    getStats(): { connectedClients: number; rooms: Record<string, number> };
  };
  allowlist?: string[];
  requireToken?: string;
  /**
   * Explicitly allow public metrics in production. Defaults to false.
   */
  allowPublicInProduction?: boolean;
  /**
   * Histogram bucket upper bounds (in seconds) for `http_request_duration_seconds`.
   * Defaults to Prometheus standard HTTP latency buckets:
   * `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]`.
   */
  buckets?: number[];
  /**
   * Maximum distinct HTTP label series retained in memory before aggregating
   * new label combinations under `route="__overflow__"`. Protects against
   * high-cardinality label OOM attacks.
   * @default 5000
   */
  maxSeries?: number;
  /**
   * Maximum distinct WebSocket rooms emitted in `/metrics` before aggregating
   * excess rooms under `room="__overflow__"`.
   * @default 1000
   */
  maxWsRooms?: number;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((nums[0] << 24) >>> 0) + (nums[1] << 16) + (nums[2] << 8) + nums[3];
}

function normalizeIp(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!ip.includes(':')) return null;
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);
  const parts = clean.split('::');
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];

  // Handle embedded trailing IPv4 (e.g. ::ffff:192.0.2.128)
  const expandHextets = (list: string[]): number[] | null => {
    const out: number[] = [];
    for (let i = 0; i < list.length; i++) {
      const seg = list[i];
      if (seg.includes('.') && i === list.length - 1) {
        const v4 = ipv4ToInt(seg);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(seg)) return null;
        out.push(parseInt(seg, 16));
      }
    }
    return out;
  };

  const leftNums = expandHextets(left);
  const rightNums = expandHextets(right);
  if (!leftNums || !rightNums) return null;

  let hextets: number[];
  if (parts.length === 2) {
    const missing = 8 - (leftNums.length + rightNums.length);
    if (missing < 1) return null;
    hextets = [...leftNums, ...new Array(missing).fill(0), ...rightNums];
  } else {
    if (leftNums.length !== 8) return null;
    hextets = leftNums;
  }

  let val = 0n;
  for (const h of hextets) {
    val = (val << 16n) | BigInt(h);
  }
  return val;
}

type IpMatcher = (ip: string) => boolean;

function buildAllowlistMatchers(allowlist: string[]): IpMatcher[] {
  return allowlist.flatMap((entry) => {
    if (!entry.includes('/')) {
      const normalizedEntry = normalizeIp(entry);
      const entryV6 = ipv6ToBigInt(entry);
      return [
        (ip: string) => {
          if (ip === entry || normalizeIp(ip) === normalizedEntry) return true;
          if (entryV6 !== null) {
            const ipV6 = ipv6ToBigInt(ip);
            return ipV6 !== null && ipV6 === entryV6;
          }
          return false;
        },
      ];
    }

    const [cidrIp, bitsRaw] = entry.split('/');
    const bits = Number(bitsRaw);
    const cidrV4 = ipv4ToInt(cidrIp);
    if (cidrV4 !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
      const mask = bits === 0 ? 0 : ~((1 << (32 - bits)) - 1) >>> 0;
      return [
        (ip: string) => {
          const ipInt = ipv4ToInt(normalizeIp(ip));
          return ipInt !== null && (ipInt & mask) === (cidrV4 & mask);
        },
      ];
    }

    const cidrV6 = ipv6ToBigInt(cidrIp);
    if (cidrV6 !== null && Number.isInteger(bits) && bits >= 0 && bits <= 128) {
      const shift = BigInt(128 - bits);
      const fullMask = (1n << 128n) - 1n;
      const mask = bits === 0 ? 0n : (fullMask << shift) & fullMask;
      return [
        (ip: string) => {
          const ipV6 = ipv6ToBigInt(ip);
          return ipV6 !== null && (ipV6 & mask) === (cidrV6 & mask);
        },
      ];
    }

    return [];
  });
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

const UNMATCHED_ROUTE_LABEL = '__unmatched__';
const OVERFLOW_LABEL = '__overflow__';
const DEFAULT_HISTOGRAM_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];
const DEFAULT_MAX_SERIES = 5_000;
const DEFAULT_MAX_WS_ROOMS = 1_000;

interface HistogramEntry {
  buckets: number[];
  sum: number;
  count: number;
}

const tokenMatches = (supplied: string | undefined, expected: string) => {
  if (typeof supplied !== 'string') return false;
  const a = createHash('sha256').update(supplied, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
};

export function useMetrics(app: Axiomify, options: MetricsOptions = {}): void {
  const metricsPath = options.path ?? '/metrics';
  let emittedPublicMetricsWarning = false;

  if (!options.protect && !options.allowlist && !options.requireToken) {
    console.warn(
      '[axiomify/metrics] Warning: /metrics is publicly accessible. Set protect, allowlist, or requireToken in production.',
    );
  }

  const allowlistMatchers = options.allowlist
    ? buildAllowlistMatchers(options.allowlist)
    : null;

  const sortedBuckets = Array.from(
    new Set(
      (options.buckets && options.buckets.length > 0
        ? options.buckets
        : DEFAULT_HISTOGRAM_BUCKETS
      ).filter((b) => Number.isFinite(b) && b > 0),
    ),
  ).sort((a, b) => a - b);

  const maxSeries =
    typeof options.maxSeries === 'number' &&
    Number.isFinite(options.maxSeries) &&
    options.maxSeries >= 1
      ? Math.floor(options.maxSeries)
      : DEFAULT_MAX_SERIES;

  const maxWsRooms =
    typeof options.maxWsRooms === 'number' &&
    Number.isFinite(options.maxWsRooms) &&
    options.maxWsRooms >= 1
      ? Math.floor(options.maxWsRooms)
      : DEFAULT_MAX_WS_ROOMS;

  const stats = {
    requestsTotal: new Map<string, number>(),
    durationTotal: new Map<string, number>(),
    histograms: new Map<string, HistogramEntry>(),
  };

  const makeLabel = (
    method: string,
    routeLabel: string,
    status: number | string,
  ): string =>
    `method="${escapeLabelValue(method)}",` +
    `route="${escapeLabelValue(routeLabel)}",` +
    `status="${escapeLabelValue(String(status))}"`;

  const record = (
    req: AxiomifyRequest,
    status: number | string,
    routeLabel: string,
  ) => {
    if (req.path === metricsPath) return;

    let label = makeLabel(req.method, routeLabel, status);
    if (
      !stats.requestsTotal.has(label) &&
      stats.requestsTotal.size >= maxSeries
    ) {
      label = makeLabel(req.method, OVERFLOW_LABEL, status);
    }

    const durationMs = req.state.startTime
      ? Number(process.hrtime.bigint() - req.state.startTime) / 1_000_000
      : 0;
    const durationSec = durationMs / 1000;

    stats.requestsTotal.set(label, (stats.requestsTotal.get(label) ?? 0) + 1);
    stats.durationTotal.set(
      label,
      (stats.durationTotal.get(label) ?? 0) + durationMs,
    );

    let hist = stats.histograms.get(label);
    if (!hist) {
      hist = {
        buckets: new Array<number>(sortedBuckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      stats.histograms.set(label, hist);
    }
    for (let i = 0; i < sortedBuckets.length; i++) {
      if (durationSec <= sortedBuckets[i]) {
        hist.buckets[i] += 1;
      }
    }
    hist.sum += durationSec;
    hist.count += 1;
  };

  app.addHook('onRequest', (req: AxiomifyRequest) => {
    if (req.state.startTime === undefined) {
      req.state.startTime = process.hrtime.bigint();
    }
  });

  app.addHook(
    'onPreHandler',
    (req: AxiomifyRequest, _res: AxiomifyResponse, match: any) => {
      if (match?.route?.path) {
        req.state.metricsRouteLabel = String(match.route.path);
      }
    },
  );

  app.addHook(
    'onPostHandler',
    (req: AxiomifyRequest, res: AxiomifyResponse, match: any) => {
      const routeLabel: string =
        match?.route?.path ??
        (req.state.metricsRouteLabel as string | undefined) ??
        UNMATCHED_ROUTE_LABEL;
      const status = res.statusCode || 200;
      record(req, status, routeLabel);
    },
  );

  app.addHook('onError', (err: any, req: AxiomifyRequest) => {
    const status =
      typeof err?.statusCode === 'number'
        ? err.statusCode
        : typeof err?.status === 'number'
          ? err.status
          : 500;
    const routeLabel =
      (req.state.metricsRouteLabel as string | undefined) ??
      UNMATCHED_ROUTE_LABEL;
    record(req, status, routeLabel);
  });

  app.route({
    method: 'GET',
    path: metricsPath,
    schema: { openapi: false, summary: 'Prometheus metrics' },
    handler: async (req, res) => {
      if (options.requireToken) {
        const token = req.headers['x-metrics-token'];
        const supplied = Array.isArray(token) ? token[0] : token;
        if (!tokenMatches(supplied, options.requireToken)) {
          return res.status(403).send(null, 'Forbidden');
        }
      }

      if (allowlistMatchers) {
        const ip = req.ip ?? '';
        if (!allowlistMatchers.some((match) => match(ip)))
          return res.status(403).send(null, 'Forbidden');
      }

      if (options.protect) {
        const isAllowed = await options.protect(req);
        if (!isAllowed) {
          return res.status(403).send(null, 'Forbidden');
        }
      } else if (
        process.env.NODE_ENV === 'production' &&
        !options.allowPublicInProduction
      ) {
        if (!emittedPublicMetricsWarning) {
          emittedPublicMetricsWarning = true;
          console.warn(
            '[axiomify/metrics] Denied public metrics request in production.',
          );
        }
        return res.status(403).send(null, 'Forbidden');
      }

      let output =
        '# HELP http_requests_total Total number of HTTP requests.\n';
      output += '# TYPE http_requests_total counter\n';
      for (const [label, count] of stats.requestsTotal.entries()) {
        output += `http_requests_total{${label}} ${count}\n`;
      }

      output +=
        '\n# HELP http_request_duration_ms Total duration of HTTP requests in ms.\n';
      output += '# TYPE http_request_duration_ms counter\n';
      for (const [label, duration] of stats.durationTotal.entries()) {
        output += `http_request_duration_ms{${label}} ${duration.toFixed(3)}\n`;
      }

      output +=
        '\n# HELP http_request_duration_seconds HTTP request duration in seconds.\n';
      output += '# TYPE http_request_duration_seconds histogram\n';
      for (const [label, hist] of stats.histograms.entries()) {
        for (let i = 0; i < sortedBuckets.length; i++) {
          output += `http_request_duration_seconds_bucket{${label},le="${sortedBuckets[i]}"} ${hist.buckets[i]}\n`;
        }
        output += `http_request_duration_seconds_bucket{${label},le="+Inf"} ${hist.count}\n`;
        output += `http_request_duration_seconds_sum{${label}} ${hist.sum.toFixed(6)}\n`;
        output += `http_request_duration_seconds_count{${label}} ${hist.count}\n`;
      }

      if (options.wsManager) {
        const wsStats = options.wsManager.getStats() as any;
        output += '\n# HELP ws_connected_clients WebSocket clients\n';
        output += '# TYPE ws_connected_clients gauge\n';
        output += `ws_connected_clients ${wsStats.connectedClients}\n`;

        if (wsStats.messagesReceived !== undefined) {
          output +=
            '\n# HELP ws_messages_received_total Total WebSocket messages received\n';
          output += '# TYPE ws_messages_received_total counter\n';
          output += `ws_messages_received_total ${wsStats.messagesReceived}\n`;
        }
        if (wsStats.messagesSent !== undefined) {
          output +=
            '\n# HELP ws_messages_sent_total Total WebSocket messages sent\n';
          output += '# TYPE ws_messages_sent_total counter\n';
          output += `ws_messages_sent_total ${wsStats.messagesSent}\n`;
        }

        if (wsStats.rooms) {
          output += '\n# HELP ws_room_clients WebSocket room client count\n';
          output += '# TYPE ws_room_clients gauge\n';
          let emittedRooms = 0;
          let overflowCount = 0;
          let hasOverflow = false;
          for (const [roomName, count] of Object.entries(wsStats.rooms)) {
            if (emittedRooms < maxWsRooms) {
              const safeRoom = escapeLabelValue(roomName);
              output += `ws_room_clients{room="${safeRoom}"} ${count}\n`;
              emittedRooms++;
            } else {
              overflowCount += Number(count) || 0;
              hasOverflow = true;
            }
          }
          if (hasOverflow) {
            output += `ws_room_clients{room="${OVERFLOW_LABEL}"} ${overflowCount}\n`;
          }
        }
      }

      // Do NOT mutate res.headersSent — sendRaw handles response state.
      res.sendRaw(output, 'text/plain; version=0.0.4');
    },
  });
}
