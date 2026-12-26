import type {
  StoredFileRef,
  UploadStorage,
  UploadStorageFileMeta,
} from '@axiomify/core';
import { createWriteStream } from 'fs';
import { mkdir, unlink } from 'fs/promises';
import path from 'path';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';

export type { StoredFileRef, UploadStorage, UploadStorageFileMeta };

/**
 * Default local filesystem upload storage backend.
 * Creates the target directory atomically, enforces root containment, writes
 * using `flags: 'wx'` (never overwrites existing files or follows pre-existing
 * symlinks), and removes the file via `unlink()` on cleanup/error.
 */
export class DiskUploadStorage implements UploadStorage {
  constructor(private readonly defaultDir?: string) {}

  public async put(
    fileStream: Readable,
    meta: UploadStorageFileMeta,
  ): Promise<StoredFileRef> {
    const targetDir = meta.autoSaveTo ?? this.defaultDir;
    if (!targetDir) {
      throw new Error(
        `[@axiomify/upload] DiskUploadStorage requires "autoSaveTo" on field "${meta.fieldName}" or a default directory.`,
      );
    }

    await mkdir(targetDir, { recursive: true });

    const savePath = path.join(targetDir, meta.savedName);
    const rootResolved = path.resolve(targetDir);
    const savePathResolved = path.resolve(savePath);
    if (
      !savePathResolved.startsWith(rootResolved + path.sep) &&
      savePathResolved !== rootResolved
    ) {
      throw new Error(
        `Refusing to write "${meta.savedName}" outside of "${targetDir}"`,
      );
    }

    let size = 0;
    fileStream.on('data', (chunk: Buffer | string) => {
      size += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    });

    try {
      await pipeline(fileStream, createWriteStream(savePath, { flags: 'wx' }));
    } catch (err) {
      await unlink(savePath).catch(() => {});
      throw err;
    }

    return { path: savePath, size };
  }

  public async delete(ref: StoredFileRef): Promise<void> {
    if (ref.path) {
      await unlink(ref.path).catch(() => {});
    }
  }
}

/**
 * In-memory upload storage backend. Buffers each uploaded file up to
 * `meta.maxSize` into `uploadedFile.buffer`. Ideal for small payloads (avatars,
 * CSV imports) or serverless/edge runtimes with read-only filesystems.
 */
export class MemoryUploadStorage implements UploadStorage {
  public async put(
    fileStream: Readable,
    meta: UploadStorageFileMeta,
  ): Promise<StoredFileRef> {
    const chunks: Buffer[] = [];
    let total = 0;

    for await (const rawChunk of fileStream) {
      const buf = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk as string);
      total += buf.length;
      if (total > meta.maxSize) {
        throw new Error(
          `File "${meta.fieldName}" exceeds limit of ${meta.maxSize} bytes`,
        );
      }
      chunks.push(buf);
    }

    const buffer =
      chunks.length === 0
        ? Buffer.alloc(0)
        : chunks.length === 1
          ? chunks[0]
          : Buffer.concat(chunks, total);

    return {
      path: '',
      size: buffer.length,
      buffer,
    };
  }

  public async delete(ref: StoredFileRef): Promise<void> {
    ref.buffer = undefined;
  }
}

export interface StreamUploadStorageHandlers {
  /**
   * Consume `fileStream` directly into your object store (e.g. AWS S3
   * `@aws-sdk/lib-storage` `Upload`, Cloudflare R2, or GCS writable stream)
   * and return a reference containing at least `key` or `path`.
   */
  put(
    fileStream: Readable,
    meta: UploadStorageFileMeta,
  ): Promise<
    Omit<StoredFileRef, 'path' | 'size'> & { path?: string; size?: number }
  >;
  /**
   * Optional cleanup handler invoked if content validation fails or the
   * request errors/aborts after upload.
   */
  delete?: (ref: StoredFileRef) => Promise<void>;
}

/**
 * Streaming callback adapter for cloud object storage (S3, R2, GCS, Azure Blob).
 * Streams chunks directly to your remote sink without writing to local disk,
 * while `@axiomify/upload` still enforces per-field `maxSize` and magic-byte
 * content validation on the first 64 KiB and invokes `delete()` on failure.
 */
export class StreamUploadStorage implements UploadStorage {
  constructor(private readonly handlers: StreamUploadStorageHandlers) {
    if (!handlers || typeof handlers.put !== 'function') {
      throw new Error(
        '[@axiomify/upload] StreamUploadStorage requires a put(fileStream, meta) handler.',
      );
    }
  }

  public async put(
    fileStream: Readable,
    meta: UploadStorageFileMeta,
  ): Promise<StoredFileRef> {
    let counted = 0;
    fileStream.on('data', (chunk: Buffer | string) => {
      counted += Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(chunk);
    });
    const result = await this.handlers.put(fileStream, meta);
    return {
      ...result,
      path: result.path ?? result.key ?? '',
      size: result.size ?? counted,
    };
  }

  public async delete(ref: StoredFileRef): Promise<void> {
    if (this.handlers.delete) {
      await this.handlers.delete(ref);
    }
  }
}
