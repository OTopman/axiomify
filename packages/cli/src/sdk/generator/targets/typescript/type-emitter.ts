/**
 * TypeScript Type Emitter.
 *
 * Emits TypeScript interfaces, type aliases, and enums from IR nodes.
 */
import { TypeGraph } from '../../../ir/type-graph';
import type { IRSchema, IRType, IRTypeRef } from '../../../ir/types';
import { Emitter } from '../../emitter';
import {
  assertSafeIdentifier,
  escapeDocComment,
  escapeDoubleQuoted,
  escapeSingleQuoted,
} from '../../sanitize';

export class TsTypeEmitter {
  constructor(
    private schema: IRSchema,
    private graph: TypeGraph,
  ) {}

  emitAll(): string {
    const emitter = new Emitter();
    const sortedIds = this.graph.topologicalSort();

    // Import runtime types if needed (e.g. for binary/date handling)
    // emitter.line(`import type { Binary, DateTime } from '@axiomify/sdk-runtime';`);
    // emitter.line();

    for (const id of sortedIds) {
      const type = this.schema.types.get(id);
      if (type) {
        this.emitType(emitter, type);
        emitter.line();
      }
    }

    return emitter.toString();
  }

  private emitType(emitter: Emitter, type: IRType): void {
    const typeId = assertSafeIdentifier(type.id, 'type', 'js');
    if (type.description)
      this.emitDoc(emitter, type.description, type.deprecated);

    const formatProp = (name: string) =>
      /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)
        ? name
        : `'${escapeSingleQuoted(name)}'`;

    switch (type.kind) {
      case 'object':
        emitter.block(`export interface ${typeId} {`, `}`, () => {
          for (const field of type.fields) {
            if (field.description)
              this.emitDoc(emitter, field.description, field.deprecated);
            const q = field.required ? '' : '?';
            const ro = field.readOnly ? 'readonly ' : '';
            emitter.line(
              `${ro}${formatProp(field.name)}${q}: ${this.renderTypeRef(field.type)};`,
            );
          }
          if (type.additionalProperties) {
            const valType =
              typeof type.additionalProperties === 'boolean'
                ? 'any'
                : this.renderTypeRef(type.additionalProperties);
            emitter.line(`[key: string]: ${valType};`);
          }
        });
        break;

      case 'enum':
        if (type.valueType === 'number') {
          // TypeScript enums with numeric values
          emitter.block(`export enum ${typeId} {`, `}`, () => {
            for (const v of type.values) {
              if (v.description)
                this.emitDoc(emitter, v.description, v.deprecated);
              const numVal = Number(v.value);
              if (!Number.isFinite(numVal)) {
                throw new Error(`Invalid numeric enum value: ${v.value}`);
              }
              emitter.line(`${formatProp(v.name)} = ${numVal},`);
            }
          });
        } else {
          emitter.block(`export enum ${typeId} {`, `}`, () => {
            for (const v of type.values) {
              if (v.description)
                this.emitDoc(emitter, v.description, v.deprecated);
              emitter.line(
                `${formatProp(v.name)} = "${escapeDoubleQuoted(String(v.value))}",`,
              );
            }
          });
        }
        break;

      case 'union':
        emitter.line(
          `export type ${typeId} = ${type.members.map((m) => this.renderTypeRef(m)).join(' | ')};`,
        );
        break;

      case 'intersection':
        emitter.line(
          `export type ${typeId} = ${type.members.map((m) => this.renderTypeRef(m)).join(' & ')};`,
        );
        break;

      case 'array':
        emitter.line(
          `export type ${typeId} = ${this.renderTypeRef(type.items)}[];`,
        );
        break;

      case 'scalar':
        emitter.line(
          `export type ${typeId} = ${this.renderScalar(type.scalar)};`,
        );
        break;

      case 'map':
        emitter.line(
          `export type ${typeId} = Record<string, ${this.renderTypeRef(type.valueType)}>;`,
        );
        break;

      case 'tuple':
        emitter.line(
          `export type ${typeId} = [${type.elements.map((e) => this.renderTypeRef(e)).join(', ')}];`,
        );
        break;

      case 'literal':
        const val =
          typeof type.value === 'string'
            ? `"${escapeDoubleQuoted(type.value)}"`
            : typeof type.value === 'number' || typeof type.value === 'boolean'
              ? String(type.value)
              : JSON.stringify(type.value);
        emitter.line(`export type ${typeId} = ${val};`);
        break;
    }
  }

  private renderTypeRef(ref: IRTypeRef): string {
    let t = 'any';
    if (ref.ref) t = assertSafeIdentifier(ref.ref, 'type ref', 'js');
    else if (ref.inline) {
      if (ref.inline.kind === 'scalar')
        t = this.renderScalar(ref.inline.scalar);
      else if (ref.inline.kind === 'array')
        t = `${this.renderTypeRef(ref.inline.items)}[]`;
      // Other inlines should have been named by the normalizer, or we render them inline here.
      // For simplicity, fallback to any if not handled.
    }

    if (ref.isArray) t = `${t}[]`;
    if (ref.nullable) t = `${t} | null`;
    return t;
  }

  private renderScalar(s: string): string {
    switch (s) {
      case 'integer':
      case 'number':
        return 'number';
      case 'boolean':
        return 'boolean';
      case 'null':
        return 'null';
      case 'date':
      case 'datetime':
      case 'uuid':
      case 'uri':
      case 'email':
      case 'string':
        return 'string';
      case 'binary':
        return 'Blob'; // Or Uint8Array depending on runtime choice
      case 'bigint':
        return 'bigint';
      case 'void':
        return 'void';
      default:
        return 'any';
    }
  }

  private emitDoc(emitter: Emitter, text: string, deprecated?: boolean): void {
    emitter.line('/**');
    for (const l of escapeDocComment(text).split('\n')) {
      emitter.line(` * ${l}`);
    }
    if (deprecated) emitter.line(' * @deprecated');
    emitter.line(' */');
  }
}
