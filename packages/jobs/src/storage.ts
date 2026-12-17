export interface Job {
  id: string;
  queue: string;
  name: string;
  payload: any;
  status: 'pending' | 'running' | 'completed' | 'failed';
  priority: number;
  runAt: number; // epoch ms
  attempts: number;
  maxAttempts: number;
  error?: string;
  /** @deprecated Use lockExpiresAt instead. Timestamp (epoch ms) when the lock expires. */
  lockedAt?: number;
  lockExpiresAt?: number;
  traceContext?: Record<string, string>;
}

export interface JobStorage {
  save(job: Job): Promise<void>;
  acquireNext(queue: string, lockDurationMs: number): Promise<Job | null>;
  complete(id: string): Promise<void>;
  fail(id: string, error: string, retryInMs?: number): Promise<void>;
  getJobs(queue?: string): Promise<Job[]>;
  clear(): Promise<void>;
  /** Purge completed/failed jobs. Optional — not all adapters need to implement it. */
  purge?(olderThanMs?: number): Promise<number>;
  /** Acquire distributed cron lock. Optional — fallback to local in-process lock when not present. */
  acquireCronLock?(key: string, ttlMs: number): Promise<boolean>;
}

/**
 * 1. Memory Storage Adapter (for testing and local dev)
 */
export class MemoryJobStorage implements JobStorage {
  private jobs = new Map<string, Job>();

  public async save(job: Job): Promise<void> {
    this.jobs.set(job.id, { ...job });
  }

  public async acquireNext(
    queue: string,
    lockDurationMs: number,
  ): Promise<Job | null> {
    const now = Date.now();
    const candidates = Array.from(this.jobs.values())
      .filter(
        (j) => j.queue === queue && j.status === 'pending' && j.runAt <= now,
      )
      .sort((a, b) => b.priority - a.priority); // higher priority first

    const job = candidates[0];
    if (!job) return null;

    job.status = 'running';
    job.lockExpiresAt = now + lockDurationMs;
    job.lockedAt = job.lockExpiresAt;
    this.jobs.set(job.id, job);
    return { ...job };
  }

  public async complete(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (job) {
      job.status = 'completed';
      this.jobs.set(id, job);
    }
  }

  public async fail(
    id: string,
    error: string,
    retryInMs?: number,
  ): Promise<void> {
    const job = this.jobs.get(id);
    if (job) {
      job.attempts += 1;
      job.error = error;
      if (job.attempts < job.maxAttempts && retryInMs !== undefined) {
        job.status = 'pending';
        job.runAt = Date.now() + retryInMs;
      } else {
        job.status = 'failed';
      }
      this.jobs.set(id, job);
    }
  }

  public async getJobs(queue?: string): Promise<Job[]> {
    const list = Array.from(this.jobs.values());
    if (queue) return list.filter((j) => j.queue === queue);
    return list;
  }

  public async clear(): Promise<void> {
    this.jobs.clear();
  }

  /**
   * Purge completed/failed jobs older than `olderThanMs` milliseconds.
   * If `olderThanMs` is not provided, purges all completed/failed jobs.
   * Returns the number of jobs removed.
   */
  public async purge(olderThanMs?: number): Promise<number> {
    const now = Date.now();
    let removed = 0;
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'completed' || job.status === 'failed') {
        if (olderThanMs === undefined || now - job.runAt >= olderThanMs) {
          this.jobs.delete(id);
          removed++;
        }
      }
    }
    return removed;
  }
}

export type SqlDialectName = 'postgres' | 'mysql' | 'sqlite';

export interface SQLJobStorageOptions {
  /** SQL dialect. Defaults to `'postgres'` unless auto-detected from client. */
  dialect?: SqlDialectName;
}

interface SqlDialect {
  readonly name: SqlDialectName;
  param(index1Based: number): string;
  q(ident: string): string;
}

