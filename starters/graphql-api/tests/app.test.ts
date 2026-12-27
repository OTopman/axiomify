import { createTestClient } from '@axiomify/testing';
import { describe, expect, it } from 'vitest';
import { createGraphQLApp } from '../src/index';

describe('GraphQL API starter', () => {
  it('executes queries with per-request loaders and streams WS subscriptions', async () => {
    const app = createGraphQLApp();
    const client = createTestClient(app);

    const queryRes = await client.post('/graphql', {
      body: { query: '{ item(id: "1") { id name } }' },
    });
    expect(queryRes.statusCode).toBe(200);
    expect(queryRes.json()).toEqual({
      data: { item: { id: '1', name: 'Axiomify Core' } },
    });

    const ws = await client.ws('/graphql');
    await ws.send({ type: 'connection_init' });
    expect(await ws.nextMessage()).toEqual({ type: 'connection_ack' });

    await ws.send({
      id: 'c1',
      type: 'subscribe',
      payload: { query: 'subscription { countdown(from: 2) }' },
    });
    expect(await ws.nextMessage()).toEqual({
      id: 'c1',
      type: 'next',
      payload: { data: { countdown: 2 } },
    });
    expect(await ws.nextMessage()).toEqual({
      id: 'c1',
      type: 'next',
      payload: { data: { countdown: 1 } },
    });
    expect(await ws.nextMessage()).toEqual({ id: 'c1', type: 'complete' });
    ws.close();
  });
});
