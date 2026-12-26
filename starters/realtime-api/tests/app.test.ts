import { createTestClient } from '@axiomify/testing';
import { describe, expect, it } from 'vitest';
import { createRealtimeApp } from '../src/index';

describe('Realtime API starter', () => {
  it('enforces WS upgrade auth, validates messages, publishes to rooms, and streams SSE', async () => {
    const app = createRealtimeApp();
    const client = createTestClient(app);

    // Unauthenticated upgrade rejected
    const denied = await client.ws('/rooms/general');
    expect(denied.upgraded).toBe(false);
    expect(denied.upgradeStatusCode).toBe(401);

    // Authenticated WS room session
    const ws = await client.ws('/rooms/general', {
      headers: { authorization: 'Bearer dev-ws-token' },
    });
    expect(ws.upgraded).toBe(true);
    expect(await ws.nextMessage()).toEqual({ type: 'joined', room: 'general' });

    await ws.send({ text: 'hello room' });
    expect(await ws.nextMessage()).toEqual({ type: 'ack', text: 'hello room' });
    expect(ws.publishedMessages).toHaveLength(1);
    ws.close();

    // Async-iterator SSE endpoint
    const sse = await client.get('/events');
    expect(sse.statusCode).toBe(200);
    expect(sse.sseEvents).toHaveLength(2);
    expect(sse.sseEvents[0]).toMatchObject({ event: 'connected', id: '1' });
  });
});