const DIALECTS: Record<SqlDialectName, SqlDialect> = {
  postgres: {
    name: 'postgres',
    param: (i) => `$${i}`,
    q: (ident) => `"${ident}"`,
  },
  mysql: {
    name: 'mysql',
    param: () => `?`,
    q: (ident) => `\`${ident}\``,
  },
  sqlite: {
    name: 'sqlite',
    param: () => `?`,
    q: (ident) => `"${ident}"`,
  },
};

function detectSqlDialect(client: any): SqlDialectName {
  const ctorName = String(client?.constructor?.name ?? '').toLowerCase();
  if (ctorName.includes('sqlite') || typeof client?.prepare === 'function') {
    return 'sqlite';
  }
  if (ctorName.includes('mysql')) {
    return 'mysql';
  }
  return 'postgres';
}

/**
 * 2. SQL Database Storage Adapter (PostgreSQL, MySQL, and SQLite)
 *
 * Expected table schema:
 * ```sql
 * CREATE TABLE axiomify_jobs (
 *   id            TEXT PRIMARY KEY,
 *   queue         TEXT NOT NULL,
 *   name          TEXT NOT NULL,
 *   payload       TEXT,
 *   status        TEXT NOT NULL DEFAULT 'pending',
 *   priority      INTEGER NOT NULL DEFAULT 0,
 *   "runAt"       BIGINT NOT NULL,
 *   attempts      INTEGER NOT NULL DEFAULT 0,
 *   "maxAttempts" INTEGER NOT NULL DEFAULT 3,
 *   error         TEXT,
 *   "lockedAt"    BIGINT,
 *   "traceContext" TEXT
 * );
 * ```
 */
export class SQLJobStorage implements JobStorage {
  private readonly dialect: SqlDialect;

  constructor(
    private client: any,
    options: SQLJobStorageOptions = {},
  ) {
    if (!client) {
      throw new Error(
        '[Axiomify Jobs] SQL client database instance is required.',
      );
    }
    const dialectName = options.dialect ?? detectSqlDialect(client);
    this.dialect = DIALECTS[dialectName];
  }

  private async executeQuery(sql: string, params: any[] = []): Promise<any[]> {
    // 1. Prisma detection
    if (typeof this.client.$queryRawUnsafe === 'function') {
      return this.client.$queryRawUnsafe(sql, ...params);
    }
    // 2. better-sqlite3-style synchronous prepare()
    if (typeof this.client.prepare === 'function') {
      const stmt = this.client.prepare(sql);
      if (stmt.reader || /^\s*SELECT\b|\bRETURNING\b/i.test(sql)) {
        return stmt.all(...params);
      }
      stmt.run(...params);
      return [];
    }
    // 3. Drizzle client or raw PG/MySQL driver detection
    if (typeof this.client.query === 'function') {
      const res = await this.client.query(sql, params);
      if (Array.isArray(res)) {
        if (this.dialect.name === 'mysql') {
          // mysql2 returns [rows, fields] for SELECT and [ResultSetHeader, undefined] for mutations
          return Array.isArray(res[0]) ? res[0] : [];
        }
        return res;
      }
      return res?.rows || [];
    }
    // 4. Simple execution fallback
    if (typeof this.client.execute === 'function') {
      const res = await this.client.execute(sql, params);
      if (Array.isArray(res)) {
        if (this.dialect.name === 'mysql') {
          return Array.isArray(res[0]) ? res[0] : [];
        }
        return res;
      }
      return res?.rows || [];
    }
    throw new Error(
      '[Axiomify Jobs] Unsupported database client interface. Make sure it supports .query(), .execute(), .prepare() or .$queryRawUnsafe()',
    );
  }

