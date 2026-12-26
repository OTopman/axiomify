import { describe, expect, it, vi } from 'vitest';
import { RedisCacheStore } from '../src/redis';
import type { CacheEntry } from '../src/store';

function entry(): CacheEntry {
  return {
    statusCode: 200,
    body: '{"ok":true}',
    contentType: 'application/json',
    etag: '"e1"',
    varyHeaders: {},
    storedAt: Date.now(),
    freshUntil: Date.now() + 60_000,
    staleUntil: Date.now() + 120_000,
  };
}

describe('RedisCacheStore — SCAN / UNLINK & NX probing', () => {
  it('uses scanIterator + unlink in batches of 100 and flushes remainder', async () => {
    const keys = Array.from({ length: 105 }, (_, i) => `axiomify:cache:k:${i}`);
    const unlinked: string[][] = [];
    const client = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
      del: vi.fn().mockResolvedValue(0),
      keys: vi.fn().mockResolvedValue([]),
      unlink: vi.fn().mockImplementation(async (batch: string[]) => {
        unlinked.push([...batch]);
        return batch.length;
      }),
      scanIterator: vi.fn().mockImplementation(async function* () {
        for (const k of keys) yield k;
        yield 123 as unknown as string; // non-string skipped safely
      }),
    };

    const store = new RedisCacheStore(client as any);
    await store.deleteByPrefix('k:[1]*?');

    expect(client.scanIterator).toHaveBeenCalledWith({
      MATCH: 'axiomify:cache:k:\\[1\\]\\*\\?*',
      COUNT: 100,
    });
    expect(client.keys).not.toHaveBeenCalled();
    expect(client.del).not.toHaveBeenCalled();
    expect(unlinked).toHaveLength(2);
    expect(unlinked[0]).toHaveLength(100);
    expect(unlinked[1]).toHaveLength(5);
  });

  it('uses cursor-based scan returning [cursor, keys] tuples (ioredis style)', async () => {
    const deleted: string[][] = [];
    const scan = vi
      .fn()
      .mockResolvedValueOnce(['42', ['axiomify:cache:a', 'axiomify:cache:b']])
      .mockResolvedValueOnce(['0', ['axiomify:cache:c']]);
    const client = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
      del: vi.fn().mockImplementation(async (ks: string[]) => {
        deleted.push(ks);
        return ks.length;
      }),
      keys: vi.fn().mockResolvedValue([]),
      scan,
    };

    const store = new RedisCacheStore(client as any);
    await store.deleteByPrefix('');

    expect(scan).toHaveBeenCalledTimes(2);
    expect(deleted).toEqual([
      ['axiomify:cache:a', 'axiomify:cache:b'],
      ['axiomify:cache:c'],
    ]);
  });

  it('uses cursor-based scan returning { cursor, keys } objects and breaks on invalid responses', async () => {
    const deleted: string[][] = [];
    const scan = vi
      .fn()
      .mockResolvedValueOnce({ cursor: 1, keys: ['axiomify:cache:x'] })
      .mockResolvedValueOnce({ cursor: 0, keys: [] });
    const client = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
      del: vi.fn().mockImplementation(async (ks: string[]) => {
        deleted.push(ks);
        return ks.length;
      }),
      keys: vi.fn().mockResolvedValue([]),
      scan,
    };

    const store = new RedisCacheStore(client as any);
    await store.deleteByPrefix('x');
    expect(deleted).toEqual([['axiomify:cache:x']]);

    // Unexpected scan return breaks safely without looping forever
    const badScanClient = {
      ...client,
      scan: vi.fn().mockResolvedValue(null),
    };
    const badStore = new RedisCacheStore(badScanClient as any);
    await badStore.deleteByPrefix('y');
    expect(badScanClient.scan).toHaveBeenCalledTimes(1);
  });

  it('probes NX style on unmarked clients for acquireRefreshLock (object & variadic fallback)', async () => {
    const objClient = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
      del: vi.fn().mockResolvedValue(1),
      keys: vi.fn().mockResolvedValue([]),
    };
    const objStore = new RedisCacheStore(objClient as any);
    expect(await objStore.acquireRefreshLock('r1', 15)).toBe(true);
    expect(objClient.set).toHaveBeenCalledWith(
      expect.stringContaining('r1'),
      '1',
      { EX: 15, NX: true },
    );

    const variadicClient = {
      get: vi.fn().mockResolvedValue(null),
      set: vi
        .fn()
        .mockRejectedValueOnce(new Error('ERR syntax error'))
        .mockResolvedValueOnce('OK'),
      del: vi.fn().mockResolvedValue(1),
      keys: vi.fn().mockResolvedValue([]),
    };
    const varStore = new RedisCacheStore(variadicClient as any);
    expect(await varStore.acquireRefreshLock('r2', 20)).toBe(true);
    expect(variadicClient.set).toHaveBeenLastCalledWith(
      expect.stringContaining('r2'),
      '1',
      'EX',
      20,
      'NX',
    );
    await varStore.set('k', entry(), 10);
    expect(variadicClient.set).toHaveBeenLastCalledWith(
      'axiomify:cache:k',
      expect.any(String),
      'EX',
      10,
    );
  });
});
