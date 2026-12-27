import { Axiomify, z } from '@axiomify/core';
import { describe, expect, it } from 'vitest';
import { createTestClient } from '../src/index';

describe('createTestClient().ws() — in-memory WebSocket test harness', () => {
  it('runs upgrade hooks and route plugins, supporting 401/403 rejection and 404 on unknown paths', async () => {
    const app = new Axiomify();

    app.ws({
      path: '/secure-ws',
      plugins: [
        (req, res) => {
          if (req.headers['authorization'] !== 'Bearer valid') {
            res.status(401).send(null, 'Unauthorized WS');
            return;
          }
          req.state.userId = 'u_1';
        },
      ],
      open: (client) => {
        client.send({ welcome: client.state.userId });
      },
    });

    const client = createTestClient(app);

    const missing = await client.ws('/unknown');
    expect(missing.upgraded).toBe(false);
    expect(missing.upgradeStatusCode).toBe(404);

    const unauth = await client.ws('/secure-ws');
    expect(unauth.upgraded).toBe(false);
    expect(unauth.upgradeStatusCode).toBe(401);
    expect(unauth.upgradeResponse?.json()).toMatchObject({
      status: 'failed',
      message: 'Unauthorized WS',
    });

    const authed = await client.ws('/secure-ws', {
      headers: { authorization: 'Bearer valid' },
    });
    expect(authed.upgraded).toBe(true);
    expect(authed.upgradeStatusCode).toBe(101);
    expect(await authed.nextMessage()).toEqual({ welcome: 'u_1' });
    authed.close(1000, 'bye');
    expect(authed.closed).toBe(true);
    expect(authed.closeCode).toBe(1000);
  });

  it('validates schema.message via ValidationCompiler, supports params, pub/sub, and close callbacks', async () => {
    const app = new Axiomify();
    const closeEvents: Array<{ code: number; reason: string }> = [];

    app.ws({
      path: '/rooms/:roomId',
      schema: {
        message: z.object({
          text: z.string().min(1),
          count: z.number().default(1),
        }),
      },
      open: (client, req) => {
        const room = (req.params as any).roomId;
        client.state.room = room;
        client.subscribe(`room:${room}`);
      },
      message: (client, data) => {
        client.send({ echo: data.text, count: data.count });
        client.publish(`room:${client.state.room}`, {
          broadcast: data.text,
        });
      },
      close: (_client, code, reason) => {
        closeEvents.push({ code, reason });
      },
    });

    const client = createTestClient(app);
    const conn = await client.ws('/rooms/lobby');
    expect(conn.upgraded).toBe(true);
    expect(conn.subscriptions.has('room:lobby')).toBe(true);

    // Invalid schema message returns validation error instead of calling handler
    await conn.send({ text: '' });
    const errMsg = await conn.nextMessage<{
      error: string;
      details?: unknown;
    }>();
    expect(errMsg.error).toBe('Invalid message');
    expect(errMsg.details).toBeDefined();

    // Valid message applies Zod default (`count: 1`) and captures send + publish
    await conn.send({ text: 'hello' });
    const okMsg = await conn.nextMessage<{ echo: string; count: number }>();
    expect(okMsg).toEqual({ echo: 'hello', count: 1 });
    expect(conn.publishedMessages).toEqual([
      {
        topic: 'room:lobby',
        message: { broadcast: 'hello' },
        isBinary: undefined,
      },
    ]);

    conn.close(1001, 'going away');
    expect(closeEvents).toEqual([{ code: 1001, reason: 'going away' }]);
  });

  it('covers wildcard routes, query/cookie options, hooks, binary frames, timeouts, and production errors', async () => {
    const app = new Axiomify();
    let seenUrl = '';
    let seenCookie = '';
    let seenWildcard = '';
    let seenBin: Buffer | null = null;

    app.addHook('onRequest', (req, res) => {
      if (req.headers['x-block-req'] === '1') {
        res.status(403).send(null, 'Blocked by onRequest');
      }
    });
    app.addHook('onPreHandler', (req, res) => {
      if (req.headers['x-block-pre'] === '1') {
        res.status(403).send(null, 'Blocked by onPreHandler');
      }
    });

    app.ws({
      path: '/files/*',
      open: (client, req) => {
        seenUrl = req.url;
        seenCookie = String(req.headers['cookie'] ?? '');
        seenWildcard = (req.params as any)['*'];
        client.subscribe('ch1');
        client.unsubscribe('ch1');
      },
      message: (client, data) => {
        if (
          Buffer.isBuffer(data) &&
          data.toString('utf8') === 'trigger-close'
        ) {
          client.close();
          return;
        }
        if (Buffer.isBuffer(data)) {
          seenBin = data;
          setTimeout(() => client.send({ gotBin: data.length }), 10);
          return;
        }
        client.close();
      },
    });

    app.ws({
      path: '/strict-msg',
      schema: { message: z.object({ n: z.number() }) },
      message: (client, data) => client.send(data),
    });

    const client = createTestClient(app);

    // Invalid cookie name rejected
    await expect(
      client.ws('/files/a/b', { cookies: { 'bad name': '1' } }),
    ).rejects.toThrow(/Invalid cookie name/);

    // Hook rejections during upgrade
    const blockedReq = await client.ws('/files/a', {
      headers: { 'x-block-req': '1' },
    });
    expect(blockedReq.upgraded).toBe(false);
    expect(blockedReq.upgradeStatusCode).toBe(403);

    const blockedPre = await client.ws('/files/a', {
      headers: { 'x-block-pre': '1' },
    });
    expect(blockedPre.upgraded).toBe(false);
    expect(blockedPre.upgradeStatusCode).toBe(403);

    // Wildcard + query array + cookies merged with existing Cookie header
    const conn = await client.ws('/files/docs/report.pdf?v=1', {
      query: { tag: ['a', 'b'], mode: 'raw' },
      headers: { cookie: 'existing=1' },
      cookies: { sid: 'hello world' },
    });
    expect(conn.upgraded).toBe(true);
    expect(seenWildcard).toBe('docs/report.pdf');
    expect(seenUrl).toContain('tag=a');
    expect(seenUrl).toContain('tag=b');
    expect(seenCookie).toContain('existing=1; sid=hello%20world');
    expect(conn.subscriptions.has('ch1')).toBe(false);

    // Binary send + async nextMessage waiter
    const waitMsg = conn.nextMessage<{ gotBin: number }>(500);
    await conn.send(Buffer.from([1, 2, 3, 4]), { isBinary: true });
    expect(await waitMsg).toEqual({ gotBin: 4 });
    expect(seenBin?.byteLength).toBe(4);

    // nextMessage timeout rejects cleanly
    await expect(conn.nextMessage(25)).rejects.toThrow(/timed out/);

    // Server-initiated close + send on closed throws
    await conn.send('trigger-close');
    expect(conn.closed).toBe(true);
    expect(conn.closeReason).toBe('');
    await expect(conn.send('after-close')).rejects.toThrow(/Cannot send/);

    // Invalid JSON and production masking on schema.message
    const strictConn = await client.ws('/strict-msg');
    await strictConn.send('{bad-json');
    expect((await strictConn.nextMessage<any>()).error).toBe('Invalid message');

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await strictConn.send('{bad-json');
      expect(await strictConn.nextMessage()).toEqual({
        error: 'Invalid message',
      });
      await strictConn.send({ n: 'not-a-number' });
      expect(await strictConn.nextMessage()).toEqual({
        error: 'Invalid message',
      });
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