  public async save(job: Job): Promise<void> {
    const d = this.dialect;
    const lockedVal = job.lockExpiresAt ?? job.lockedAt ?? null;
    const checkSql = `SELECT id FROM axiomify_jobs WHERE id = ${d.param(1)} LIMIT 1`;
    const existing = await this.executeQuery(checkSql, [job.id]);

    if (existing && existing.length > 0) {
      const updateSql = `
        UPDATE axiomify_jobs 
        SET status = ${d.param(1)}, priority = ${d.param(2)}, ${d.q('runAt')} = ${d.param(3)}, attempts = ${d.param(4)}, ${d.q('maxAttempts')} = ${d.param(5)}, error = ${d.param(6)}, ${d.q('lockedAt')} = ${d.param(7)}, queue = ${d.param(8)}
        WHERE id = ${d.param(9)}
      `;
      await this.executeQuery(updateSql, [
        job.status,
        job.priority,
        job.runAt,
        job.attempts,
        job.maxAttempts,
        job.error || null,
        lockedVal,
        job.queue,
        job.id,
      ]);
    } else {
      const traceContextStr = job.traceContext
        ? JSON.stringify(job.traceContext)
        : null;

      const insertSql = `
        INSERT INTO axiomify_jobs (id, queue, name, payload, status, priority, ${d.q('runAt')}, attempts, ${d.q('maxAttempts')}, error, ${d.q('lockedAt')}, ${d.q('traceContext')})
        VALUES (${d.param(1)}, ${d.param(2)}, ${d.param(3)}, ${d.param(4)}, ${d.param(5)}, ${d.param(6)}, ${d.param(7)}, ${d.param(8)}, ${d.param(9)}, ${d.param(10)}, ${d.param(11)}, ${d.param(12)})
      `;
      await this.executeQuery(insertSql, [
        job.id,
        job.queue,
        job.name,
        JSON.stringify(job.payload),
        job.status,
        job.priority,
        job.runAt,
        job.attempts,
        job.maxAttempts,
        job.error || null,
        lockedVal,
        traceContextStr,
      ]);
    }
  }

  /**
   * Atomically acquires the next pending job using dialect-appropriate locking.
   */
  public async acquireNext(
    queue: string,
    lockDurationMs: number,
  ): Promise<Job | null> {
    const now = Date.now();
    const lockedAt = now + lockDurationMs;
    const d = this.dialect;

    let row: any;
    if (d.name === 'postgres') {
      const sql = `
        UPDATE axiomify_jobs 
        SET status = 'running', "lockedAt" = $1
        WHERE id = (
          SELECT id FROM axiomify_jobs
          WHERE queue = $2 AND (status = 'pending' OR (status = 'running' AND "lockedAt" <= $3)) AND "runAt" <= $3
          ORDER BY priority DESC, "runAt" ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING *
      `;
      const rows = await this.executeQuery(sql, [lockedAt, queue, now]);
      row = rows?.[0];
    } else if (d.name === 'sqlite') {
      const sql = `
        UPDATE axiomify_jobs
        SET status = 'running', "lockedAt" = ?
        WHERE id = (
          SELECT id FROM axiomify_jobs
          WHERE queue = ? AND (status = 'pending' OR (status = 'running' AND "lockedAt" <= ?)) AND "runAt" <= ?
          ORDER BY priority DESC, "runAt" ASC
          LIMIT 1
        )
        AND (status = 'pending' OR (status = 'running' AND "lockedAt" <= ?))
        RETURNING *
      `;
      const rows = await this.executeQuery(sql, [
        lockedAt,
        queue,
        now,
        now,
        now,
      ]);
      row = rows?.[0];
    } else {
      // MySQL 8+: MySQL disallows selecting from target table inside UPDATE WHERE subquery.
      const selectSql = `
        SELECT * FROM axiomify_jobs
        WHERE queue = ? AND (status = 'pending' OR (status = 'running' AND \`lockedAt\` <= ?)) AND \`runAt\` <= ?
        ORDER BY priority DESC, \`runAt\` ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `;
      const rows = await this.executeQuery(selectSql, [queue, now, now]);
      const candidate = rows?.[0];
      if (!candidate) return null;

      const updateSql = `
        UPDATE axiomify_jobs
        SET status = 'running', \`lockedAt\` = ?
        WHERE id = ? AND (status = 'pending' OR (status = 'running' AND \`lockedAt\` <= ?))
      `;
      await this.executeQuery(updateSql, [lockedAt, candidate.id, now]);
      const verifyRows = await this.executeQuery(
        "SELECT * FROM axiomify_jobs WHERE id = ? AND status = 'running' AND `lockedAt` = ?",
        [candidate.id, lockedAt],
      );
      row = verifyRows?.[0];
    }

    if (!row) return null;

    const rawPayload =
      typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    let payload = rawPayload;
    let traceContext = undefined;

    if (row.traceContext) {
      traceContext =
        typeof row.traceContext === 'string'
          ? JSON.parse(row.traceContext)
          : row.traceContext;
    } else if (payload && typeof payload === 'object') {
      if ('_traceContext' in payload) {
        traceContext = payload._traceContext;
        if ('__value' in payload) {
          payload = payload.__value;
        } else {
          const { _traceContext: _, ...rest } = payload;
          payload = rest;
        }
      }
    }

    return {
      id: row.id,
      queue: row.queue,
      name: row.name,
      payload,
      status: 'running',
      priority: row.priority,
      runAt: Number(row.runAt),
      attempts: row.attempts,
      maxAttempts: row.maxAttempts ?? row.maxattempts,
      error: row.error,
      lockedAt,
      lockExpiresAt: lockedAt,
      traceContext,
    };
  }

