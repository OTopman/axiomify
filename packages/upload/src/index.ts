import type {
  Axiomify,
  AxiomifyRequest,
  AxiomifyResponse,
  StoredFileRef,
  UploadedFile,
  UploadStorage,
} from '@axiomify/core';
import Busboy from 'busboy';
import { open, unlink } from 'fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'path';
import { Transform } from 'stream';
import {
  DiskUploadStorage,
  MemoryUploadStorage,
  StreamUploadStorage,
  type StreamUploadStorageHandlers,
} from './storage';

export {
  DiskUploadStorage,
  MemoryUploadStorage,
  StreamUploadStorage,
  type StoredFileRef,
  type StreamUploadStorageHandlers,
  type UploadStorage,
};

declare module '@axiomify/core' {
  interface AxiomifyRequest<Body, Query, Params> {
    files?: Record<string, UploadedFile | UploadedFile[]>;
    uploadedFiles: string[];
    cleanup(): Promise<void>;
  }
}

/**
 * Strips path separators and parent-directory segments from a user-supplied
 * filename so it can be safely joined with the upload directory.
 */
function sanitizeFilename(name: string): string {
  const leaf = path.basename(name).replace(/\\/g, '_');
  const cleaned = leaf.replace(/^\.+/, '').replace(/\0/g, '').trim();
  return cleaned || `upload-${Date.now()}`;
}

const SAFE_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'video/mp4': '.mp4',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
};

const DANGEROUS_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.svgz',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.jsx',
  '.tsx',
  '.php',
  '.phtml',
  '.asp',
  '.aspx',
  '.jsp',
  '.sh',
  '.bash',
  '.bat',
  '.cmd',
  '.exe',
  '.dll',
  '.msi',
]);

const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function createGeneratedFilename(
  originalName: string,
  mimeType: string,
): string {
  const safeOriginal = sanitizeFilename(originalName);
  const mimeExt = SAFE_MIME_TO_EXT[mimeType.toLowerCase()];
  if (mimeExt) {
    return `${randomUUID()}${mimeExt}`;
  }
  const origExt = path.extname(safeOriginal).toLowerCase();
  const ext = DANGEROUS_EXTENSIONS.has(origExt) ? '.bin' : origExt || '.bin';
  return `${randomUUID()}${ext}`;
}

const SNIFF_HEAD_BYTES = 65536;

async function readFileHead(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(SNIFF_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function detectMime(buffer: Buffer): string | undefined {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buffer.subarray(0, 6).toString('ascii') === 'GIF87a' ||
    buffer.subarray(0, 6).toString('ascii') === 'GIF89a'
  ) {
    return 'image/gif';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
    (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08)
  ) {
    return 'application/zip';
  }
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    return 'application/gzip';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(4, 8).toString('ascii') === 'ftyp'
  ) {
    return 'video/mp4';
  }

  const asText = buffer.toString('utf8');
  if (isSvgMarkup(asText)) {
    return 'image/svg+xml';
  }

  return undefined;
}

/**
 * Guaranteed O(n) linear SVG prolog/root detector (avoids regex backtracking
 * on repeated XML comments or processing instructions).
 */
function isSvgMarkup(text: string): boolean {
  let i = 0;
  const len = text.length;

  const skipWs = () => {
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 0xfeff) {
        i++;
      } else {
        break;
      }
    }
  };

  while (i < len) {
    skipWs();
    if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end === -1) return false;
      i = end + 3;
      continue;
    }
    if (text.slice(i, i + 9).toUpperCase() === '<!DOCTYPE') {
      const end = text.indexOf('>', i + 9);
      if (end === -1) return false;
      i = end + 1;
      continue;
    }
    break;
  }

  if (text.slice(i, i + 4).toLowerCase() !== '<svg') return false;
  if (i + 4 >= len) return false;
  const next = text.charCodeAt(i + 4);
  return (
    next === 62 || // >
    next === 47 || // /
    next === 32 || // space
    next === 9 || // \t
    next === 10 || // \n
    next === 13 // \r
  );
}

const SNIFFABLE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'application/pdf',
  'application/zip',
  'application/gzip',
  'video/mp4',
]);

