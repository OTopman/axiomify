import { Axiomify } from '@axiomify/core';
import { useHelmet } from '@axiomify/helmet';
import { z } from 'zod';

const port = Number(process.env.PORT ?? 3000);
const wsToken = process.env.WS_AUTH_TOKEN ?? 'dev-ws-token';

export function createRealtimeApp() {
  const app = new Axiomify({ strictSchema: true });
  app.enableRequestId();
  useHelmet(app);

  app.route({
    method: 'GET',
    path: '/health',
    schema: { response: z.object({ status: z.literal('ok') }) },
    handler: (_req, res) => res.send({ status: 'ok' }),
  });

  app.route({
    method: 'GET',
    path: '/events',
    schema: { summary: 'Live server-sent events feed' },
    handler: async (_req, res) => {
      async function* feed() {
        yield { event: 'connected', id: '1', data: { ok: true } };
        yield { event: 'tick', id: '2', data: { ts: Date.now() } };
      }
      await res.sse!(feed(), { heartbeatMs: 15_000 });
    },
  });

  app.ws({
    path: '/rooms/:roomId',
    schema: {
      message: z.object({
        text: z.string().min(1).max(2_000),
      }),
    },
    plugins: [
      (req, res) => {
        const auth = req.headers['authorization'];
        if (auth !== `Bearer ${wsToken}`) {
          res.status(401).send(null, 'Unauthorized WebSocket upgrade');
          return;
        }
        req.state.roomId = (req.params as { roomId: string }).roomId;
      },
    ],
    open: (client) => {
      const room = String(client.state.roomId);
      client.subscribe(`room:${room}`);
      client.send({ type: 'joined', room });
    },
    message: (client, data) => {
      const room = String(client.state.roomId);
      const payload = { type: 'chat', room, text: data.text };
      client.publish(`room:${room}`, payload);
      client.send({ type: 'ack', text: data.text });
    },
  });

  return app;
}

export const app = createRealtimeApp();

if (require.main === module) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { NativeAdapter } =
    require('@axiomify/native') as typeof import('@axiomify/native');
  const adapter = new NativeAdapter(app, { port });
  adapter.listen(() => console.log(`Realtime API listening on :${port}`));
  adapter.gracefulShutdown({ timeoutMs: 10_000 });
}
