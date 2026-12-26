import type { TokenStore } from './index';

/**
 * Minimal Redis client surface compatible with both `ioredis` and `redis@4`
 * (zero external runtime dependency).
 */
export interface TokenRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: unknown[]): Promise<unknown>;
  del(key: string): Promise<unknown>;
  /** ioredis expiring-set helper — marks variadic `set(k, v, 'EX', ttl)` style. */
  setex?(key: string, seconds: number, value: string): Promise<unknown>;
  /** redis@4 expiring-set helper — marks options-object `set(k, v, { EX: ttl })` style. */
  setEx?(key: string, seconds: number, value: string): Promise<unknown>;
}

export interface RedisTokenStoreOptions {
  /** Key prefix for stored token JTI entries. @default 'ax:tok:' */
  prefix?: string;
}

/**
 * Distributed Redis-backed {@link TokenStore} for access & refresh token
 * revocation across multi-instance and `listenClustered()` deployments.
 *
 * Compatible with both `ioredis` and `redis@4` without adding a dependency.
 */
export class RedisTokenStore implements TokenStore {
  private _setStyle: 'variadic' | 'object' | null = null;
  private readonly prefix: string;

  constructor(
    private readonly client: TokenRedisClient,
    options: RedisTokenStoreOptions = {},
  ) {
    if (
      !client ||
      typeof client.get !== 'function' ||
      typeof client.set !== 'function' ||
      typeof client.del !== 'function'
    ) {
      throw new Error(
        '[axiomify/auth] RedisTokenStore requires a client implementing get/set/del (ioredis and redis@4 both qualify).',
      );
    }
    if (typeof client.setex === 'function') {
      this._setStyle = 'variadic';
    } else if (typeof client.setEx === 'function') {
      this._setStyle = 'object';
    }
    this.prefix = options.prefix ?? 'ax:tok:';
  }

  private key(jti: string): string {
    return this.prefix + jti;
  }

  public async save(jti: string, ttlSeconds: number): Promise<void> {
    const key = this.key(jti);
    const ttl = Math.max(1, Math.ceil(ttlSeconds));

    if (this._setStyle === 'variadic') {
      await this.client.set(key, '1', 'EX', ttl);
      return;
    }
    if (this._setStyle === 'object') {
      await this.client.set(key, '1', { EX: ttl });
      return;
    }

    try {
      await this.client.set(key, '1', 'EX', ttl);
      this._setStyle = 'variadic';
    } catch {
      await this.client.set(key, '1', { EX: ttl });
      this._setStyle = 'object';
    }
  }

  public async exists(jti: string): Promise<boolean> {
    const value = await this.client.get(this.key(jti));
    return value !== null && value !== undefined;
  }

  public async revoke(jti: string): Promise<void> {
    await this.client.del(this.key(jti));
  }
}
