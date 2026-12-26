import { Axiomify } from '@axiomify/core';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  MemoryUploadStorage,
  StreamUploadStorage,
  useUpload,
} from '../src/index';

const PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function buildMultipart(
  boundary: string,
  fieldName: string,
  filename: string,
  contentType: string,
  payload: Buffer,
): Buffer {
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return Buffer.concat([head, payload, tail]);
}

async function dispatchMultipart(
  app: Axiomify,
  path: string,
  body: Buffer,
  boundary: string,
) {
  let statusCode = 200;
  let sentData: unknown;
  let sentMessage: string | undefined;
  let headersSent = false;

  const req: any = {
    id: 'up-1',
    method: 'POST',
    url: path,
    path,
    ip: '127.0.0.1',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.length),
    },
    body: undefined,
    query: {},
    params: {},
    state: {},
    raw: {},
    stream: Readable.from([body]),
  };
  const res: any = {
    status(c: number) {
      statusCode = c;
      return res;
    },
    header: () => res,
    getHeader: () => undefined,
    removeHeader: () => res,
    send(data: unknown, message?: string) {
      headersSent = true;
      sentData = data;
      sentMessage = message;
    },
    sendRaw: () => {
      headersSent = true;
    },
    stream: () => {},
    capabilities: { sse: false, streaming: false },
    get statusCode() {
      return statusCode;
    },
    get headersSent() {
      return headersSent;
    },
    raw: {},
  };

  await app.handle(req, res);
  return { statusCode, data: sentData, message: sentMessage, req };
}

describe('@axiomify/upload — pluggable storage backends', () => {
  it('stores valid uploads in memory via MemoryUploadStorage and enforces magic-byte sniffing', async () => {
    const app = new Axiomify();
    useUpload(app, { storage: new MemoryUploadStorage() });

    app.route({
      method: 'POST',
      path: '/avatar',
      schema: {
        files: {
          avatar: {
            maxSize: 1024,
            accept: ['image/png'],
          },
        },
      },
      handler: (req, res) => {
        const file = req.files.avatar;
        res.send({
          size: file.size,
          hasBuffer: Buffer.isBuffer(file.buffer),
          firstByte: file.buffer?.[0],
        });
      },
    });

    const boundary = '----AxiomifyMemBoundary';
    const goodBody = buildMultipart(
      boundary,
      'avatar',
      'pic.png',
      'image/png',
      PNG_MAGIC,
    );
    const ok = await dispatchMultipart(app, '/avatar', goodBody, boundary);
    expect(ok.statusCode).toBe(200);
    expect(ok.data).toEqual({
      size: PNG_MAGIC.length,
      hasBuffer: true,
      firstByte: 0x89,
    });

    // Disguised script masquerading as image/png must be rejected
    const fakeBody = buildMultipart(
      boundary,
      'avatar',
      'evil.png',
      'image/png',
      Buffer.from('<script>alert(1)</script>'),
    );
    const bad = await dispatchMultipart(app, '/avatar', fakeBody, boundary);
    expect(bad.statusCode).toBe(500);
    expect(bad.message).toContain('does not match accepted types');
  });

  it('streams directly to StreamUploadStorage (S3/R2/GCS pattern) and deletes on validation failure or handler error', async () => {
    const bucket = new Map<string, Buffer>();
    const deletedKeys: string[] = [];

    const s3Storage = new StreamUploadStorage({
      async put(fileStream, meta) {
        const chunks: Buffer[] = [];
        for await (const chunk of fileStream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const buf = Buffer.concat(chunks);
        const key = `uploads/${meta.savedName}`;
        bucket.set(key, buf);
        return {
          key,
          url: `https://cdn.example.com/${key}`,
          etag: '"etag-1"',
          size: buf.length,
        };
      },
      delete: vi.fn(async (ref) => {
        if (ref.key) {
          bucket.delete(ref.key);
          deletedKeys.push(ref.key);
        }
      }),
    });

    const app = new Axiomify();
    useUpload(app);

    app.route({
      method: 'POST',
      path: '/cloud',
      schema: {
        files: {
          doc: {
            maxSize: 4096,
            accept: ['image/png'],
            storage: s3Storage,
          },
        },
      },
      handler: (req, res) => {
        const file = req.files.doc;
        res.send({ key: file.key, url: file.url, etag: file.etag });
      },
    });

    app.route({
      method: 'POST',
      path: '/cloud-fail',
      schema: {
        files: {
          doc: {
            maxSize: 4096,
            accept: ['image/png'],
            storage: s3Storage,
          },
        },
      },
      handler: () => {
        throw new Error('downstream DB failed');
      },
    });

    const boundary = '----AxiomifyStreamBoundary';
    const okBody = buildMultipart(
      boundary,
      'doc',
      'photo.png',
      'image/png',
      PNG_MAGIC,
    );
    const okRes = await dispatchMultipart(app, '/cloud', okBody, boundary);
    expect(okRes.statusCode).toBe(200);
    expect((okRes.data as any).key).toMatch(/^uploads\/.+\.png$/);
    expect((okRes.data as any).url).toMatch(
      /^https:\/\/cdn\.example\.com\/uploads\//,
    );
    expect((okRes.data as any).etag).toBe('"etag-1"');
    expect(bucket.size).toBe(1);

    // Invalid content triggers storage.delete() immediately
    const badBody = buildMultipart(
      boundary,
      'doc',
      'spoof.png',
      'image/png',
      Buffer.from('not-a-png'),
    );
    const badRes = await dispatchMultipart(app, '/cloud', badBody, boundary);
    expect(badRes.statusCode).toBe(500);
    expect(deletedKeys.length).toBe(1);
    expect(bucket.size).toBe(1);

    // Handler failure after valid upload triggers onError cleanup -> storage.delete()
    const errRes = await dispatchMultipart(
      app,
      '/cloud-fail',
      okBody,
      boundary,
    );
    expect(errRes.statusCode).toBe(500);
    expect(deletedKeys.length).toBe(2);
    expect(bucket.size).toBe(1);
  });
});
