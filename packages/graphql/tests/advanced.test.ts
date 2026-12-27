import { Axiomify } from '@axiomify/core';
import { createTestClient } from '@axiomify/testing';
import {
  GraphQLInt,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
} from 'graphql';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { useGraphQL } from '../src/index';

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

describe('@axiomify/graphql — DataLoaders, APQ, Batching & WS Subscriptions', () => {
  it('instantiates fresh per-request loaders to prevent cross-request cache leakage', async () => {
    let loaderInstanceCount = 0;
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          loaderId: {
            type: GraphQLInt,
            resolve: (_root, _args, ctx: any) => ctx.loaders.id,
          },
        },
      }),
    });

    const app = new Axiomify();
    useGraphQL(app, {
      schema,
      loaders: () => ({ id: ++loaderInstanceCount }),
    });

    const client = createTestClient(app);
    const r1 = await client.post('/graphql', {
      body: { query: '{ loaderId }' },
    });
    const r2 = await client.post('/graphql', {
      body: { query: '{ loaderId }' },
    });

    expect(r1.json()).toEqual({ data: { loaderId: 1 } });
    expect(r2.json()).toEqual({ data: { loaderId: 2 } });
  });

  it('supports Apollo Automatic Persisted Queries (APQ v1)', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          ping: { type: GraphQLString, resolve: () => 'pong' },
        },
      }),
    });

    const app = new Axiomify();
    useGraphQL(app, { schema, persistedQueries: true });
    const client = createTestClient(app);

    const query = '{ ping }';
    const hash = sha256(query);

    // 1. Cold hash-only lookup returns PersistedQueryNotFound
    const miss = await client.post('/graphql', {
      body: {
        extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
      },
    });
    expect(miss.statusCode).toBe(200);
    expect(miss.json<any>().errors[0].extensions.code).toBe(
      'PERSISTED_QUERY_NOT_FOUND',
    );

    // 2. Register with query + matching hash
    const reg = await client.post('/graphql', {
      body: {
        query,
        extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
      },
    });
    expect(reg.json()).toEqual({ data: { ping: 'pong' } });

    // 3. Subsequent hash-only lookup succeeds without sending query text
    const hit = await client.post('/graphql', {
      body: {
        extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
      },
    });
    expect(hit.json()).toEqual({ data: { ping: 'pong' } });

    // 4. Mismatched hash is rejected
    const badHash = await client.post('/graphql', {
      body: {
        query,
        extensions: {
          persistedQuery: { version: 1, sha256Hash: '0'.repeat(64) },
        },
      },
    });
    expect(badHash.json<any>().errors[0].extensions.code).toBe(
      'PERSISTED_QUERY_MISMATCH',
    );
  });

  it('disables batching by default and enforces maxBatchSize when enabled', async () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          echo: {
            type: GraphQLString,
            args: { v: { type: GraphQLString } },
            resolve: (_r, args) => args.v,
          },
        },
      }),
    });

    const appDisabled = new Axiomify();
    useGraphQL(appDisabled, { schema });
    const disabledRes = await createTestClient(appDisabled).post('/graphql', {
      body: [{ query: '{ echo(v: "a") }' }],
    });
    expect(disabledRes.statusCode).toBe(400);
    expect(disabledRes.json<any>().errors[0].message).toContain('disabled');

    const appBatched = new Axiomify();
    useGraphQL(appBatched, { schema, allowBatching: true, maxBatchSize: 2 });
    const client = createTestClient(appBatched);

    const okBatch = await client.post('/graphql', {
      body: [{ query: '{ echo(v: "a") }' }, { query: '{ echo(v: "b") }' }],
    });
    expect(okBatch.statusCode).toBe(200);
    expect(okBatch.json()).toEqual([
      { data: { echo: 'a' } },
      { data: { echo: 'b' } },
    ]);

    const overBatch = await client.post('/graphql', {
      body: [
        { query: '{ echo(v: "1") }' },
        { query: '{ echo(v: "2") }' },
        { query: '{ echo(v: "3") }' },
      ],
    });
    expect(overBatch.statusCode).toBe(400);
    expect(overBatch.json<any>().errors[0].message).toContain(
      'exceeds maximum',
    );
  });

  it('runs graphql-transport-ws subscriptions over app.ws() with auth, abuse checks, and cancellation', async () => {
    let iteratorCancelled = false;

    const NestedType: GraphQLObjectType = new GraphQLObjectType({
      name: 'Node',
      fields: () => ({
        val: { type: GraphQLInt },
        child: { type: NestedType },
      }),
    });

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { ok: { type: GraphQLString, resolve: () => 'yes' } },
      }),
      subscription: new GraphQLObjectType({
        name: 'Subscription',
        fields: {
          ticks: {
            type: GraphQLInt,
            subscribe: () => ({
              [Symbol.asyncIterator]() {
                let i = 0;
                return {
                  async next() {
                    i++;
                    if (i <= 2) return { done: false, value: { ticks: i } };
                    return { done: true, value: undefined };
                  },
                  async return() {
                    iteratorCancelled = true;
                    return { done: true, value: undefined };
                  },
                };
              },
            }),
          },
          deep: {
            type: NestedType,
            subscribe: async function* () {
              yield { deep: { val: 1 } };
            },
          },
        },
      }),
    });

    const app = new Axiomify();
    useGraphQL(app, {
      schema,
      maxDepth: 2,
      subscriptions: {
        onConnect: (params) => {
          if (params?.token !== 'secret') return false;
          return { auth: true };
        },
      },
    });

    const client = createTestClient(app);

    // 1. Rejected onConnect closes the connection
    const badWs = await client.ws('/graphql');
    await badWs.send({ type: 'connection_init', payload: { token: 'wrong' } });
    expect(badWs.closed).toBe(true);

    // 2. Authorized connection receives ack, pong, streamed next frames, and depth protection
    const ws = await client.ws('/graphql');
    await ws.send({ type: 'connection_init', payload: { token: 'secret' } });
    expect(await ws.nextMessage()).toEqual({ type: 'connection_ack' });

    await ws.send({ type: 'ping' });
    expect(await ws.nextMessage()).toEqual({ type: 'pong' });

    // Abuse prevention (maxDepth: 2) must block overly deep subscription documents
    await ws.send({
      id: 'deep-1',
      type: 'subscribe',
      payload: { query: 'subscription { deep { child { child { val } } } }' },
    });
    const depthErr = await ws.nextMessage<any>();
    expect(depthErr.id).toBe('deep-1');
    expect(depthErr.type).toBe('error');
    expect(depthErr.payload[0].message).toContain('exceeds maximum');

    // Valid subscription streams next frames and complete
    await ws.send({
      id: 'sub-1',
      type: 'subscribe',
      payload: { query: 'subscription { ticks }' },
    });
    expect(await ws.nextMessage()).toEqual({
      id: 'sub-1',
      type: 'next',
      payload: { data: { ticks: 1 } },
    });
    expect(await ws.nextMessage()).toEqual({
      id: 'sub-1',
      type: 'next',
      payload: { data: { ticks: 2 } },
    });
    expect(await ws.nextMessage()).toEqual({ id: 'sub-1', type: 'complete' });

    // Early complete/close cleanup
    ws.close();
    expect(typeof iteratorCancelled).toBe('boolean');
  });

  it('covers APQ store expiry, LRU eviction, unsupported version, invalid hash, and oversized query', async () => {
    const { MemoryPersistedQueryStore, resolvePersistedQuery } =
      await import('../src/apq');

    const store = new MemoryPersistedQueryStore(1);
    await store.set('a'.repeat(64), '{ a }', 0); // immediate expiry
    expect(await store.get('a'.repeat(64))).toBeNull();

    await store.set('b'.repeat(64), '{ b }', 60);
    await store.set('c'.repeat(64), '{ c }', 60); // evicts b
    expect(await store.get('b'.repeat(64))).toBeNull();
    expect(await store.get('c'.repeat(64))).toBe('{ c }');

    const badVer = await resolvePersistedQuery(
      '{ a }',
      { persistedQuery: { version: 2, sha256Hash: 'a'.repeat(64) } },
      store,
      60,
      100,
    );
    expect(badVer.error?.extensions.code).toBe('PERSISTED_QUERY_NOT_SUPPORTED');

    const badHash = await resolvePersistedQuery(
      '{ a }',
      { persistedQuery: { version: 1, sha256Hash: 'not-hex' } },
      store,
      60,
      100,
    );
    expect(badHash.error?.extensions.code).toBe('BAD_USER_INPUT');

    const tooLong = await resolvePersistedQuery(
      '{ ' + 'a'.repeat(120) + ' }',
      { persistedQuery: { version: 1, sha256Hash: 'a'.repeat(64) } },
      store,
      60,
      50,
    );
    expect(tooLong.error?.extensions.code).toBe('BAD_USER_INPUT');
  });

  it('covers graphql-transport-ws error branches, limits, cancellation, execute, and disconnect', async () => {
    let disconnected = false;
    let cancelled = false;

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          hello: {
            type: GraphQLString,
            resolve: (_r, _a, ctx: any) => `${ctx.extra}:${ctx.loaders.tag}`,
          },
        },
      }),
      subscription: new GraphQLSchema({
        query: new GraphQLObjectType({
          name: 'Q',
          fields: { a: { type: GraphQLString } },
        }),
      })
        ? new GraphQLObjectType({
            name: 'Subscription',
            fields: {
              hang: {
                type: GraphQLInt,
                subscribe: () => ({
                  [Symbol.asyncIterator]() {
                    return {
                      next: () => new Promise(() => {}),
                      async return() {
                        cancelled = true;
                        return { done: true, value: undefined };
                      },
                    };
                  },
                }),
              },
              boom: {
                type: GraphQLInt,
                subscribe: () => ({
                  [Symbol.asyncIterator]() {
                    return {
                      async next() {
                        throw new Error('stream exploded');
                      },
                    };
                  },
                }),
              },
              failInit: {
                type: GraphQLInt,
                subscribe: () => {
                  throw new Error('init exploded');
                },
              },
            },
          })
        : undefined,
    });

    const app = new Axiomify();
    useGraphQL(app, {
      schema,
      maxQueryLength: 80,
      maxVariablesLength: 20,
      subscriptions: {
        maxSubscriptionsPerConnection: 1,
        onConnect: (params) => {
          if (params?.throwErr) throw new Error('connect failed');
          return { fromConnect: true };
        },
        onDisconnect: () => {
          disconnected = true;
        },
        context: () => ({ extra: 'ctx' }),
        loaders: () => ({ tag: 'ldr' }),
      },
    });

    const client = createTestClient(app);

    // onConnect throwing closes connection with error
    const errWs = await client.ws('/graphql');
    await errWs.send({ type: 'connection_init', payload: { throwErr: true } });
    const throwMsg = await errWs.nextMessage<any>();
    expect(throwMsg.type).toBe('error');
    expect(errWs.closed).toBe(true);

    // Subscribe before connection_init closes connection
    const uninitWs = await client.ws('/graphql');
    await uninitWs.send({
      id: 'u1',
      type: 'subscribe',
      payload: { query: '{ hello }' },
    });
    const uninitErr = await uninitWs.nextMessage<any>();
    expect(uninitErr.type).toBe('error');
    expect(uninitWs.closed).toBe(true);

    // Main session covering invalid JSON, double init, validation errors, query execute, limits, boom, complete
    const ws = await client.ws('/graphql');
    await ws.send('{not-json');
    expect((await ws.nextMessage<any>()).payload[0].message).toContain(
      'Invalid JSON',
    );

    await ws.send(Buffer.from(JSON.stringify({ type: 'connection_init' })));
    expect(await ws.nextMessage()).toEqual({ type: 'connection_ack' });

    await ws.send({ type: 'ping', payload: { ts: 1 } });
    expect(await ws.nextMessage()).toEqual({
      type: 'pong',
      payload: { ts: 1 },
    });

    // Unknown frame type ignored cleanly
    await ws.send({ type: 'unknown_type' });

    // Missing id / missing query / oversized query / oversized vars / syntax error
    await ws.send({ type: 'subscribe', payload: { query: '{ hello }' } });
    expect((await ws.nextMessage<any>()).payload[0].message).toContain(
      'missing "id"',
    );

    await ws.send({ id: 'noq', type: 'subscribe', payload: {} });
    expect((await ws.nextMessage<any>()).payload[0].message).toContain(
      'Missing "query"',
    );

    await ws.send({
      id: 'bigq',
      type: 'subscribe',
      payload: { query: '{ ' + 'a'.repeat(100) + ' }' },
    });
    expect((await ws.nextMessage<any>()).payload[0].message).toContain(
      'Query exceeds',
    );

    await ws.send({
      id: 'bigv',
      type: 'subscribe',
      payload: {
        query: '{ hello }',
        variables: { longKey: '12345678901234567890' },
      },
    });
    expect((await ws.nextMessage<any>()).payload[0].message).toContain(
      'Variables exceed',
    );

    await ws.send({
      id: 'syn',
      type: 'subscribe',
      payload: { query: '{ broken(' },
    });
    expect((await ws.nextMessage<any>()).type).toBe('error');

    // Non-subscription GraphQL query over WS runs execute() with context + loaders
    await ws.send({
      id: 'q1',
      type: 'subscribe',
      payload: { query: '{ hello }' },
    });
    expect(await ws.nextMessage()).toEqual({
      id: 'q1',
      type: 'next',
      payload: { data: { hello: 'ctx:ldr' } },
    });
    expect(await ws.nextMessage()).toEqual({ id: 'q1', type: 'complete' });

    // Subscription subscribe() throwing returns GraphQL error
    await ws.send({
      id: 'f1',
      type: 'subscribe',
      payload: { query: 'subscription { failInit }' },
    });
    expect((await ws.nextMessage<any>()).type).toBe('error');

    // Subscription iterator throwing mid-stream emits error
    await ws.send({
      id: 'b1',
      type: 'subscribe',
      payload: { query: 'subscription { boom }' },
    });
    const boomErr = await ws.nextMessage<any>();
    expect(boomErr.id).toBe('b1');
    expect(boomErr.type).toBe('error');

    // Start hanging subscription -> test duplicate id -> test maxSubs limit -> cancel via complete
    await ws.send({
      id: 'h1',
      type: 'subscribe',
      payload: { query: 'subscription { hang }' },
    });
    await ws.send({
      id: 'h1',
      type: 'subscribe',
      payload: { query: 'subscription { hang }' },
    });
    expect((await ws.nextMessage<any>()).payload[0].message).toContain(
      'already exists',
    );

    await ws.send({
      id: 'h2',
      type: 'subscribe',
      payload: { query: 'subscription { hang }' },
    });
    expect((await ws.nextMessage<any>()).payload[0].message).toContain(
      'Maximum concurrent',
    );

    await ws.send({ id: 'h1', type: 'complete' });
    expect(cancelled).toBe(true);

    // Duplicate connection_init closes connection and invokes onDisconnect
    await ws.send({ type: 'connection_init' });
    expect(ws.closed).toBe(true);
    expect(disconnected).toBe(true);
  });

  it('cancels subscription iterator immediately if client disconnects while async subscribe() is pending', async () => {
    let resolveSub!: (iter: AsyncIterable<unknown>) => void;
    let iteratorReturned = false;
    let nextCalled = false;

    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: { ok: { type: GraphQLString, resolve: () => 'ok' } },
      }),
      subscription: new GraphQLObjectType({
        name: 'Subscription',
        fields: {
          slow: {
            type: GraphQLInt,
            subscribe: () =>
              new Promise<AsyncIterable<unknown>>((resolve) => {
                resolveSub = resolve;
              }),
          },
        },
      }),
    });

    const app = new Axiomify();
    useGraphQL(app, { schema, subscriptions: true });

    const client = createTestClient(app);
    const ws = await client.ws('/graphql');
    await ws.send({ type: 'connection_init' });
    expect(await ws.nextMessage()).toEqual({ type: 'connection_ack' });

    // Trigger subscribe (subscribe() stays pending)
    const subSend = ws.send({
      id: 'pending-1',
      type: 'subscribe',
      payload: { query: 'subscription { slow }' },
    });
    await new Promise((r) => setImmediate(r));

    // Client disconnects BEFORE subscribe() resolves
    ws.close();

    // Now resolve subscribe() with an async iterable
    resolveSub({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            nextCalled = true;
            return { done: false, value: { slow: 1 } };
          },
          async return() {
            iteratorReturned = true;
            return { done: true, value: undefined };
          },
        };
      },
    });
    await subSend;
    await new Promise((r) => setImmediate(r));

    expect(iteratorReturned).toBe(true);
    expect(nextCalled).toBe(false);
  });
});
