import { Command } from 'commander';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildPublishSteps,
  registerSdkPublishCommand,
  runSdkPublish,
  validateRegistryUrl,
} from '../../src/commands/sdk/publish';
import {
  escapeDartString,
  escapeDocComment,
  escapeKotlinString,
  escapePythonDocstring,
  escapeSwiftString,
  escapeTemplateLiteral,
} from '../../src/sdk/generator/sanitize';
import { DartTypeEmitter } from '../../src/sdk/generator/targets/dart/type-emitter';
import { GoTypeEmitter } from '../../src/sdk/generator/targets/go/type-emitter';
import { KotlinTypeEmitter } from '../../src/sdk/generator/targets/kotlin/type-emitter';
import { PythonTypeEmitter } from '../../src/sdk/generator/targets/python/type-emitter';
import { SwiftTypeEmitter } from '../../src/sdk/generator/targets/swift/type-emitter';
import { TsTypeEmitter } from '../../src/sdk/generator/targets/typescript/type-emitter';
import { TypeGraph } from '../../src/sdk/ir/type-graph';
import type { IRSchema, IRType } from '../../src/sdk/ir/types';

function makeRichSchema(): { schema: IRSchema; graph: TypeGraph } {
  const types = new Map<string, IRType>();
  const add = (t: IRType) => types.set(t.id, t);

  add({
    id: 'Item',
    kind: 'object',
    description: 'An item */ safe',
    fields: [
      {
        name: 'id',
        type: { inline: { id: '_s', kind: 'scalar', scalar: 'string' } },
        required: true,
        readOnly: true,
        description: 'Item id',
      },
      {
        name: 'x-tags',
        type: {
          inline: {
            id: '_a',
            kind: 'array',
            items: { inline: { id: '_s2', kind: 'scalar', scalar: 'string' } },
          },
        },
        required: false,
      },
    ],
    additionalProperties: {
      inline: { id: '_n', kind: 'scalar', scalar: 'number' },
    },
  });
  add({
    id: 'Status',
    kind: 'enum',
    valueType: 'string',
    description: 'Status enum',
    values: [
      { name: 'Active', value: 'active$1\\x', description: 'Active state' },
      { name: 'Paused', value: 'paused' },
    ],
  });
  add({
    id: 'Priority',
    kind: 'enum',
    valueType: 'number',
    values: [
      { name: 'Low', value: 1, description: 'Low priority' },
      { name: 'High', value: 2 },
    ],
  });
  add({
    id: 'PayloadUnion',
    kind: 'union',
    members: [
      { ref: 'Item' },
      { inline: { id: '_u', kind: 'scalar', scalar: 'integer' } },
    ],
  });
  add({
    id: 'Combined',
    kind: 'intersection',
    members: [{ ref: 'Item' }, { ref: 'Status' }],
  });
  add({
    id: 'ItemList',
    kind: 'array',
    items: { ref: 'Item' },
  });
  add({
    id: 'ScoreScalar',
    kind: 'scalar',
    scalar: 'number',
  });
  add({
    id: 'MetadataMap',
    kind: 'map',
    valueType: { inline: { id: '_b', kind: 'scalar', scalar: 'boolean' } },
  });
  add({
    id: 'CoordsTuple',
    kind: 'tuple',
    elements: [
      { inline: { id: '_t1', kind: 'scalar', scalar: 'number' } },
      { inline: { id: '_t2', kind: 'scalar', scalar: 'string' } },
    ],
  });
  add({
    id: 'KindLiteral',
    kind: 'literal',
    value: 'v1',
  });
  add({
    id: 'NumLiteral',
    kind: 'literal',
    value: 42,
  });

  const schema: IRSchema = {
    version: '1.0.0',
    title: 'Test API',
    types,
    operations: [],
    servers: [],
    securitySchemes: {},
  } as unknown as IRSchema;

  const graph = TypeGraph.fromSchema(schema);
  return { schema, graph };
}

