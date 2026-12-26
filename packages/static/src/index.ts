import type { Axiomify } from '@axiomify/core';
import * as fs from 'fs';
import * as path from 'path';

export interface StaticOptions {
  prefix: string;
  root: string;
  /**
   * Force download (Content-Disposition: attachment) instead of inline
   * rendering for these extensions. Defaults to forcing download for SVG,
   * HTML, and XML files, which can execute JavaScript when rendered inline.
   */
  forceDownloadExtensions?: string[];
  /**
   * Cache-Control header value for all served files.
   * @default 'public, max-age=86400'
   * @example 'public, max-age=31536000, immutable'  // for content-hashed assets
   * @example 'no-store'                              // for API responses
   * @example 'public, max-age=3600, stale-while-revalidate=86400'
   */
  cacheControl?: string;
  /**
   * Serve `index.html` when a directory path is requested. Default: true.
   */
  serveIndex?: boolean;
  /**
   * Negotiate pre-compressed sibling files (`.br` and `.gz`) on non-Range GET
   * requests according to `Accept-Encoding` (preferring Brotli over gzip).
   * Preserves root symlink containment and original `Content-Type`.
   * @default false
   */
  precompressed?: boolean | { br?: boolean; gzip?: boolean };
}

const MIME_TYPES: Record<string, string> = {
  // Web
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.ts': 'application/typescript',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
  // Fonts
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  // Media
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  // Documents
  '.pdf': 'application/pdf',
  // Data
  '.csv': 'text/csv; charset=utf-8',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  // Archives
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  // WebAssembly
  '.wasm': 'application/wasm',
};

const DEFAULT_FORCE_DOWNLOAD = new Set(['.svg', '.html', '.htm', '.xml']);

interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a `Range` request header per RFC 9110 §14.
 *
 * Returns:
 *   - `ByteRange`        — a single satisfiable range, clamped to the file.
 *   - `'unsatisfiable'`  — a syntactically valid range that cannot be
 *                          satisfied (416 with an unsatisfied-range Content-Range).
 *   - `null`             — malformed, non-`bytes` unit, or multi-range
 *                          (serve the full representation with 200).
 */
function parseRange(
  header: string,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  const match = /^bytes=(.*)$/i.exec(header.trim());
  if (!match) return null;
  const spec = match[1].trim();
  // Multi-range responses require multipart/byteranges framing; serving the
  // full representation with 200 is always a valid fallback (RFC 9110 §15.3.7).
  if (spec.includes(',')) return null;

  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts) return null;
  const [, startStr, endStr] = parts;
  if (startStr === '' && endStr === '') return null;

  // suffix-length form: bytes=-N (final N bytes)
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix < 0) return 'unsatisfiable';
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= size) return 'unsatisfiable';
  let end = size - 1;
  if (endStr !== '') {
    const parsedEnd = Number(endStr);
    if (!Number.isSafeInteger(parsedEnd)) return 'unsatisfiable';
    end = Math.min(parsedEnd, size - 1);
  }
  // last-byte-pos < first-byte-pos is invalid — ignore the header (RFC 9110 §14.1.1).
  if (end < start) return null;
  return { start, end };
}

/**
 * Evaluate `If-Range` (RFC 9110 §13.1.5): the Range header is honored only
 * when the validator still matches the current representation; otherwise the
 * full file is served with 200.
 */
function ifRangeMatches(ifRange: string, etag: string, mtime: Date): boolean {
  const value = ifRange.trim();
  // Entity-tag form (either weak-prefixed or quoted).
  if (value.startsWith('W/') || value.startsWith('"')) {
    return value === etag;
  }
  // HTTP-date form: valid when the file has not been modified since the date.
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  // Last-Modified has one-second precision; truncate mtime for the compare.
  const mtimeSeconds = Math.floor(mtime.getTime() / 1000) * 1000;
  return mtimeSeconds <= parsed;
}

function realpathSafe(target: string): Promise<string> {
  if (typeof fs.promises.realpath === 'function') {
    return fs.promises.realpath(target);
  }
  return Promise.resolve(path.resolve(target));
}

