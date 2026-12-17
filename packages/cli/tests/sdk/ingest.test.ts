import { describe, expect, it } from 'vitest';
import { ingestOpenApi } from '../../src/sdk/ingest/openapi';

describe('OpenAPI Ingestor', () => {
  it('should ingest a valid OpenAPI schema into an IRSchema', () => {
    const rawOpenApi = {
      openapi: '3.0.0',
      info: { title: 'Test API', version: '1.2.3' },
      paths: {
        '/users': {
          get: {
            operationId: 'listUsers',
            summary: 'List users',
            responses: {
              '200': {
                description: 'Success',
              },
            },
          },
        },
      },
    };

    const result = ingestOpenApi(rawOpenApi, {});

    expect(result.diagnostics).toHaveLength(0);
    expect(result.schema.info.title).toBe('Test API');
    expect(result.schema.info.version).toBe('1.2.3');

    expect(result.schema.endpoints).toHaveLength(1);
    expect(result.schema.endpoints[0].operationId).toBe('listUsers');
    expect(result.schema.endpoints[0].method).toBe('GET');
    expect(result.schema.endpoints[0].path).toBe('/users');
  });

  it('should auto-generate operationId if missing', () => {
    const rawOpenApi = {
      openapi: '3.0.0',
      info: { title: 'Test API', version: '1.0.0' },
      paths: {
        '/auto-id': {
          post: {
            responses: {
              '200': { description: 'Success' },
            },
          },
        },
      },
    };

    const result = ingestOpenApi(rawOpenApi, {});

    expect(result.schema.endpoints).toHaveLength(1);
    expect(result.schema.endpoints[0].operationId).toBe('postAuto-id');
  });
});

describe('Axiomify App Ingestor', () => {
  it('should ingest routes with Zod transforms and pipes without throwing', async () => {
    const { z } = await import('zod');
    const { ingestAxiomifyApp } =
      await import('../../src/sdk/ingest/axiomify-app');

    const mockApp = {
      registeredRoutes: [
        {
          method: 'GET',
          path: '/api/v1/mobility/drivers/viewport',
          schema: {
            query: z.object({
              minLongitude: z
                .string()
                .transform(Number)
                .pipe(z.number().min(-180).max(180)),
              minLatitude: z
                .string()
                .transform(Number)
                .pipe(z.number().min(-90).max(90)),
              cityId: z.string().optional(),
              availableOnly: z
                .string()
                .optional()
                .transform((val) => val === 'true'),
              limit: z
                .string()
                .optional()
                .transform((val) => (val ? Number(val) : 100))
                .pipe(z.number().int().min(1).max(500)),
            }),
            response: z.object({
              success: z.boolean(),
              count: z
                .number()
                .transform((n) => String(n))
                .optional(),
            }),
          },
        },
      ],
    };

    const result = ingestAxiomifyApp(mockApp as any, {
      title: 'Mobility API',
      version: '1.0.0',
    });

    expect(result.schema.endpoints).toHaveLength(1);
    const ep = result.schema.endpoints[0];
    expect(ep.path).toBe('/api/v1/mobility/drivers/viewport');
    expect(ep.method).toBe('GET');
    expect(ep.queryParams.length).toBe(5);

    const minLon = ep.queryParams.find((p) => p.name === 'minLongitude');
    expect(minLon).toBeDefined();
    expect(minLon?.type).toBeDefined();

    const availableOnly = ep.queryParams.find(
      (p) => p.name === 'availableOnly',
    );
    expect(availableOnly).toBeDefined();
    expect(availableOnly?.required).toBe(false);

    expect(ep.responses['200']).toBeDefined();
  });
});