function isSniffableAccept(accept: string): boolean {
  const normalized = accept.toLowerCase();
  if (SNIFFABLE_MIME_TYPES.has(normalized)) return true;
  if (!normalized.endsWith('/*')) return false;
  const prefix = normalized.slice(0, -1);
  return Array.from(SNIFFABLE_MIME_TYPES).some((mime) =>
    mime.startsWith(prefix),
  );
}

function mimeMatches(detected: string, accept: string[]): boolean {
  const normalizedDetected = detected.toLowerCase();
  return accept.some((entry) => {
    const normalized = entry.toLowerCase();
    if (normalized.endsWith('/*')) {
      // Scriptable SVG must never be admitted by a generic wildcard (e.g.
      // `image/*`) — it can carry stored XSS. It is accepted only when
      // explicitly listed as `image/svg+xml` (handled by the exact match below).
      if (normalizedDetected === 'image/svg+xml') return false;
      return normalizedDetected.startsWith(normalized.slice(0, -1));
    }
    return normalizedDetected === normalized;
  });
}

function validateHeadBuffer(head: Buffer, accept: string[]): void {
  // Always sniff — never trust the client-declared MIME/Content-Type. Types
  // such as application/octet-stream, text/csv or unknown types would
  // otherwise skip magic-byte inspection and be admitted on attacker input.
  const detected = detectMime(head);

  // Content whose type we can positively detect must be consistent with an
  // accepted type; mismatches (e.g. a script disguised as image/png) reject.
  if (detected) {
    if (!mimeMatches(detected, accept)) {
      throw new Error(
        `File content does not match accepted types: ${accept.join(', ')}`,
      );
    }
    return;
  }

  // Undetectable content: fail closed by default. Only accept it when the
  // route explicitly opts into a non-sniffable accept rule (e.g. text/csv,
  // application/octet-stream). Routes that intend to permit arbitrary/opaque
  // uploads can bypass this check entirely via `validateContent: false`.
  const routeAcceptsNonSniffable = accept.some((entry) => {
    const normalized = entry.toLowerCase();
    if (normalized.endsWith('/*')) return !isSniffableAccept(normalized);
    return !SNIFFABLE_MIME_TYPES.has(normalized);
  });
  if (!routeAcceptsNonSniffable) {
    throw new Error(
      `File content does not match accepted types: ${accept.join(', ')}`,
    );
  }
}

export interface UseUploadOptions {
  /** Automatically delete uploaded files after the handler completes. */
  autoCleanup?: boolean;
  /**
   * Default pluggable storage backend used for fields that do not specify
   * their own `storage` backend. Defaults to `new DiskUploadStorage()`.
   */
  storage?: UploadStorage;
}

/**
 * Validates multipart part MIME headers as a fast pre-check, streams uploads
 * through the configured storage backend (disk, memory, or custom S3/R2/GCS
 * stream), and verifies magic bytes on the first 64 KiB before route handlers run.
 */
