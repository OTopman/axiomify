import { createHash } from 'node:crypto';

export interface PersistedQueryStore {
  get(hash: string): Promise<string | null | undefined>;
  set(hash: string, query: string, ttlSeconds?: number): Promise<void>;
}

export interface PersistedQueriesOptions {
  /**
   * Store backing SHA-256 -> GraphQL document string lookups.
   * Defaults to a bounded in-memory LRU map (`MemoryPersistedQueryStore`).
   */
  store?: PersistedQueryStore;
  /** TTL in seconds passed to `store.set()`. @default 3600 */
  ttlSeconds?: number;
  /** Maximum cached documents for the default in-memory store. @default 1000 */
  maxEntries?: number;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * Bounded in-memory LRU store for Automatic Persisted Queries (APQ).
 */
export class MemoryPersistedQueryStore implements PersistedQueryStore {
  private readonly map = new Map<
    string,
    { query: string; expiresAt: number }
  >();

  constructor(private readonly maxEntries = 1000) {}

  public async get(hash: string): Promise<string | null> {
    const entry = this.map.get(hash);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(hash);
      return null;
    }
    // Refresh LRU recency
    this.map.delete(hash);
    this.map.set(hash, entry);
    return entry.query;
  }

  public async set(
    hash: string,
    query: string,
    ttlSeconds = 3600,
  ): Promise<void> {
    this.map.delete(hash);
    this.map.set(hash, {
      query,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }
}

export interface ApqResolution {
  query?: string;
  error?: {
    message: string;
    extensions: { code: string };
  };
}

/**
 * Resolves an Apollo Automatic Persisted Queries (APQ v1) payload.
 */
export async function resolvePersistedQuery(
  query: string | undefined,
  extensions: Record<string, unknown> | undefined,
  store: PersistedQueryStore,
  ttlSeconds: number,
  maxQueryLength: number,
): Promise<ApqResolution> {
  const apq = extensions?.persistedQuery as
    { version?: number; sha256Hash?: string } | undefined;
  if (!apq || typeof apq !== 'object') {
    return { query };
  }

  if (apq.version !== 1) {
    return {
      error: {
        message: 'PersistedQueryNotSupported',
        extensions: { code: 'PERSISTED_QUERY_NOT_SUPPORTED' },
      },
    };
  }

  const hash =
    typeof apq.sha256Hash === 'string' ? apq.sha256Hash.toLowerCase() : '';
  if (!SHA256_HEX_RE.test(hash)) {
    return {
      error: {
        message: 'Invalid persistedQuery sha256Hash.',
        extensions: { code: 'BAD_USER_INPUT' },
      },
    };
  }

  if (!query) {
    const cached = await store.get(hash);
    if (!cached) {
      return {
        error: {
          message: 'PersistedQueryNotFound',
          extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' },
        },
      };
    }
    return { query: cached };
  }

  if (query.length > maxQueryLength) {
    return {
      error: {
        message: `Query exceeds maximum length of ${maxQueryLength} characters.`,
        extensions: { code: 'BAD_USER_INPUT' },
      },
    };
  }

  const actualHash = createHash('sha256').update(query, 'utf8').digest('hex');
  if (actualHash !== hash) {
    return {
      error: {
        message: 'Provided sha256 hash does not match query.',
        extensions: { code: 'PERSISTED_QUERY_MISMATCH' },
      },
    };
  }

  await store.set(hash, query, ttlSeconds);
  return { query };
}