describe('CLI SDK sanitize & multi-target type emitters', () => {
  it('escapes backslashes before quotes and interpolation tokens in Dart/Kotlin/Swift/JS', () => {
    expect(escapeDartString("a\\b'c$d")).toBe("a\\\\b\\'c\\$d");
    expect(escapeKotlinString('a\\b"c$d')).toBe('a\\\\b\\"c\\$d');
    expect(escapeSwiftString('a\\(x)"')).toBe('a\\\\(x)\\"');
    expect(escapeTemplateLiteral('a\\`b${c}')).toBe('a\\\\\\`b\\${c}');
    expect(escapeDocComment('foo */ bar')).toBe('foo *\\/ bar');
    expect(escapePythonDocstring('a\\"""b')).toBe('a\\\\\\"\\"\\"b');
  });

  it('emits all IR type kinds across TypeScript, Python, Swift, and Dart', () => {
    const { schema, graph } = makeRichSchema();

    const tsOut = new TsTypeEmitter(schema, graph).emitAll();
    expect(tsOut).toContain('export enum Priority');
    expect(tsOut).toContain('export enum Status');
    expect(tsOut).toContain('export type PayloadUnion = Item | number;');
    expect(tsOut).toContain('export type Combined = Item & Status;');
    expect(tsOut).toContain('export type ItemList = Item[];');
    expect(tsOut).toContain(
      'export type MetadataMap = Record<string, boolean>;',
    );
    expect(tsOut).toContain('export type CoordsTuple = [number, string];');
    expect(tsOut).toContain('export type KindLiteral = "v1";');
    expect(tsOut).toContain('export type NumLiteral = 42;');

    const pyOut = new PythonTypeEmitter(schema, graph).emitAll();
    expect(pyOut).toContain('class Priority(int, Enum):');
    expect(pyOut).toContain('PayloadUnion = Union["Item", int]');
    expect(pyOut).toContain('Combined = Any');
    expect(pyOut).toContain('ItemList = List["Item"]');
    expect(pyOut).toContain('MetadataMap = Dict[str, bool]');
    expect(pyOut).toContain('CoordsTuple = tuple[float, str]');

    const swiftOut = new SwiftTypeEmitter(schema, graph).emitAll();
    expect(swiftOut).toContain('public enum PayloadUnion: Codable');
    expect(swiftOut).toContain(
      'public typealias Combined = [String: AnyCodable]',
    );
    expect(swiftOut).toContain('public typealias ItemList = [Item]');
    expect(swiftOut).toContain('public typealias MetadataMap = [String: Bool]');
    expect(swiftOut).toContain('public typealias CoordsTuple = [AnyCodable]');

    const dartOut = new DartTypeEmitter(schema, graph).emitAll();
    expect(dartOut).toContain('class PayloadUnion with _$PayloadUnion');
    expect(dartOut).toContain('typedef Combined = Map<String, dynamic>;');
    expect(dartOut).toContain('typedef ItemList = List<Item>;');
    expect(dartOut).toContain('typedef MetadataMap = Map<String, bool>;');
    expect(dartOut).toContain('typedef CoordsTuple = List<dynamic>;');

    const goOut = new GoTypeEmitter(schema, graph, 'sdk').emitAll();
    expect(goOut).toContain('package sdk');
    expect(goOut).toContain('type PayloadUnion struct');
    expect(goOut).toContain('type ItemList []Item');
    expect(goOut).toContain('type MetadataMap interface{}');

    const ktOut = new KotlinTypeEmitter(
      schema,
      graph,
      'com.acme.sdk',
    ).emitAll();
    expect(ktOut).toContain('package com.acme.sdk');
    expect(ktOut).toContain('enum class Status');
    expect(ktOut).toContain('typealias ItemList = List<Item>');
    expect(ktOut).toContain('typealias MetadataMap =');

    // Invalid numeric enum value throws in TypeScript emitter
    const badTypes = new Map<string, IRType>([
      [
        'BadEnum',
        {
          id: 'BadEnum',
          kind: 'enum',
          valueType: 'number',
          values: [{ name: 'Oops', value: 'NaN' as any }],
        },
      ],
    ]);
    const badSchema = { ...schema, types: badTypes };
    expect(() =>
      new TsTypeEmitter(badSchema, TypeGraph.fromSchema(badSchema)).emitAll(),
    ).toThrow(/Invalid numeric enum value/);
  });
});

describe('CLI SDK publish command & steps', () => {
  it('builds publish steps for go, kotlin, swift, dart, and rejects invalid targets/registries', () => {
    expect(validateRegistryUrl('https://registry.npmjs.org')).toBe(
      'https://registry.npmjs.org/',
    );
    expect(() => validateRegistryUrl('ftp://bad.example.com')).toThrow(
      /http:\/\/ or https:\/\//,
    );
    expect(() => validateRegistryUrl('https://bad url')).toThrow(
      /whitespace or control/,
    );
    expect(buildPublishSteps('go', undefined, 'v2.0.0')).toEqual([
      { cmd: 'git', args: ['tag', 'v2.0.0'] },
      { cmd: 'git', args: ['push', 'origin', 'v2.0.0'] },
    ]);
    expect(buildPublishSteps('kotlin')).toEqual([
      { cmd: './gradlew', args: ['publish'] },
    ]);
    expect(buildPublishSteps('swift')).toEqual([
      { cmd: 'pod', args: ['trunk', 'push'] },
    ]);
    expect(buildPublishSteps('dart')).toEqual([
      { cmd: 'dart', args: ['pub', 'publish', '--force'] },
    ]);
    expect(() => buildPublishSteps('unknown-lang')).toThrow(
      /Unsupported publish target/,
    );
  });

  it('handles dry-run, live cancel, non-TTY rejection, and live execution across target dirs', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'axiomify-sdk-pub-'));
    try {
      mkdirSync(join(tmp, 'generated-sdks', 'typescript'), { recursive: true });

      expect(await runSdkPublish({ dryRun: true }, tmp)).toBe(true);

      // Live cancelled via confirmFn
      const cancelled = await runSdkPublish(
        {
          dryRun: false,
          yes: false,
          confirmFn: async () => false,
        },
        tmp,
      );
      expect(cancelled).toBe(false);

      // Non-TTY defaultConfirm throws when yes is false
      const prevIn = process.stdin.isTTY;
      const prevOut = process.stdout.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', {
        value: false,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: false,
        configurable: true,
      });
      try {
        await expect(
          runSdkPublish({ dryRun: false, yes: false }, tmp),
        ).rejects.toThrow(/interactive TTY/);
      } finally {
        Object.defineProperty(process.stdin, 'isTTY', {
          value: prevIn,
          configurable: true,
        });
        Object.defineProperty(process.stdout, 'isTTY', {
          value: prevOut,
          configurable: true,
        });
      }

      // Live execution with --yes runs execStepFn only for existing dirs
      const executed: Array<{ cmd: string; cwd: string }> = [];
      const ok = await runSdkPublish(
        {
          dryRun: false,
          yes: true,
          registry: 'https://npm.example.com',
          execStepFn: async (step, cwd) => {
            executed.push({ cmd: step.cmd, cwd });
          },
        },
        tmp,
      );
      expect(ok).toBe(true);
      expect(executed).toEqual([
        { cmd: 'npm', cwd: join(tmp, 'generated-sdks', 'typescript') },
      ]);

      // Register commander subcommand cleanly
      const prog = new Command();
      registerSdkPublishCommand(prog);
      expect(prog.commands.some((c) => c.name() === 'publish')).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