  public async complete(id: string): Promise<void> {
    const d = this.dialect;
    const sql = `UPDATE axiomify_jobs SET status = 'completed', ${d.q('lockedAt')} = NULL WHERE id = ${d.param(1)}`;
    await this.executeQuery(sql, [id]);
  }

  public async fail(
    id: string,
    error: string,
    retryInMs?: number,
  ): Promise<void> {
    const d = this.dialect;
    const now = Date.now();
    const selectSql = `SELECT attempts, ${d.q('maxAttempts')} FROM axiomify_jobs WHERE id = ${d.param(1)}`;
    const rows = await this.executeQuery(selectSql, [id]);
    const row = rows?.[0];
    if (!row) return;

    const attempts = Number(row.attempts ?? 0) + 1;
    const maxAttempts = Number(row.maxAttempts ?? row.maxattempts ?? 3);

    if (attempts < maxAttempts && retryInMs !== undefined) {
      const runAt = now + retryInMs;
      const sql = `
        UPDATE axiomify_jobs 
        SET status = 'pending', attempts = ${d.param(1)}, error = ${d.param(2)}, ${d.q('runAt')} = ${d.param(3)}, ${d.q('lockedAt')} = NULL 
        WHERE id = ${d.param(4)}
      `;
      await this.executeQuery(sql, [attempts, error, runAt, id]);
    } else {
      const sql = `
        UPDATE axiomify_jobs 
        SET status = 'failed', attempts = ${d.param(1)}, error = ${d.param(2)}, ${d.q('lockedAt')} = NULL 
        WHERE id = ${d.param(3)}
      `;
      await this.executeQuery(sql, [attempts, error, id]);
    }
  }

  public async getJobs(queue?: string): Promise<Job[]> {
    const d = this.dialect;
    const sql = queue
      ? `SELECT * FROM axiomify_jobs WHERE queue = ${d.param(1)} ORDER BY ${d.q('runAt')} DESC`
      : `SELECT * FROM axiomify_jobs ORDER BY ${d.q('runAt')} DESC`;
    const rows = await this.executeQuery(sql, queue ? [queue] : []);

    return (rows || []).map((row) => {
      const rawPayload =
        typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      let payload = rawPayload;
      let traceContext = undefined;

      // Try dedicated column first, then fall back to payload-embedded format
      if (row.traceContext) {
        traceContext =
          typeof row.traceContext === 'string'
            ? JSON.parse(row.traceContext)
            : row.traceContext;
      } else if (payload && typeof payload === 'object') {
        if ('_traceContext' in payload) {
          traceContext = payload._traceContext;
          if ('__value' in payload) {
            payload = payload.__value;
          } else {
            const { _traceContext: _, ...rest } = payload;
            payload = rest;
          }
        }
      }

      return {
        id: row.id,
        queue: row.queue,
        name: row.name,
        payload,
        status: row.status,
        priority: row.priority,
        runAt: Number(row.runAt),
        attempts: row.attempts,
        maxAttempts: row.maxAttempts,
        error: row.error,
        lockedAt: row.lockedAt ? Number(row.lockedAt) : undefined,
        lockExpiresAt: row.lockedAt ? Number(row.lockedAt) : undefined,
        traceContext,
      };
    });
  }