export function useUpload(app: Axiomify, options: UseUploadOptions = {}): void {
  const defaultStorage = options.storage ?? new DiskUploadStorage();

  app.addHook(
    'onPreHandler',
    async (req: AxiomifyRequest, _res: AxiomifyResponse, match: any) => {
      const fileSchema = match?.route?.schema?.files;
      /* v8 ignore next -- multipart processing requires real Busboy stream */
      const contentType = req.headers['content-type'] || '';

      if (!fileSchema || !contentType.includes('multipart/form-data')) return;

      const mutableReq = req as any;
      if (!mutableReq.uploadedFiles) {
        mutableReq.uploadedFiles = [];
      }
      const storedEntries: Array<{
        storage: UploadStorage;
        ref: StoredFileRef;
      }> = [];
      const fileWrites: Promise<void>[] = [];
      let cleanedUp = false;

      if (!mutableReq.cleanup) {
        mutableReq.cleanup = async () => {
          cleanedUp = true;
          // Wait for any in-flight storage.put() tasks to settle before
          // draining so late-resolving uploads are never orphaned.
          if (fileWrites.length > 0) {
            await Promise.allSettled([...fileWrites]);
          }
          const tasks: Promise<unknown>[] = [];
          if (storedEntries.length > 0) {
            const entries = storedEntries.splice(0);
            for (const entry of entries) {
              tasks.push(entry.storage.delete(entry.ref).catch(() => {}));
            }
          }
          if (mutableReq.uploadedFiles.length > 0) {
            const paths = mutableReq.uploadedFiles.splice(0);
            for (const p of paths) {
              if (p) tasks.push(unlink(p).catch(() => {}));
            }
          }
          if (tasks.length > 0) {
            await Promise.allSettled(tasks);
          }
        };
      }

      // IncomingMessage emits `aborted` when the client disconnects before
      // completing the request. Fetch-style adapters expose the same signal
      // through AbortSignal. Cleanup is idempotent, so either source is safe.
      const cleanupOnDisconnect = () => {
        void mutableReq.cleanup();
      };
      if (typeof req.stream?.once === 'function') {
        req.stream.once('aborted', cleanupOnDisconnect);
      }
      req.signal?.addEventListener('abort', cleanupOnDisconnect, {
        once: true,
      });

      if (!mutableReq.body) mutableReq.body = Object.create(null);
      mutableReq.files = Object.create(null);

      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const safeResolve = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        const safeReject = (err: unknown) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };

        const totalFileLimit = Object.values(fileSchema).reduce(
          (sum: number, config: any) => sum + (config.maxFiles ?? 1),
          0,
        );
        const maxFileSize = Math.max(
          ...Object.values(fileSchema).map((config: any) => config.maxSize),
        );
        const fileCounts = new Map<string, number>();
        const busboy = Busboy({
          headers: req.headers,
          limits: {
            files: totalFileLimit,
            fileSize: maxFileSize,
            fields: 100,
            fieldSize: 64 * 1024,
          },
        });

        busboy.on('file', (fieldname, file, info) => {
          const writeTask = (async () => {
            let storedRef: StoredFileRef | null = null;
            let activeStorage: UploadStorage = defaultStorage;
            try {
              const config =
                !FORBIDDEN_FIELD_KEYS.has(fieldname) &&
                Object.prototype.hasOwnProperty.call(fileSchema, fieldname)
                  ? fileSchema[fieldname]
                  : undefined;
              if (!config || !mimeMatches(info.mimeType, config.accept)) {
                file.resume();
                throw new Error(
                  `Invalid or unexpected file field "${fieldname}" ` +
                    `(reported MIME: ${info.mimeType})`,
                );
              }

              activeStorage = config.storage ?? defaultStorage;

              const rawFilename = info.filename ?? 'upload';
              const safeOriginal = sanitizeFilename(rawFilename);
              let finalName = safeOriginal;
              if (config.rename) {
                const renamed = await config.rename(
                  safeOriginal,
                  info.mimeType,
                );
                finalName = sanitizeFilename(renamed);
              } else if (!config.preserveOriginalName) {
                finalName = createGeneratedFilename(
                  safeOriginal,
                  info.mimeType,
                );
              }

              const currentCount = (fileCounts.get(fieldname) ?? 0) + 1;
              fileCounts.set(fieldname, currentCount);
              if (currentCount > (config.maxFiles ?? 1)) {
                file.resume();
                throw new Error(
                  `Too many files for field "${fieldname}". Maximum is ${
                    config.maxFiles ?? 1
                  }.`,
                );
              }

              let byteCount = 0;
              const headChunks: Buffer[] = [];
              let headBytes = 0;

              let sourceStream: any = file;
              if (typeof (file as any).pipe === 'function') {
                const guardedStream = new Transform({
                  transform(chunk, _encoding, callback) {
                    const buf = Buffer.isBuffer(chunk)
                      ? chunk
                      : Buffer.from(chunk);
                    byteCount += buf.length;
                    if (byteCount > config.maxSize) {
                      callback(
                        new Error(
                          `File "${fieldname}" exceeds limit of ${config.maxSize} bytes`,
                        ),
                      );
                      return;
                    }
                    if (
                      config.validateContent !== false &&
                      headBytes < SNIFF_HEAD_BYTES
                    ) {
                      const remaining = SNIFF_HEAD_BYTES - headBytes;
                      const slice =
                        buf.length <= remaining
                          ? buf
                          : buf.subarray(0, remaining);
                      headChunks.push(Buffer.from(slice));
                      headBytes += slice.length;
                    }
                    callback(null, buf);
                  },
                });
                file.on('error', (err) => guardedStream.destroy(err));
                file.pipe(guardedStream);
                sourceStream = guardedStream;
              } else {
                file.on('data', (data: Buffer | string) => {
                  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                  byteCount += buf.length;
                  if (byteCount > config.maxSize) {
                    file.destroy?.(
                      new Error(
                        `File "${fieldname}" exceeds limit of ${config.maxSize} bytes`,
                      ),
                    );
                  }
                });
              }

              storedRef = await activeStorage.put(sourceStream, {
                fieldName: fieldname,
                originalName: rawFilename,
                savedName: finalName,
                mimeType: info.mimeType,
                maxSize: config.maxSize,
                autoSaveTo: config.autoSaveTo,
              });

              // If cleanup already ran (e.g. another field/limit rejected or
              // client aborted while put() was in flight), delete immediately
              // so this upload is never left behind.
              if (cleanedUp) {
                const staleRef = storedRef;
                storedRef = null;
                await activeStorage.delete(staleRef).catch(() => {});
                return;
              }

              const entry = { storage: activeStorage, ref: storedRef };
              storedEntries.push(entry);
              if (storedRef.path) {
                mutableReq.uploadedFiles.push(storedRef.path);
              }

              if (config.validateContent !== false) {
                let head: Buffer;
                if (headBytes > 0) {
                  head =
                    headChunks.length === 1
                      ? headChunks[0]
                      : Buffer.concat(headChunks, headBytes);
                } else if (storedRef.path) {
                  head = await readFileHead(storedRef.path);
                } else {
                  head = Buffer.alloc(0);
                }
                validateHeadBuffer(head, config.accept);
              }

              const uploadedFile: UploadedFile = {
                originalName: rawFilename,
                savedName: finalName,
                path: storedRef.path,
                size: storedRef.size || byteCount,
                mimetype: info.mimeType,
                ...(storedRef.buffer !== undefined
                  ? { buffer: storedRef.buffer }
                  : {}),
                ...(storedRef.key !== undefined ? { key: storedRef.key } : {}),
                ...(storedRef.url !== undefined ? { url: storedRef.url } : {}),
                ...(storedRef.etag !== undefined
                  ? { etag: storedRef.etag }
                  : {}),
                ...(storedRef.metadata !== undefined
                  ? { metadata: storedRef.metadata }
                  : {}),
              };

              const existing = mutableReq.files[fieldname] as
                UploadedFile | UploadedFile[] | undefined;
              if (existing === undefined) {
                mutableReq.files[fieldname] = uploadedFile;
              } else if (Array.isArray(existing)) {
                existing.push(uploadedFile);
              } else {
                mutableReq.files[fieldname] = [existing, uploadedFile];
              }
            } catch (err) {
              file.resume();
              if (storedRef) {
                const entryIdx = storedEntries.findIndex(
                  (e) => e.ref === storedRef,
                );
                if (entryIdx !== -1) storedEntries.splice(entryIdx, 1);
                if (storedRef.path) {
                  const idx = mutableReq.uploadedFiles.indexOf(storedRef.path);
                  if (idx !== -1) mutableReq.uploadedFiles.splice(idx, 1);
                }
                await activeStorage.delete(storedRef).catch(() => {});
              }
              safeReject(err);
            }
          })();

          fileWrites.push(writeTask);
        });

        busboy.on('field', (name, val) => {
          if (FORBIDDEN_FIELD_KEYS.has(name)) return;
          mutableReq.body[name] = val;
        });

        busboy.on('finish', async () => {
          try {
            await Promise.all(fileWrites);
          } catch {
            /* already rejected via safeReject */
          }
          safeResolve();
        });

        busboy.on('error', (err) => safeReject(err));
        busboy.on('filesLimit', () =>
          safeReject(new Error('Too many uploaded files')),
        );
        busboy.on('fieldsLimit', () =>
          safeReject(new Error('Too many multipart fields')),
        );
        req.stream.pipe(busboy);
      });
    },
  );

  if (options.autoCleanup) {
    app.addHook('onPostHandler', async (req: AxiomifyRequest) => {
      if (req.cleanup) {
        await req.cleanup();
      }
    });
  }

  app.addHook(
    'onError',
    async (err: any, req: AxiomifyRequest, _res: AxiomifyResponse) => {
      if (req.cleanup) {
        await req.cleanup();
      }
      if (req.files) {
        await Promise.allSettled(
          Object.values(req.files)
            .flatMap((file) => (Array.isArray(file) ? file : [file]))
            .map((file) => unlink(file.path).catch(() => {})),
        );
      }
    },
  );
}
