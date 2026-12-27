/**
 * TypeScript Zod Validator Emitter.
 *
 * Emits Zod validation schemas for all types in the IR schema.
 */
import { TypeGraph } from '../../../ir/type-graph';
import type { IRSchema, IRType, IRTypeRef } from '../../../ir/types';
import { Emitter } from '../../emitter';
import {
  assertSafeIdentifier,
  escapeDoubleQuoted,
  escapeSingleQuoted,
} from '../../sanitize';

export class TsValidatorEmitter {
  constructor(
    private schema: IRSchema,
    private graph: TypeGraph,
  ) {}

  emitAll(): string {
    const emitter = new Emitter();
    const sortedIds = this.graph.topologicalSort();

    emitter.line(`import { z } from 'zod';`);
    emitter.line();

    for (const id of sortedIds) {
      const type = this.schema.types.get(id);
      if (type) {
        this.emitValidator(emitter, type);
        emitter.line();
      }
    }

    return emitter.toString();
  }

  private emitValidator(emitter: Emitter, type: IRType): void {
    const typeId = assertSafeIdentifier(type.id, 'type', 'js');
    const formatProp = (name: string) =>
      /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)
        ? name
        : `'${escapeSingleQuoted(name)}'`;
    switch (type.kind) {
      case 'object':
        emitter.block(
          `export const ${typeId}Schema = z.object({`,
          `});`,
          () => {
            for (const field of type.fields) {
              const zodChain = this.renderZodChain(field.type);
              const req = field.required ? '' : '.optional()';
              emitter.line(`${formatProp(field.name)}: ${zodChain}${req},`);
            }
          },
        );
        break;

      case 'enum':
        emitter.line(
          `export const ${typeId}Schema = z.union([${type.values
            .map((v: any) =>
              typeof v.value === 'string'
                ? `z.literal("${escapeDoubleQuoted(v.value)}")`
                : `z.literal(${Number(v.value)})`,
            )
            .join(', ')}]);`,
        );
        break;

      case 'union':
        emitter.line(
          `export const ${typeId}Schema = z.union([${type.members.map((m: any) => this.renderZodChain(m)).join(', ')}]);`,
        );
        break;

      case 'intersection':
        emitter.line(
          `export const ${typeId}Schema = z.intersection(${type.members.map((m: any) => this.renderZodChain(m)).join(', ')});`,
        );
        break;

      case 'array':
        emitter.line(
          `export const ${typeId}Schema = z.array(${this.renderZodChain(type.items)});`,
        );
        break;

      case 'scalar':
        emitter.line(
          `export const ${typeId}Schema = ${this.renderScalarZod(type.scalar)};`,
        );
        break;

      default:
        emitter.line(`export const ${typeId}Schema = z.any();`);
        break;
    }
  }

  private renderZodChain(ref: IRTypeRef): string {
    let t = 'z.any()';
    if (ref.ref) t = `${assertSafeIdentifier(ref.ref, 'type ref', 'js')}Schema`;
    else if (ref.inline) {
      if (ref.inline.kind === 'scalar')
        t = this.renderScalarZod(ref.inline.scalar);
      else if (ref.inline.kind === 'array')
        t = `z.array(${this.renderZodChain(ref.inline.items)})`;
    }
    if (ref.isArray) t = `z.array(${t})`;
    if (ref.nullable) t = `${t}.nullable()`;
    return t;
  }

  private renderScalarZod(s: string): string {
    switch (s) {
      case 'integer':
      case 'bigint':
      case 'number':
        return 'z.number()';
      case 'boolean':
        return 'z.boolean()';
      case 'null':
        return 'z.null()';
      case 'email':
        return 'z.string().email()';
      case 'uuid':
        return 'z.string().uuid()';
      case 'uri':
        return 'z.string().url()';
      case 'string':
      default:
        return 'z.string()';
    }
  }
}