  public async clear(): Promise<void> {
    await this.executeQuery('DELETE FROM axiomify_jobs');
  }

  public async purge(olderThanMs?: number): Promise<number> {
    const d = this.dialect;
    if (olderThanMs === undefined) {
      const rows = await this.executeQuery(
        `SELECT COUNT(*) AS cnt FROM axiomify_jobs WHERE status IN ('completed', 'failed')`,
      );
      await this.executeQuery(
        `DELETE FROM axiomify_jobs WHERE status IN ('completed', 'failed')`,
      );
      return Number(rows?.[0]?.cnt ?? 0);
    }
    const cutoff = Date.now() - olderThanMs;
    const rows = await this.executeQuery(
      `SELECT COUNT(*) AS cnt FROM axiomify_jobs WHERE status IN ('completed', 'failed') AND ${d.q('runAt')} <= ${d.param(1)}`,
      [cutoff],
    );
    await this.executeQuery(
      `DELETE FROM axiomify_jobs WHERE status IN ('completed', 'failed') AND ${d.q('runAt')} <= ${d.param(1)}`,
      [cutoff],
    );
    return Number(rows?.[0]?.cnt ?? 0);
  }
}

/**
 * 3. Redis Job Storage Adapter
 */
export class RedisJobStorage implements JobStorage {
  constructor(private client: any) {
    if (!client) {
      throw new Error('[Axiomify Jobs] Redis client is required.');
    }
  }

  private async get(key: string): Promise<string | null> {
    const fn = this.client.get || this.client.GET;
    return fn.call(this.client, key);
  }

  private async set(key: string, value: string): Promise<void> {
    const fn = this.client.set || this.client.SET;
    await fn.call(this.client, key, value);
  }

  private async del(key: string): Promise<void> {
    const fn = this.client.del || this.client.DEL;
    await fn.call(this.client, key);
  }

  private async sadd(key: string, member: string): Promise<void> {
    const fn = this.client.sadd || this.client.sAdd || this.client.SADD;
    await fn.call(this.client, key, member);
  }

  private async srem(key: string, member: string): Promise<void> {
    const fn = this.client.srem || this.client.sRem || this.client.SREM;
    await fn.call(this.client, key, member);
  }

  private async smembers(key: string): Promise<string[]> {
    const fn =
      this.client.smembers || this.client.sMembers || this.client.SMEMBERS;
    return fn.call(this.client, key);
  }

  private async zadd(
    key: string,
    score: number,
    member: string,
  ): Promise<void> {
    const fn = this.client.zadd || this.client.zAdd || this.client.ZADD;
    try {
      await fn.call(this.client, key, score, member);
    } catch {
      await fn.call(this.client, key, { score, value: member });
    }
  }

  private async zrem(key: string, member: string): Promise<void> {
    const fn = this.client.zrem || this.client.zRem || this.client.ZREM;
    if (typeof fn === 'function') {
      await fn.call(this.client, key, member);
    }
  }

  private async zrangebyscore(
    key: string,
    min: number,
    max: number,
  ): Promise<string[]> {
    const fn =
      this.client.zrangebyscore ||
      this.client.zRangeByScore ||
      this.client.ZRANGEBYSCORE;
    return fn.call(this.client, key, min, max);
  }

