import { describe, expect, it, vi } from 'vitest';
import { RedisJobStorage, SQLJobStorage } from '../src/storage';
import type { Job } from '../src/types';

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    queue: 'default',
    name: 'send-email',
    payload: { to: 'a@b.com' },
    status: 'pending',
    priority: 1,
    runAt: Date.now() - 1000,
    attempts: 0,
    maxAttempts: 3,
    ...overrides,
  };
}

describe('SQLJobStorage dialects & client adapters', () => {
  it('auto-detects SQLite via prepare() and runs SELECT/RETURNING vs mutations', async () => {
    const calls: Array<{ sql: string; mode: 'all' | 'run'; params: any[] }> =
      [];
    const sqliteClient = {
      prepare: vi.fn((sql: string) => ({
        reader: /^\s*SELECT/i.test(sql),
        all: (...params: any[]) => {
          calls.push({ sql, mode: 'all', params });
          if (sql.includes('COUNT(*)')) return [{ cnt: 2 }];
          return [];
        },
        run: (...params: any[]) => {
          calls.push({ sql, mode: 'run', params });
          return { changes: 1 };
        },
      })),
    };

    const storage = new SQLJobStorage(sqliteClient);
    await storage.save(makeJob());
    const purgedAll = await storage.purge();
    const purgedOld = await storage.purge(60_000);

    expect(purgedAll).toBe(2);
    expect(purgedOld).toBe(2);
    expect(calls.some((c) => c.sql.includes('?') && c.mode === 'run')).toBe(
      true,
    );
    expect(calls.some((c) => c.sql.includes('"runAt" <= ?'))).toBe(true);
  });

  it('auto-detects MySQL via constructor name and unwraps [rows, fields] for query() and execute()', async () => {
    class MysqlPool {
      query = vi.fn(async (sql: string) => {
        if (sql.includes('COUNT(*)')) return [[{ cnt: 3 }], []];
        if (sql.includes('SELECT id')) return [[], []];
        return [{ affectedRows: 1 }, undefined];
      });
    }
    const mysqlStorage = new SQLJobStorage(new MysqlPool());
    await mysqlStorage.save(makeJob());
    expect(await mysqlStorage.purge(5000)).toBe(3);

    class MysqlExecuteClient {
      execute = vi.fn(async (sql: string) => {
        if (sql.includes('COUNT(*)')) return [[{ cnt: 4 }], []];
        return [{ affectedRows: 1 }, undefined];
      });
    }
    const execStorage = new SQLJobStorage(new MysqlExecuteClient(), {
      dialect: 'mysql',
    });
    expect(await execStorage.purge()).toBe(4);
    expect(
      (execStorage as any).client.execute.mock.calls.some((c: any[]) =>
        String(c[0]).includes('DELETE FROM axiomify_jobs'),
      ),
    ).toBe(true);
  });

  it('handles array results on postgres execute() and rejects unsupported clients', async () => {
    const pgExecClient = {
      execute: vi.fn(async (sql: string) =>
        sql.includes('COUNT(*)') ? [{ cnt: 5 }] : [],
      ),
    };
    const storage = new SQLJobStorage(pgExecClient, { dialect: 'postgres' });
    expect(await storage.purge(1000)).toBe(5);
    expect(pgExecClient.execute.mock.calls[0][0]).toContain('$1');

    const bad = new SQLJobStorage({});
    await expect(bad.purge()).rejects.toThrow(/Unsupported database client/);
  });
});

describe('RedisJobStorage scanIterator / scan / zadd fallback edges', () => {
  it('supports scanIterator cleanup, scan tuple/object/invalid break, and zadd object fallback', async () => {
    const deleted: string[] = [];
    const zaddCalls: any[][] = [];
    const client = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
      del: vi.fn().mockImplementation(async (k: string) => {
        deleted.push(k);
      }),
      sadd: vi.fn().mockResolvedValue(1),
      srem: vi.fn().mockResolvedValue(1),
      smembers: vi.fn().mockResolvedValue([]),
      zadd: vi.fn().mockImplementation(async (...args: any[]) => {
        zaddCalls.push(args);
        if (args.length === 3) throw new Error('node-redis v4 expects object');
        return 1;
      }),
      zrem: vi.fn().mockResolvedValue(1),
      zrangebyscore: vi.fn().mockResolvedValue([]),
      mget: vi.fn().mockResolvedValue([]),
      scanIterator: vi.fn().mockImplementation(async function* () {
        yield 'axiomify:jobs:k1';
        yield 42;
      }),
    };

    const store = new RedisJobStorage(client);
    await store.save(makeJob());
    expect(zaddCalls.length).toBeGreaterThanOrEqual(2);
    await (store as any).scanAndDelete('axiomify:jobs:*');
    expect(deleted).toEqual(['axiomify:jobs:k1']);

    // scan returning object { cursor, keys } and invalid null break
    const del2: string[] = [];
    const objScanClient = {
      ...client,
      scanIterator: undefined,
      del: vi.fn().mockImplementation(async (k: string) => del2.push(k)),
      scan: vi
        .fn()
        .mockResolvedValueOnce({ cursor: 1, keys: ['kA'] })
        .mockResolvedValueOnce(null),
    };
    const store2 = new RedisJobStorage(objScanClient);
    await (store2 as any).scanAndDelete('axiomify:jobs:*');
    expect(del2).toEqual(['kA']);

    // scan throwing error exits gracefully
    const errScanClient = {
      ...client,
      scanIterator: undefined,
      scan: vi.fn().mockRejectedValue(new Error('scan err')),
    };
    await (new RedisJobStorage(errScanClient) as any).scanAndDelete('p:*');
  });

  it('purges completed/failed jobs in RedisJobStorage while skipping pending, missing, and corrupt entries', async () => {
    const removedKeys: string[] = [];
    const sremCalls: Array<[string, string]> = [];
    const oldJob = makeJob({
      id: 'j-done',
      status: 'completed',
      runAt: Date.now() - 10_000,
    });
    const pendingJob = makeJob({ id: 'j-pend', status: 'pending' });
    const purgeClient = {
      smembers: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(['j-missing', 'j-corrupt', 'j-done', 'j-pend']),
      mget: vi
        .fn()
        .mockResolvedValueOnce([
          null,
          '{bad-json',
          JSON.stringify(oldJob),
          JSON.stringify(pendingJob),
        ]),
      del: vi.fn().mockImplementation(async (k: string) => removedKeys.push(k)),
      srem: vi
        .fn()
        .mockImplementation(async (k: string, m: string) =>
          sremCalls.push([k, m]),
        ),
    };

    const store = new RedisJobStorage(purgeClient);
    expect(await store.purge()).toBe(0);
    expect(await store.purge(5_000)).toBe(1);
    expect(removedKeys).toEqual(['axiomify:job:j-done']);
    expect(sremCalls).toContainEqual(['axiomify:jobs:all', 'j-missing']);
    expect(sremCalls).toContainEqual(['axiomify:jobs:all', 'j-done']);
    expect(sremCalls).toContainEqual(['axiomify:queue:default:jobs', 'j-done']);
  });
});
