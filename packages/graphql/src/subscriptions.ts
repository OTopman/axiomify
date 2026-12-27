import type {
  Axiomify,
  AxiomifyRequest,
  RequestState,
  RouteMiddleware,
  WsClient,
} from '@axiomify/core';
import {
  execute,
  getOperationAST,
  GraphQLError,
  GraphQLSchema,
  parse,
  subscribe,
  validate,
  type ValidationRule,
} from 'graphql';

export interface GraphQLSubscriptionsOptions<
  TContext = Record<string, unknown>,
  TLoaders = Record<string, unknown>,
> {
  /** WebSocket path for GraphQL subscriptions. Defaults to the GraphQL HTTP path. */
  path?: string;
  /** Optional upgrade middleware (e.g. authentication) applied to the WS route. */
  plugins?: RouteMiddleware[];
  /**
   * Invoked on `connection_init`. Return `false` to reject the connection,
   * `true` to accept, or an object to merge into the subscription context.
   */
  onConnect?: (
    connectionParams: Record<string, unknown> | undefined,
    req: AxiomifyRequest,
  ) =>
    | boolean
    | Record<string, unknown>
    | void
    | Promise<boolean | Record<string, unknown> | void>;
  /** Invoked when a WebSocket subscription client disconnects. */
  onDisconnect?: (req: AxiomifyRequest) => void | Promise<void>;
  /**
   * Maximum concurrent active subscriptions per WebSocket connection.
   * Prevents subscription amplification / memory exhaustion.
   * @default 16
   */
  maxSubscriptionsPerConnection?: number;
  /** Optional context factory override for subscriptions. */
  context?: (
    req: AxiomifyRequest,
    connectionParams?: Record<string, unknown>,
  ) => TContext | Promise<TContext>;
  /** Optional per-subscription DataLoader factory (inherits top-level `loaders` if omitted). */
  loaders?: (
    ctx: TContext,
    req: AxiomifyRequest,
  ) => TLoaders | Promise<TLoaders>;
}

interface ActiveSubscriptionState {
  initialized: boolean;
  closed: boolean;
  connectionParams?: Record<string, unknown>;
  connectionContext?: Record<string, unknown>;
  req: AxiomifyRequest;
  subscriptions: Map<string, AsyncIterator<unknown>>;
  pendingSubscriptions: Set<string>;
}

function formatSubErrors(errors: ReadonlyArray<GraphQLError>) {
  return errors.map((e) => ({
    message: e.message,
    locations: e.locations,
    path: e.path,
    extensions: e.extensions,
  }));
}

/**
 * Registers a `graphql-transport-ws` compliant WebSocket endpoint on `app.ws()`,
 * enforcing the exact same validation & abuse-prevention rules (depth, aliases,
 * fields, introspection, query/variables length limits) as HTTP operations.
 */
export function registerGraphQLSubscriptions<
  TContext = Record<string, unknown>,
  TLoaders = Record<string, unknown>,
