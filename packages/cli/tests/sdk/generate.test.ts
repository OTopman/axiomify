import { Axiomify } from '@axiomify/core';
import { BaseClient } from '@axiomify/sdk-runtime';
import { createTestClient } from '@axiomify/testing';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSdk } from '../../src/commands/sdk/generate';
import { TypeScriptGenerator } from '../../src/sdk/generator/targets/typescript';
import type { IRSchema } from '../../src/sdk/ir/types';

describe('SDK Generation CLI Command', () => {
  let consoleErrorSpy: any;
  let processExitSpy: any;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code?: string | number | null | undefined) => {
        throw new Error(`process.exit called with ${code}`);
      });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should reject output directory outside project root when exitOnError is false', async () => {
    const success = await generateSdk({
      input: 'valid.json',
      target: ['typescript'],
      output: '../outside-directory',
      exitOnError: false,
    });

    expect(success).toBe(false);
    expect(consoleErrorSpy).toHaveBeenCalled();
    expect(consoleErrorSpy.mock.calls[0][0]).toContain(
      'must be contained within the project root directory',
    );
    expect(processExitSpy).not.toHaveBeenCalled();
  });

  it('should call process.exit(1) on output directory outside project root by default', async () => {
    await expect(
      generateSdk({
        input: 'valid.json',
        target: ['typescript'],
        output: '/absolute/path/outside',
      }),
    ).rejects.toThrow('process.exit called with 1');

    expect(consoleErrorSpy).toHaveBeenCalled();
    expect(consoleErrorSpy.mock.calls[0][0]).toContain(
      'must be contained within the project root directory',
    );
  });

  it('should permit output directory inside project root', async () => {
    // We expect it to try reading the input file (ingestion step) and fail because the file doesn't exist.
    // This confirms it passed the containment check and proceeded to the ingestion step.
    const success = await generateSdk({
      input: 'nonexistent-input-file.json',
      target: ['typescript'],
      output: './inside-directory',
      exitOnError: false,
    });

    expect(success).toBe(false);
    // It should have logged "Ingestion failed" because the input file doesn't exist.
    expect(consoleErrorSpy).toHaveBeenCalled();
    expect(consoleErrorSpy.mock.calls[0][0]).toContain('Ingestion failed');
    expect(consoleErrorSpy.mock.calls[0][0]).not.toContain(
      'must be contained within the project root directory',
    );
  });
});