  private async mget(keys: string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    const fn = this.client.mget || this.client.mGet || this.client.MGET;
    return fn.call(this.client, keys);
  }

  /**
   * Uses SCAN for cursor-based iteration instead of KEYS (which is O(N) blocking).
   * Falls back to tracked set deletion if SCAN is not available.
   */
  private async scanAndDelete(pattern: string): Promise<void> {
    if (typeof this.client.scanIterator === 'function') {
      try {
        for await (const k of this.client.scanIterator({
          MATCH: pattern,
          COUNT: 100,
        })) {
          if (typeof k === 'string') {
            await this.del(k);
          }
        }
      } catch {
        // Best-effort cleanup
      }
      return;
    }

    const scanFn = this.client.scan || this.client.SCAN;
    if (typeof scanFn !== 'function') {
      return;
    }

    let cursor: string | number = '0';
    do {
      try {
        const result = await scanFn.call(
          this.client,
          cursor,
          'MATCH',
          pattern,
          'COUNT',
          100,
        );

        let nextCursor: string;
        let keys: string[];

        if (Array.isArray(result)) {
          // ioredis style: [cursor, keys]
          nextCursor = String(result[0]);
          keys = result[1] || [];
        } else if (result && typeof result === 'object') {
          // node-redis v4 style: { cursor, keys }
          nextCursor = String(result.cursor);
          keys = result.keys || [];
        } else {
          break;
        }

        for (const k of keys) {
          await this.del(k);
        }
        cursor = nextCursor;
      } catch {
        break;
      }
    } while (String(cursor) !== '0');
  }

  public async save(job: Job): Promise<void> {
    const key = `axiomify:job:${job.id}`;

    // Clean up old queue mappings if the job has been moved (e.g. to DLQ)
    const rawOld = await this.get(key);
    if (rawOld) {
      try {
        const oldJob = JSON.parse(rawOld) as Job;
        if (oldJob.queue !== job.queue) {
          await this.srem(`axiomify:queue:${oldJob.queue}:jobs`, job.id);
          await this.zrem(
            `axiomify:queue:${oldJob.queue}:pending_zset`,
            job.id,
          );
        }
      } catch {
        // Ignore JSON parse errors
      }
    }

    if (job.lockExpiresAt !== undefined) {
      job.lockedAt = job.lockExpiresAt;
    }
    await this.set(key, JSON.stringify(job));
    await this.sadd('axiomify:jobs:all', job.id);
    await this.sadd(`axiomify:queue:${job.queue}:jobs`, job.id);

    if (job.status === 'pending') {
      await this.zadd(
        `axiomify:queue:${job.queue}:pending_zset`,
        job.runAt,
        job.id,
      );
      await this.zrem(`axiomify:queue:${job.queue}:running_zset`, job.id);
    } else if (job.status === 'running') {
      await this.zrem(`axiomify:queue:${job.queue}:pending_zset`, job.id);
      if (job.lockExpiresAt !== undefined) {
        await this.zadd(
          `axiomify:queue:${job.queue}:running_zset`,
          job.lockExpiresAt,
          job.id,
        );
      }
    } else {
      await this.zrem(`axiomify:queue:${job.queue}:pending_zset`, job.id);
      await this.zrem(`axiomify:queue:${job.queue}:running_zset`, job.id);
    }
  }