>(
  app: Axiomify,
  config: {
    schema: GraphQLSchema;
    defaultPath: string;
    validationRules: ReadonlyArray<ValidationRule>;
    maxQueryLength: number;
    maxVariablesLength: number;
    loaders?: (
      ctx: TContext,
      req: AxiomifyRequest,
    ) => TLoaders | Promise<TLoaders>;
    options: GraphQLSubscriptionsOptions<TContext, TLoaders>;
  },
): void {
  const {
    schema,
    defaultPath,
    validationRules,
    maxQueryLength,
    maxVariablesLength,
    options,
  } = config;
  const wsPath = options.path ?? defaultPath;
  const maxSubs = options.maxSubscriptionsPerConnection ?? 16;
  const loadersFactory = options.loaders ?? config.loaders;

  const clientStates = new WeakMap<
    WsClient<RequestState>,
    ActiveSubscriptionState
  >();

  const cancelSubscription = async (
    state: ActiveSubscriptionState,
    id: string,
  ) => {
    state.pendingSubscriptions.delete(id);
    const iter = state.subscriptions.get(id);
    if (iter) {
      state.subscriptions.delete(id);
      if (typeof iter.return === 'function') {
        await iter.return().catch(() => {});
      }
    }
  };

  app.ws({
    path: wsPath,
    ...(options.plugins ? { plugins: options.plugins } : {}),
    open: (client, req) => {
      clientStates.set(client, {
        initialized: false,
        closed: false,
        req,
        subscriptions: new Map(),
        pendingSubscriptions: new Set(),
      });
    },
    message: async (client, raw) => {
      const state = clientStates.get(client);
      if (!state || state.closed) return;

      let msg: Record<string, unknown>;
      try {
        if (Buffer.isBuffer(raw)) {
          msg = JSON.parse(raw.toString('utf8'));
        } else if (typeof raw === 'string') {
          msg = JSON.parse(raw);
        } else if (raw && typeof raw === 'object') {
          msg = raw as Record<string, unknown>;
        } else {
          client.close();
          return;
        }
      } catch {
        client.send({
          type: 'error',
          payload: [{ message: 'Invalid JSON frame.' }],
        });
        return;
      }

      const type = msg.type;

      if (type === 'connection_init') {
        if (state.initialized) {
          client.close();
          return;
        }
        const connParams =
          msg.payload && typeof msg.payload === 'object'
            ? (msg.payload as Record<string, unknown>)
            : undefined;
        state.connectionParams = connParams;

        if (options.onConnect) {
          try {
            const res = await options.onConnect(connParams, state.req);
            if (res === false) {
              client.send({
                type: 'error',
                payload: [{ message: 'Connection rejected.' }],
              });
              client.close();
              return;
            }
            if (res && typeof res === 'object') {
              state.connectionContext = res;
            }
          } catch (err) {
            client.send({
              type: 'error',
              payload: [
                {
                  message:
                    process.env.NODE_ENV === 'production'
                      ? 'Forbidden'
                      : ((err as Error)?.message ?? 'Forbidden'),
                },
              ],
            });
            client.close();
            return;
          }
        }

        state.initialized = true;
        client.send({ type: 'connection_ack' });
        return;
      }

      if (type === 'ping') {
        client.send({
          type: 'pong',
          ...(msg.payload !== undefined ? { payload: msg.payload } : {}),
        });
        return;
      }

      if (type === 'complete') {
        if (typeof msg.id === 'string') {
          await cancelSubscription(state, msg.id);
        }
        return;
      }

      if (type !== 'subscribe') return;

      if (!state.initialized) {
        client.send({
          type: 'error',
          ...(typeof msg.id === 'string' ? { id: msg.id } : {}),
          payload: [{ message: 'Unauthorized: connection_init required.' }],
        });
        client.close();
        return;
      }

      const id = typeof msg.id === 'string' ? msg.id : '';
      if (!id) {
        client.send({
          type: 'error',
          payload: [{ message: 'Subscription frame missing "id".' }],
        });
        return;
      }

      if (state.subscriptions.has(id) || state.pendingSubscriptions.has(id)) {
        client.send({
          id,
          type: 'error',
          payload: [{ message: `Subscriber for ${id} already exists.` }],
        });
        return;
      }

      if (
        state.subscriptions.size + state.pendingSubscriptions.size >=
        maxSubs
      ) {
        client.send({
          id,
          type: 'error',
          payload: [
            {
              message: `Maximum concurrent subscriptions (${maxSubs}) exceeded.`,
            },
          ],
        });
        return;
      }

      const payload = (msg.payload ?? {}) as {
        query?: string;
        operationName?: string;
        variables?: Record<string, unknown>;
      };

      if (!payload.query || typeof payload.query !== 'string') {
        client.send({
          id,
          type: 'error',
          payload: [{ message: 'Missing "query" field.' }],
        });
        return;
      }

      if (payload.query.length > maxQueryLength) {
        client.send({
          id,
          type: 'error',
          payload: [
            {
              message: `Query exceeds maximum length of ${maxQueryLength} characters.`,
            },
          ],
        });
        return;
      }

      if (payload.variables !== undefined && payload.variables !== null) {
        if (JSON.stringify(payload.variables).length > maxVariablesLength) {
          client.send({
            id,
            type: 'error',
            payload: [
              {
                message: `Variables exceed maximum length of ${maxVariablesLength} characters.`,
              },
            ],
          });
          return;
        }
      }

      let document;
      try {
        document = parse(payload.query);
      } catch (err) {
        client.send({
          id,
          type: 'error',
          payload: [{ message: (err as Error).message }],
        });
        return;
      }

      const validationErrors = validate(schema, document, validationRules);
      if (validationErrors.length > 0) {
        client.send({
          id,
          type: 'error',
          payload: formatSubErrors(validationErrors),
        });
        return;
      }

      const opAst = getOperationAST(document, payload.operationName);
      if (opAst?.operation === 'subscription') {
        state.pendingSubscriptions.add(id);
        let subResult: unknown;
        try {
          let ctxValue: Record<string, unknown> = {
            ...(state.connectionContext ?? {}),
          };
          if (options.context) {
            const extra = await options.context(
              state.req,
              state.connectionParams,
            );
            ctxValue = { ...ctxValue, ...(extra as Record<string, unknown>) };
          }
          if (loadersFactory) {
            const loaders = await loadersFactory(
              ctxValue as TContext,
              state.req,
            );
            ctxValue = { ...ctxValue, loaders };
          }

          if (state.closed || !state.pendingSubscriptions.has(id)) {
            return;
          }

          subResult = await subscribe({
            schema,
            document,
            contextValue: ctxValue,
            operationName: payload.operationName,
            variableValues: payload.variables,
          });
        } finally {
          // Checked right below before deleting when still active; ensure cleanup on throw.
          if (subResult === undefined) {
            state.pendingSubscriptions.delete(id);
          }
        }

        const stillActive =
          !state.closed && state.pendingSubscriptions.delete(id);

        if (
          subResult &&
          typeof (subResult as AsyncIterable<unknown>)[Symbol.asyncIterator] ===
            'function'
        ) {
          const iterator = (subResult as AsyncIterable<unknown>)[
            Symbol.asyncIterator
          ]();
          if (!stillActive) {
            if (typeof iterator.return === 'function') {
              await iterator.return().catch(() => {});
            }
            return;
          }
          state.subscriptions.set(id, iterator);

          // Pump asynchronously so subsequent client frames (`complete`, `ping`)
          // are handled concurrently without blocking.
          void (async () => {
            try {
              while (
                !state.closed &&
                state.subscriptions.get(id) === iterator
              ) {
                const { value, done } = await iterator.next();
                if (
                  done ||
                  state.closed ||
                  state.subscriptions.get(id) !== iterator
                ) {
                  break;
                }
                client.send({ id, type: 'next', payload: value });
              }
              if (!state.closed && state.subscriptions.get(id) === iterator) {
                state.subscriptions.delete(id);
                client.send({ id, type: 'complete' });
              }
            } catch (err) {
              state.subscriptions.delete(id);
              if (!state.closed) {
                client.send({
                  id,
                  type: 'error',
                  payload: [{ message: (err as Error).message }],
                });
              }
            }
          })();
        } else if (stillActive) {
          const execRes = subResult as { errors?: ReadonlyArray<GraphQLError> };
          client.send({
            id,
            type: 'error',
            payload: execRes.errors
              ? formatSubErrors(execRes.errors)
              : [{ message: 'Subscription failed.' }],
          });
        }
      } else {
        let ctxValue: Record<string, unknown> = {
          ...(state.connectionContext ?? {}),
        };
        if (options.context) {
          const extra = await options.context(
            state.req,
            state.connectionParams,
          );
          ctxValue = { ...ctxValue, ...(extra as Record<string, unknown>) };
        }
        if (loadersFactory) {
          const loaders = await loadersFactory(ctxValue as TContext, state.req);
          ctxValue = { ...ctxValue, loaders };
        }
        if (state.closed) return;

        const execResult = await execute({
          schema,
          document,
          contextValue: ctxValue,
          operationName: payload.operationName,
          variableValues: payload.variables,
        });
        if (!state.closed) {
          client.send({ id, type: 'next', payload: execResult });
          client.send({ id, type: 'complete' });
        }
      }
    },
    close: (client) => {
      const state = clientStates.get(client);
      if (!state) return;
      state.closed = true;
      state.pendingSubscriptions.clear();
      for (const [id] of state.subscriptions) {
        void cancelSubscription(state, id);
      }
      void options.onDisconnect?.(state.req);
    },
  });
}