describe('generated TypeScript SDK contract', () => {
  it('drives requests through the API and validates the returned contract', async () => {
    const schema: IRSchema = {
      info: { title: 'Tasks API', version: '1.0.0' },
      types: new Map(),
      securitySchemes: new Map(),
      servers: [],
      globalSecurity: [],
      events: [],
      reactiveContracts: [],
      endpoints: [
        {
          operationId: 'createTask',
          method: 'POST',
          path: '/api/v1/tasks',
          description: '',
          tags: [],
          transport: 'rest',
          parameters: [],
          pathParams: [],
          queryParams: [],
          headerParams: [],
          requestBody: {
            required: true,
            contentType: 'application/json',
            type: {
              inline: { kind: 'scalar', id: 'CreateBody', scalar: 'any' },
            },
          },
          responses: {
            201: {
              statusCode: '201',
              description: 'Created',
              type: { inline: { kind: 'scalar', id: 'Task', scalar: 'any' } },
            },
          },
          successResponse: '201',
          security: [],
        },
      ],
    };

    const files = await new TypeScriptGenerator(schema, {
      packageName: 'tasks-sdk',
      outputDir: '/tmp/tasks-sdk',
    }).generate();
    const generatedClient = files.find((file) => file.path === 'client.ts');
    const generatedPkg = files.find((file) => file.path === 'package.json');
    expect(generatedPkg).toBeDefined();
    expect(JSON.parse(generatedPkg!.content).dependencies.zod).toBe('^4.0.0');

    const v3Files = await new TypeScriptGenerator(schema, {
      packageName: 'tasks-sdk-v3',
      outputDir: '/tmp/tasks-sdk-v3',
      zodVersion: '^3.22.0',
    }).generate();
    const v3Pkg = v3Files.find((file) => file.path === 'package.json');
    expect(JSON.parse(v3Pkg!.content).dependencies.zod).toBe('^3.22.0');

    expect(generatedClient?.content).toContain('async createTask(');
    expect(generatedClient?.content).toContain("method: 'POST'");
    expect(generatedClient?.content).toContain('path: `/api/v1/tasks`');
    expect(generatedClient?.content).toContain('body: request.body');

    const app = new Axiomify();
    app.route({
      method: 'POST',
      path: '/api/v1/tasks',
      handler: (req, res) => {
        const body = req.body as { title: string };
        res.status(201).send({ id: 'task-1', title: body.title });
      },
    });
    const testClient = createTestClient(app);
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const response = await testClient.inject({
          method: init?.method as 'POST',
          url: `${url.pathname}${url.search}`,
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        let envelope: unknown = response.body;
        if (typeof envelope === 'string') {
          try {
            envelope = JSON.parse(envelope);
          } catch {
            // Preserve non-JSON test responses as-is.
          }
        }
        const payload =
          envelope && typeof envelope === 'object' && 'data' in envelope
            ? (envelope as { data: unknown }).data
            : envelope;
        return new Response(JSON.stringify(payload), {
          status: response.statusCode,
          headers: { 'content-type': 'application/json' },
        });
      },
    );

    const moduleSource = generatedClient!.content
      .replace(
        "import { BaseClient, WebSocketClient, type ClientConfig, type WebSocketClientOptions } from '@axiomify/sdk-runtime';",
        '',
      )
      .replace("import type * as Types from './types';", '');
    const javascript = ts.transpile(moduleSource, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    });
    const generatedModule = { exports: {} as Record<string, unknown> };
    new Function('BaseClient', 'module', 'exports', javascript)(
      BaseClient,
      generatedModule,
      generatedModule.exports,
    );
    const GeneratedClient = generatedModule.exports.ApiClient as new (config: {
      baseUrl: string;
      fetch: typeof fetch;
    }) => {
      createTask(request: { body: { title: string } }): Promise<unknown>;
    };
    const sdk = new GeneratedClient({ baseUrl: 'http://axiomify.test', fetch });
    await expect(
      sdk.createTask({ body: { title: 'SDK contract' } }),
    ).resolves.toEqual({
      id: 'task-1',
      title: 'SDK contract',
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('percent-encodes path parameters and escapes comments/strings across SDK emitters', async () => {
    const { JsClientEmitter } =
      await import('../../src/sdk/generator/targets/javascript/client-emitter');
    const { PythonClientEmitter } =
      await import('../../src/sdk/generator/targets/python/client-emitter');
    const { GoClientEmitter } =
      await import('../../src/sdk/generator/targets/go/client-emitter');
    const { DartClientEmitter } =
      await import('../../src/sdk/generator/targets/dart/client-emitter');
    const { SwiftClientEmitter } =
      await import('../../src/sdk/generator/targets/swift/client-emitter');
    const { KotlinClientEmitter } =
      await import('../../src/sdk/generator/targets/kotlin/client-emitter');

    const schema: IRSchema = {
      info: { title: 'Test', version: '1.0.0' },
      types: new Map(),
      securitySchemes: new Map(),
      servers: [],
      globalSecurity: [],
      events: [],
      reactiveContracts: [],
      endpoints: [
        {
          operationId: 'getUser',
          method: 'GET',
          path: '/users/{userId}',
          summary: 'Fetch user */ alert(1) """',
          description: '',
          tags: [],
          transport: 'rest',
          parameters: [],
          pathParams: [
            {
              name: 'userId',
              in: 'path',
              required: true,
              type: {
                inline: { kind: 'scalar', id: 'userId', scalar: 'string' },
              },
            },
          ],
          queryParams: [],
          headerParams: [],
          responses: {},
          security: [],
        },
      ],
    };

    const tsOut = await new TypeScriptGenerator(schema, {
      packageName: 'test-sdk',
      outputDir: '/tmp/test-sdk',
    }).generate();
    const tsClient = tsOut.find((f) => f.path === 'client.ts')!.content;
    expect(tsClient).toContain('encodeURIComponent(String(request.userId))');
    expect(tsClient).not.toContain('Fetch user */');

    const jsClient = new JsClientEmitter(schema).emitAll();
    expect(jsClient).toContain('encodeURIComponent(String(request.userId))');
    expect(jsClient).not.toContain('Fetch user */');

    const pyClient = new PythonClientEmitter(schema).emitAll();
    expect(pyClient).toContain("quote(str(user_id), safe='')");
    expect(pyClient).not.toContain('alert(1) """');

    const goClient = new GoClientEmitter(schema, 'sdk').emitAll();
    expect(goClient).toContain('url.PathEscape');

    const dartClient = new DartClientEmitter(schema).emitAll();
    expect(dartClient).toContain('Uri.encodeComponent');

    const swiftClient = new SwiftClientEmitter(schema).emitAll();
    expect(swiftClient).toContain('addingPercentEncoding');

    const ktClient = new KotlinClientEmitter(
      schema,
      'com.example.sdk',
    ).emitAll();
    expect(ktClient).toContain('@Path(value = "userId", encoded = false)');
  });

  it('rejects unsafe type identifiers and escapes adversarial literals across type, validator, hook, and WS emitters', async () => {
    const { TypeGraph } = await import('../../src/sdk/ir/type-graph');
    const { TsTypeEmitter } =
      await import('../../src/sdk/generator/targets/typescript/type-emitter');
    const { TsValidatorEmitter } =
      await import('../../src/sdk/generator/targets/typescript/validator-emitter');
    const { TsReactQueryEmitter } =
      await import('../../src/sdk/generator/targets/typescript/react-query-emitter');
    const { PythonTypeEmitter } =
      await import('../../src/sdk/generator/targets/python/type-emitter');
    const { GoTypeEmitter } =
      await import('../../src/sdk/generator/targets/go/type-emitter');
    const { DartTypeEmitter } =
      await import('../../src/sdk/generator/targets/dart/type-emitter');
    const { KotlinTypeEmitter } =
      await import('../../src/sdk/generator/targets/kotlin/type-emitter');
    const { SwiftTypeEmitter } =
      await import('../../src/sdk/generator/targets/swift/type-emitter');

    const badTypeSchema: IRSchema = {
      info: { title: 'Bad', version: '1.0.0' },
      types: new Map([
        [
          'Evil { inject() }',
          { kind: 'scalar', id: 'Evil { inject() }', scalar: 'string' },
        ],
      ]),
      securitySchemes: new Map(),
      servers: [],
      globalSecurity: [],
      events: [],
      reactiveContracts: [],
      endpoints: [],
    };
    const badGraph = TypeGraph.fromSchema(badTypeSchema);
    expect(() => new TsTypeEmitter(badTypeSchema, badGraph).emitAll()).toThrow(
      /Unsafe type identifier/,
    );
    expect(() =>
      new TsValidatorEmitter(badTypeSchema, badGraph).emitAll(),
    ).toThrow(/Unsafe type identifier/);
    expect(() =>
      new PythonTypeEmitter(badTypeSchema, badGraph).emitAll(),
    ).toThrow(/Unsafe type identifier/);
    expect(() =>
      new GoTypeEmitter(badTypeSchema, badGraph, 'sdk').emitAll(),
    ).toThrow(/Unsafe type identifier/);
    expect(() =>
      new DartTypeEmitter(badTypeSchema, badGraph).emitAll(),
    ).toThrow(/Unsafe type identifier/);
    expect(() =>
      new KotlinTypeEmitter(badTypeSchema, badGraph, 'com.sdk').emitAll(),
    ).toThrow(/Unsafe type identifier/);
    expect(() =>
      new SwiftTypeEmitter(badTypeSchema, badGraph).emitAll(),
    ).toThrow(/Unsafe type identifier/);

    const advSchema: IRSchema = {
      info: { title: 'Adversarial', version: '1.0.0' },
      types: new Map([
        [
          'Payload',
          {
            kind: 'object',
            id: 'Payload',
            description: 'Doc */ exploit() """',
            fields: [
              {
                name: "x'; exploit() $var \\(oops)",
                required: true,
                type: {
                  inline: { kind: 'scalar', id: 'x', scalar: 'string' },
                },
              },
            ],
          },
        ],
        [
          'Status',
          {
            kind: 'enum',
            id: 'Status',
            valueType: 'string',
            values: [{ name: 'BAD', value: 'a" + $x + \\(y) //' }],
          },
        ],
      ]),
      securitySchemes: new Map(),
      servers: [],
      globalSecurity: [],
      events: [
        {
          name: "ping'); exploit();//",
          channel: '/ws/${injected}',
          direction: 'bidirectional',
          description: '',
          payload: { ref: 'Payload' },
        },
      ],
      reactiveContracts: [],
      endpoints: [
        {
          operationId: 'get"Item; exploit()',
          method: 'GET',
          path: '/items',
          description: '',
          tags: [],
          transport: 'rest',
          parameters: [],
          pathParams: [],
          queryParams: [],
          headerParams: [],
          responses: {},
          security: [],
        },
      ],
    };

    const tsOut = await new TypeScriptGenerator(advSchema, {
      packageName: 'adv-sdk',
      outputDir: '/tmp/adv-sdk',
    }).generate();
    const tsTypes = tsOut.find((f) => f.path === 'types.ts')!.content;
    const tsClient = tsOut.find((f) => f.path === 'client.ts')!.content;
    const tsVal = tsOut.find((f) => f.path === 'validators.ts')!.content;
    const tsHooks = tsOut.find((f) => f.path === 'hooks.ts')!.content;

    expect(tsTypes).toContain('*\\/');
    expect(tsTypes).toContain("'x\\';");
    expect(tsTypes).toContain('"a\\" + $x + \\\\(y) //"');
    expect(tsVal).toContain('z.object({');
    expect(tsVal).toContain("\\\\(oops)': z.string()");
    expect(tsClient).toContain('public onPingExploit(');
    expect(tsClient).toContain("event: 'ping\\'); exploit();//'");
    expect(tsHooks).toContain('useGet_Item__exploit__(');
    expect(tsHooks).toContain('"get\\"Item; exploit()"');

    const g = TypeGraph.fromSchema(advSchema);
    const pyTypes = new PythonTypeEmitter(advSchema, g).emitAll();
    expect(pyTypes).toContain('\\"\\"\\"');

    const goTypes = new GoTypeEmitter(advSchema, g, 'sdk').emitAll();
    expect(goTypes).toContain('`json:"');

    const dartTypes = new DartTypeEmitter(advSchema, g).emitAll();
    expect(dartTypes).toContain('\\$var');

    const ktTypes = new KotlinTypeEmitter(advSchema, g, 'com.sdk').emitAll();
    expect(ktTypes).toContain('\\$x');

    const swiftTypes = new SwiftTypeEmitter(advSchema, g).emitAll();
    expect(swiftTypes).toContain('\\\\(y)');
    expect(swiftTypes).toContain('\\\\(oops)');

    expect(new TsReactQueryEmitter(advSchema).emitAll()).toContain(
      'this.client.get_Item__exploit__()',
    );
  });
});