  /**
   * Acquires the next pending job (or expired running job) atomically using Lua.
   */
  public async acquireNext(
    queue: string,
    lockDurationMs: number,
  ): Promise<Job | null> {
    const now = Date.now();
    const pendingZsetKey = `axiomify:queue:${queue}:pending_zset`;
    const runningZsetKey = `axiomify:queue:${queue}:running_zset`;

    // Reclaim expired running jobs from crashed workers (lockExpiresAt <= now)
    const expiredIds = await this.zrangebyscore(runningZsetKey, 0, now);
    if (expiredIds && expiredIds.length > 0) {
      const expRaw = await this.mget(
        expiredIds.map((id) => `axiomify:job:${id}`),
      );
      for (const raw of expRaw) {
        if (!raw) continue;
        try {
          const stale = JSON.parse(raw) as Job;
          const lockExp = stale.lockExpiresAt ?? stale.lockedAt ?? 0;
          if (stale.status === 'running' && lockExp <= now) {
            stale.status = 'pending';
            stale.lockedAt = undefined;
            stale.lockExpiresAt = undefined;
            await this.save(stale);
          }
        } catch {
          // Ignore corrupt entry
        }
      }
    }

    const jobIds = await this.zrangebyscore(pendingZsetKey, 0, now);
    if (!jobIds || jobIds.length === 0) return null;

    const keys = jobIds.map((id) => `axiomify:job:${id}`);
    const rawJobs = await this.mget(keys);

    const candidates: Job[] = [];
    for (const raw of rawJobs) {
      if (raw) {
        try {
          const job = JSON.parse(raw) as Job;
          if (job.status === 'pending' && job.runAt <= now) {
            candidates.push(job);
          }
        } catch {
          // Ignore parse errors for corrupt database entries
        }
      }
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      if (b.priority !== a.priority) {
        return b.priority - a.priority;
      }
      return a.runAt - b.runAt;
    });

    const lockedAt = now + lockDurationMs;

    const evalFn = this.client.eval || this.client.EVAL;
    if (typeof evalFn !== 'function') {
      throw new Error(
        '[Axiomify Jobs] Redis client must support EVAL for atomic job locking. ' +
          'The non-atomic fallback has been removed to prevent race conditions.',
      );
    }

    const lockScript = `
      local rawJob = redis.call('GET', KEYS[1])
      if not rawJob then return nil end
      local job = cjson.decode(rawJob)
      if job.status == 'pending' and tonumber(job.runAt) <= tonumber(ARGV[2]) then
        job.status = 'running'
        job.lockExpiresAt = tonumber(ARGV[1])
        job.lockedAt = tonumber(ARGV[1])
        redis.call('SET', KEYS[1], cjson.encode(job))
        redis.call('ZREM', KEYS[2], job.id)
        redis.call('ZADD', KEYS[3], tonumber(ARGV[1]), job.id)
        return cjson.encode(job)
      end
      return nil
    `;

