/**
 * Kotlin Type Emitter.
 * Emits Kotlin data classes with kotlinx.serialization support.
 */
import { TypeGraph } from '../../../ir/type-graph';
import type { IRSchema, IRType, IRTypeRef } from '../../../ir/types';
import { Emitter } from '../../emitter';
import {
  assertSafeIdentifier,
  escapeDocComment,
  escapeKotlinString,
  toSafeCamelIdent,
  toSafeSnakeIdent,
} from '../../sanitize';

export class KotlinTypeEmitter {
  constructor(
    private schema: IRSchema,
    private graph: TypeGraph,
    private pkgName: string,
  ) {
    assertSafeIdentifier(pkgName, 'pkgName', 'package');
  }

  emitAll(): string {
    const emitter = new Emitter('    ');
    const sortedIds = this.graph.topologicalSort();

    emitter.line(`package ${this.pkgName}`);
    emitter.line();
    emitter.line(`import kotlinx.serialization.Serializable`);
    emitter.line(`import kotlinx.serialization.SerialName`);
    emitter.line();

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
    const typeId = assertSafeIdentifier(type.id, 'type', 'general');
    if (type.description) this.emitDoc(emitter, type.description);

    switch (type.kind) {
      case 'object':
        emitter.line(`@Serializable`);
        if (type.fields.length === 0) {
          emitter.line(`class ${typeId}`);
          break;
        }
        emitter.block(`data class ${typeId}(`, `)`, () => {
          for (let i = 0; i < type.fields.length; i++) {
            const field = type.fields[i];
            if (field.description) this.emitDoc(emitter, field.description);

            const ktType = this.renderTypeRef(field.type);
            const opt = field.required ? '' : '? = null';
            const comma = i < type.fields.length - 1 ? ',' : '';

            // Map serial name if not simple matching identifier
            emitter.line(
              `@SerialName("${escapeKotlinString(field.name)}") val ${this.toCamelCase(field.name)}: ${ktType}${opt}${comma}`,
            );
          }
        });
        break;

      case 'enum':
        emitter.line(`@Serializable`);
        emitter.block(`enum class ${typeId} {`, `}`, () => {
          for (const v of type.values) {
            emitter.line(
              `@SerialName("${escapeKotlinString(String(v.value))}") ${this.toUpperSnakeCase(v.name)},`,
            );
          }
        });
        break;

      case 'union':
        // Kotlin representing union: typically a sealed class/interface
        emitter.line(`@Serializable`);
        emitter.block(`sealed interface ${typeId} {`, `}`, () => {
          for (let i = 0; i < type.members.length; i++) {
            const member = type.members[i];
            const name = member.ref
              ? assertSafeIdentifier(member.ref, 'type ref', 'general')
              : `Value${i}`;
            const memberType = this.renderTypeRef(member);
            emitter.line(`@Serializable`);
            emitter.line(
              `data class ${name}(val value: ${memberType}): ${typeId}`,
            );
          }
        });
        break;

      case 'intersection':
        emitter.line(
          `typealias ${typeId} = Map<String, kotlinx.serialization.json.JsonElement>`,
        );
        break;

      case 'array':
        emitter.line(
          `typealias ${typeId} = List<${this.renderTypeRef(type.items)}>`,
        );
        break;

      case 'scalar':
        emitter.line(`typealias ${typeId} = ${this.renderScalar(type.scalar)}`);
        break;

      case 'map':
        emitter.line(
          `typealias ${typeId} = Map<String, ${this.renderTypeRef(type.valueType)}>`,
        );
        break;

      case 'tuple':
        emitter.line(
          `typealias ${typeId} = List<kotlinx.serialization.json.JsonElement>`,
        );
        break;

      case 'literal':
        emitter.line(
          `typealias ${typeId} = kotlinx.serialization.json.JsonPrimitive`,
        );
        break;
    }
  }

  private renderTypeRef(ref: IRTypeRef): string {
    let t = 'Any';
    if (ref.ref) t = assertSafeIdentifier(ref.ref, 'type ref', 'general');
    else if (ref.inline) {
      if (ref.inline.kind === 'scalar')
        t = this.renderScalar(ref.inline.scalar);
      else if (ref.inline.kind === 'array')
        t = `List<${this.renderTypeRef(ref.inline.items)}>`;
    }

    if (ref.isArray) t = `List<${t}>`;
    return t;
  }

  private renderScalar(s: string): string {
    switch (s) {
      case 'integer':
        return 'Int';
      case 'bigint':
        return 'Long';
      case 'number':
        return 'Double';
      case 'boolean':
        return 'Boolean';
      case 'string':
      case 'date':
      case 'datetime':
      case 'uuid':
      case 'uri':
      case 'email':
        return 'String';
      case 'binary':
        return 'ByteArray';
      default:
        return 'kotlinx.serialization.json.JsonElement';
    }
  }

  private toCamelCase(str: string): string {
    return toSafeCamelIdent(str);
  }

  private toUpperSnakeCase(str: string): string {
    const key = toSafeSnakeIdent(str)
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, '_');
    return /^[0-9]/.test(key) ? `_${key}` : key || 'VALUE';
  }

  private emitDoc(emitter: Emitter, text: string): void {
    emitter.line('/**');
    for (const l of escapeDocComment(text).split('\n')) emitter.line(` * ${l}`);
    emitter.line(' */');
  }
}
