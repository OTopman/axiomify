import { Axiomify } from '@axiomify/core';
import { useGraphQL } from '@axiomify/graphql';
import { useHelmet } from '@axiomify/helmet';
import {
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
} from 'graphql';
import { z } from 'zod';

const port = Number(process.env.PORT ?? 3000);

const ITEMS = new Map([
  ['1', { id: '1', name: 'Axiomify Core' }],
  ['2', { id: '2', name: 'Axiomify Native' }],
]);

const ItemType = new GraphQLObjectType({
  name: 'Item',
  fields: {
    id: { type: new GraphQLNonNull(GraphQLString) },
    name: { type: new GraphQLNonNull(GraphQLString) },
  },
});

export const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      items: {
        type: new GraphQLList(ItemType),
        resolve: () => [...ITEMS.values()],
      },
      item: {
        type: ItemType,
        args: { id: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: (_root, args, ctx: any) => ctx.loaders.itemById(args.id),
      },
    },
  }),
  subscription: new GraphQLObjectType({
    name: 'Subscription',
    fields: {
      countdown: {
        type: GraphQLInt,
        args: { from: { type: GraphQLInt } },
        subscribe: async function* (_root, args) {
          const start = Math.min(Math.max(Number(args.from ?? 3), 1), 5);
          for (let n = start; n >= 1; n--) {
            yield { countdown: n };
          }
        },
      },
    },
  }),
});

export function createGraphQLApp() {
  const app = new Axiomify();
  app.enableRequestId();
  useHelmet(app);

  app.route({
    method: 'GET',
    path: '/health',
    schema: { response: z.object({ status: z.literal('ok') }) },
    handler: (_req, res) => res.send({ status: 'ok' }),
  });

  useGraphQL(app, {
    schema,
    maxDepth: 8,
    maxAliases: 10,
    maxFields: 60,
    persistedQueries: true,
    allowBatching: false,
    loaders: () => {
      const requestCache = new Map<
        string,
        { id: string; name: string } | null
      >();
      return {
        itemById(id: string) {
          if (!requestCache.has(id)) {
            requestCache.set(id, ITEMS.get(id) ?? null);
          }
          return requestCache.get(id);
        },
      };
    },
    subscriptions: {
      maxSubscriptionsPerConnection: 8,
    },
  });

  return app;
}

export const app = createGraphQLApp();

if (require.main === module) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { NativeAdapter } =
    require('@axiomify/native') as typeof import('@axiomify/native');
  const adapter = new NativeAdapter(app, { port });
  adapter.listen(() =>
    console.log(`GraphQL API listening on :${port}/graphql`),
  );
  adapter.gracefulShutdown({ timeoutMs: 10_000 });
}