function acceptsEncoding(
  acceptEncodingHeader: string | string[] | undefined,
  encoding: 'br' | 'gzip',
): boolean {
  if (!acceptEncodingHeader) return false;
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : acceptEncodingHeader;
  const parts = raw.split(',');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i].trim().toLowerCase();
    if (!seg) continue;
    const [token, ...params] = seg.split(';').map((s) => s.trim());
    if (token !== encoding) continue;
    let q = 1;
    for (const param of params) {
      if (param.startsWith('q=')) {
        const parsed = Number(param.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    return q > 0;
  }
  return false;
}

interface PrecompressedMatch {
  path: string;
  stat: fs.Stats;
  encoding: 'br' | 'gzip';
  etagSuffix: '-br' | '-gz';
}

async function resolvePrecompressed(
  filePath: string,
  rootReal: string,
  acceptEncodingHeader: string | string[] | undefined,
  brEnabled: boolean,
  gzipEnabled: boolean,
): Promise<PrecompressedMatch | null> {
  if (filePath.endsWith('.br') || filePath.endsWith('.gz')) return null;

  const candidates: Array<{
    ext: '.br' | '.gz';
    encoding: 'br' | 'gzip';
    etagSuffix: '-br' | '-gz';
  }> = [];
  if (brEnabled && acceptsEncoding(acceptEncodingHeader, 'br')) {
    candidates.push({ ext: '.br', encoding: 'br', etagSuffix: '-br' });
  }
  if (gzipEnabled && acceptsEncoding(acceptEncodingHeader, 'gzip')) {
    candidates.push({ ext: '.gz', encoding: 'gzip', etagSuffix: '-gz' });
  }

  for (const cand of candidates) {
    const candidatePath = `${filePath}${cand.ext}`;
    try {
      const candReal = await realpathSafe(candidatePath);
      if (candReal !== rootReal && !candReal.startsWith(rootReal + path.sep)) {
        continue;
      }
      const candStat = await fs.promises.stat(candReal);
      if (candStat.isFile()) {
        return {
          path: candReal,
          stat: candStat,
          encoding: cand.encoding,
          etagSuffix: cand.etagSuffix,
        };
      }
    } catch {
      // Pre-compressed sibling missing or unreadable — try next encoding.
    }
  }
  return null;
}

export function serveStatic(app: Axiomify, options: StaticOptions): void {
  const prefix = options.prefix.startsWith('/')
    ? options.prefix
    : `/${options.prefix}`;
  const routePath = prefix === '/' ? '/*' : `${prefix}/*`;

  const rootResolved = path.resolve(options.root);
  const rootRealPath = realpathSafe(rootResolved);
  const forceDownload = options.forceDownloadExtensions
    ? new Set(options.forceDownloadExtensions.map((e) => e.toLowerCase()))
    : DEFAULT_FORCE_DOWNLOAD;
  const cacheControl = options.cacheControl ?? 'public, max-age=86400';
  const serveIndex = options.serveIndex !== false;
  const precompressedBr =
    options.precompressed === true ||
    (typeof options.precompressed === 'object' &&
      options.precompressed.br !== false);
  const precompressedGzip =
    options.precompressed === true ||
    (typeof options.precompressed === 'object' &&
      options.precompressed.gzip !== false);
  const precompressedEnabled = precompressedBr || precompressedGzip;

  app.route({
    method: 'GET',
    path: routePath,
    handler: async (req, res) => {
      try {
        const rootReal = await rootRealPath;
        const reqPath = String((req.params as any)['*'] || '');
        let decodedPath: string;
        try {
          decodedPath = decodeURIComponent(reqPath);
        } catch {
          return res.status(400).send(null, 'Bad Request');
        }

        if (decodedPath.includes('\0') || path.isAbsolute(decodedPath)) {
          return res.status(403).send(null, 'Forbidden');
        }

        const normalizedPath = path.normalize(decodedPath.replace(/\\/g, '/'));
        if (
          normalizedPath === '..' ||
          normalizedPath.startsWith(`..${path.sep}`) ||
          normalizedPath.includes(`${path.sep}..${path.sep}`)
        ) {
          return res.status(403).send(null, 'Forbidden');
        }

        const absolutePath = path.resolve(rootReal, normalizedPath);
        const realPath = await realpathSafe(absolutePath);

        if (
          realPath !== rootReal &&
          !realPath.startsWith(rootReal + path.sep)
        ) {
          return res.status(403).send(null, 'Forbidden');
        }

        const stat = await fs.promises.stat(realPath);

        // Directory: try serving index.html when serveIndex is enabled
        if (stat.isDirectory()) {
          if (!serveIndex) return res.status(403).send(null, 'Forbidden');
          const indexCandidate = path.join(realPath, 'index.html');
          try {
            const indexReal = await realpathSafe(indexCandidate);
            if (
              indexReal !== rootReal &&
              !indexReal.startsWith(rootReal + path.sep)
            ) {
              return res.status(403).send(null, 'Forbidden');
            }
            const idxStat = await fs.promises.stat(indexReal);
            if (!idxStat.isFile())
              return res.status(404).send(null, 'File not found');
            const idxIno = idxStat.ino ?? 0;
            const idxEtag = `W/"${idxIno.toString(16)}-${idxStat.size.toString(16)}-${idxStat.mtime.getTime().toString(16)}"`;
            res.header('Last-Modified', idxStat.mtime.toUTCString());
            res.header('ETag', idxEtag);
            if (req.headers['if-none-match'] === idxEtag) {
              return res.status(304).sendRaw('');
            }
            res.header('Cache-Control', cacheControl);
            res.header('Content-Length', String(idxStat.size));
            res.header('X-Content-Type-Options', 'nosniff');
            if (forceDownload.has('.html')) {
              res.header(
                'Content-Disposition',
                'attachment; filename="index.html"',
              );
            }
            res.stream(
              fs.createReadStream(indexReal),
              'text/html; charset=utf-8',
            );
          } catch {
            res.status(404).send(null, 'File not found');
          }
          return;
        }

        if (!stat.isFile()) {
          return res.status(404).send(null, 'File not found');
        }

        // Range requests are supported for real files only (RFC 9110 §14).
        res.header('Accept-Ranges', 'bytes');

        const rangeHeader = req.headers['range'];
        const hasRangeHeader =
          typeof rangeHeader === 'string' && rangeHeader.length > 0;

        // Negotiate pre-compressed sibling on non-Range GET requests.
        let servedPath = realPath;
        let servedStat = stat;
        let contentEncoding: 'br' | 'gzip' | null = null;
        let etagSuffix = '';

        if (precompressedEnabled) {
          res.header('Vary', 'Accept-Encoding');
          if (!hasRangeHeader) {
            const match = await resolvePrecompressed(
              realPath,
              rootReal,
              req.headers['accept-encoding'],
              precompressedBr,
              precompressedGzip,
            );
            if (match) {
              servedPath = match.path;
              servedStat = match.stat;
              contentEncoding = match.encoding;
              etagSuffix = match.etagSuffix;
            }
          }
        }

        res.header('Last-Modified', servedStat.mtime.toUTCString());

        const ino = servedStat.ino ?? 0;
        const etag = `W/"${ino.toString(16)}-${servedStat.size.toString(16)}-${servedStat.mtime.getTime().toString(16)}${etagSuffix}"`;
        res.header('ETag', etag);

        // If-None-Match takes precedence over Range (RFC 9110 §13.2.2).
        if (req.headers['if-none-match'] === etag) {
          return res.status(304).sendRaw('');
        }

        // ── Range negotiation ───────────────────────────────────────────────
        let range: ByteRange | null = null;
        if (hasRangeHeader) {
          // If-Range: honor Range only while the validator still matches;
          // a stale validator downgrades to the full 200 representation.
          const ifRange = req.headers['if-range'];
          const applicable =
            typeof ifRange === 'string' && ifRange
              ? ifRangeMatches(ifRange, etag, servedStat.mtime)
              : true;
          if (applicable) {
            const parsed = parseRange(rangeHeader, servedStat.size);
            if (parsed === 'unsatisfiable') {
              res.header('Content-Range', `bytes */${servedStat.size}`);
              return res.status(416).send(null, 'Range Not Satisfiable');
            }
            range = parsed;
          }
        }

        const ext = path.extname(realPath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';

        res.header('Cache-Control', cacheControl);
        if (contentEncoding) {
          res.header('Content-Encoding', contentEncoding);
        }
        if (range) {
          res.status(206);
          res.header(
            'Content-Range',
            `bytes ${range.start}-${range.end}/${servedStat.size}`,
          );
          res.header('Content-Length', String(range.end - range.start + 1));
        } else {
          res.header('Content-Length', String(servedStat.size));
        }
        res.header('X-Content-Type-Options', 'nosniff');

        // Force download for executable content types. SVG and HTML served
        // inline can execute JavaScript via <script> tags or event handlers.
        // attachment + nosniff prevents browsers from rendering them.
        /* v8 ignore next -- force-download path requires .svg/.html test fixtures */
        if (forceDownload.has(ext)) {
          const filename = path.basename(realPath);
          res.header(
            'Content-Disposition',
            `attachment; filename="${filename.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
          );
        }

        const stream = range
          ? fs.createReadStream(servedPath, {
              start: range.start,
              end: range.end,
            })
          : fs.createReadStream(servedPath);
        res.stream(stream, contentType);
      } catch (err: any) {
        if (
          err.code === 'ENOENT' ||
          err.code === 'ENOTDIR' ||
          err.code === 'ENAMETOOLONG'
        ) {
          res.status(404).send(null, 'File not found');
        } else {
          res.status(500).send(null, 'Internal Server Error');
        }
      }
    },
  });
}