    for (const candidate of candidates) {
      const lockKey = `axiomify:job:${candidate.id}`;
      try {
        let result: any;
        if (typeof this.client.evalsha === 'function') {
          result = await evalFn.call(
            this.client,
            lockScript,
            3,
            lockKey,
            pendingZsetKey,
            runningZsetKey,
            lockedAt.toString(),
            now.toString(),
          );
        } else if (
          typeof this.client.sendCommand === 'function' ||
          typeof this.client.scanIterator === 'function'
        ) {
          // node-redis v4 takes eval(script, { keys, arguments })
          result = await evalFn.call(this.client, lockScript, {
            keys: [lockKey, pendingZsetKey, runningZsetKey],
            arguments: [lockedAt.toString(), now.toString()],
          });
        } else {
          // Legacy 1-arg object mock or unknown client shape: try 1-arg first,
          // then fall back to node-redis v4 2-arg form on error.
          try {
            result = await evalFn.call(this.client, {
              script: lockScript,
              keys: [lockKey, pendingZsetKey, runningZsetKey],
              arguments: [lockedAt.toString(), now.toString()],
            });
          } catch {
            result = await evalFn.call(this.client, lockScript, {
              keys: [lockKey, pendingZsetKey, runningZsetKey],
              arguments: [lockedAt.toString(), now.toString()],
            });
          }
        }

        if (result) {
          return JSON.parse(result) as Job;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  public async complete(id: string): Promise<void> {
    const key = `axiomify:job:${id}`;
    const raw = await this.get(key);
    if (!raw) return;
    const job = JSON.parse(raw) as Job;
    job.status = 'completed';
    job.lockedAt = undefined;
    job.lockExpiresAt = undefined;
    await this.set(key, JSON.stringify(job));
    await this.zrem(`axiomify:queue:${job.queue}:pending_zset`, id);
    await this.zrem(`axiomify:queue:${job.queue}:running_zset`, id);
  }

  public async fail(
    id: string,
    error: string,
    retryInMs?: number,
  ): Promise<void> {
    const key = `axiomify:job:${id}`;
    const raw = await this.get(key);
    if (!raw) return;
    const job = JSON.parse(raw) as Job;

    job.attempts += 1;
    job.error = error;
    job.lockedAt = undefined;
    job.lockExpiresAt = undefined;
    await this.zrem(`axiomify:queue:${job.queue}:running_zset`, id);

    if (job.attempts < job.maxAttempts && retryInMs !== undefined) {
      job.status = 'pending';
      job.runAt = Date.now() + retryInMs;
      await this.set(key, JSON.stringify(job));
      await this.zadd(
        `axiomify:queue:${job.queue}:pending_zset`,
        job.runAt,
        id,
      );
    } else {
      job.status = 'failed';
      await this.set(key, JSON.stringify(job));
      await this.zrem(`axiomify:queue:${job.queue}:pending_zset`, id);
    }
  }

  public async purge(olderThanMs?: number): Promise<number> {
    const ids = await this.smembers('axiomify:jobs:all');
    if (!ids || ids.length === 0) return 0;

    const now = Date.now();
    const raw = await this.mget(ids.map((id) => `axiomify:job:${id}`));
    let removed = 0;

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const item = raw[i];
      if (!item) {
        await this.srem('axiomify:jobs:all', id);
        continue;
      }
      try {
        const job = JSON.parse(item) as Job;
        if (job.status === 'completed' || job.status === 'failed') {
          if (olderThanMs === undefined || now - job.runAt >= olderThanMs) {
            await this.del(`axiomify:job:${id}`);
            await this.srem('axiomify:jobs:all', id);
            await this.srem(`axiomify:queue:${job.queue}:jobs`, id);
            removed++;
          }
        }
      } catch {
        // Ignore corrupt entries
      }
    }
    return removed;
  }

  public async getJobs(queue?: string): Promise<Job[]> {
    const setKey = queue ? `axiomify:queue:${queue}:jobs` : 'axiomify:jobs:all';
    const ids = await this.smembers(setKey);
    if (!ids || ids.length === 0) return [];

    const keys = ids.map((id) => `axiomify:job:${id}`);
    const raw = await this.mget(keys);
    const jobs: Job[] = [];
    for (const r of raw) {
      if (r) {
        try {
          jobs.push(JSON.parse(r));
        } catch {
          // Ignore corrupt job entries
        }
      }
    }
    return jobs.sort((a, b) => b.runAt - a.runAt);
  }

  /**
   * Clears all axiomify job data from Redis.
   * Uses SCAN (cursor-based) instead of KEYS to avoid blocking the Redis server.
   */
  public async clear(): Promise<void> {
    // Delete all tracked job keys
    const ids = await this.smembers('axiomify:jobs:all');
    if (ids && ids.length > 0) {
      const keys = ids.map((id) => `axiomify:job:${id}`);
      for (const key of keys) {
        await this.del(key);
      }
    }
    await this.del('axiomify:jobs:all');

    // Use SCAN for remaining axiomify:* keys (queue sets, pending zsets, etc.)
    await this.scanAndDelete('axiomify:*');
  }

  public async acquireCronLock(key: string, ttlMs: number): Promise<boolean> {
    const fn = this.client.set || this.client.SET;
    try {
      const result = await fn.call(this.client, key, '1', 'NX', 'PX', ttlMs);
      return result === 'OK' || result === true || result === 1;
    } catch {
      try {
        const result = await fn.call(this.client, key, '1', {
          NX: true,
          PX: ttlMs,
        });
        return result === 'OK' || result === true || result === 1;
      } catch {
        return false;
      }
    }
  }
}
