/**
 * Go Type Emitter.
 * Emits Go structs with JSON tags, and custom Marshal/Unmarshal for unions.
 */
import { TypeGraph } from '../../../ir/type-graph';
import type { IRSchema, IRType, IRTypeRef } from '../../../ir/types';
import { Emitter } from '../../emitter';
import {
  assertSafeIdentifier,
  escapeDoubleQuoted,
  toSafePascalIdent,
} from '../../sanitize';

export class GoTypeEmitter {
  constructor(
    private schema: IRSchema,
    private graph: TypeGraph,
    private pkgName: string,
  ) {
    assertSafeIdentifier(pkgName, 'pkgName', 'general');
  }

  emitAll(): string {
    const emitter = new Emitter('\t');
    const sortedIds = this.graph.topologicalSort();

    emitter.line(`package ${this.pkgName}`);
    emitter.line();
    emitter.line(`import (`);
    emitter.line(`\t"encoding/json"`);
    emitter.line(`\t"errors"`);
    emitter.line(`)`);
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
        emitter.block(`type ${typeId} struct {`, `}`, () => {
          for (const field of type.fields) {
            if (field.description) this.emitDoc(emitter, field.description);
            const goType = this.renderTypeRef(field.type);
            const safeJsonName = escapeDoubleQuoted(field.name).replace(
              /`/g,
              '',
            );
            const tag = field.required
              ? `\`json:"${safeJsonName}"\``
              : `\`json:"${safeJsonName},omitempty"\``;
            emitter.line(`${this.capitalize(field.name)} ${goType} ${tag}`);
          }
          if (type.additionalProperties) {
            emitter.line(
              `AdditionalProperties map[string]interface{} \`json:"-"\``,
            );
          }
        });
        break;

      case 'enum':
        const baseType = type.valueType === 'number' ? 'float64' : 'string';
        emitter.line(`type ${typeId} ${baseType}`);
        emitter.block(`const (`, `)`, () => {
          for (const v of type.values) {
            const val =
              typeof v.value === 'string'
                ? `"${escapeDoubleQuoted(v.value)}"`
                : Number(v.value);
            emitter.line(
              `${typeId}_${this.capitalize(v.name)} ${typeId} = ${val}`,
            );
          }
        });
        break;

      case 'union':
        // Custom union struct in Go
        emitter.block(`type ${typeId} struct {`, `}`, () => {
          emitter.line(`Value interface{}`);
        });
        emitter.line();
        // Custom MarshalJSON
        emitter.block(
          `func (u ${typeId}) MarshalJSON() ([]byte, error) {`,
          `}`,
          () => {
            emitter.line(`return json.Marshal(u.Value)`);
          },
        );
        emitter.line();
        // Custom UnmarshalJSON
        emitter.block(
          `func (u *${typeId}) UnmarshalJSON(data []byte) error {`,
          `}`,
          () => {
            for (let i = 0; i < type.members.length; i++) {
              const member = type.members[i];
              const memberType = this.renderTypeRef(member);
              emitter.line(`var val${i} ${memberType}`);
              emitter.block(
                `if err := json.Unmarshal(data, &val${i}); err == nil {`,
                `}`,
                () => {
                  emitter.line(`u.Value = val${i}`);
                  emitter.line(`return nil`);
                },
              );
            }
            emitter.line(
              `return errors.New("cannot unmarshal into any union member of ${typeId}")`,
            );
          },
        );
        break;

      case 'intersection':
        emitter.line(`type ${typeId} map[string]interface{}`);
        break;

      case 'array':
        emitter.line(`type ${typeId} []${this.renderTypeRef(type.items)}`);
        break;

      case 'scalar':
        emitter.line(`type ${typeId} ${this.renderScalar(type.scalar)}`);
        break;

      default:
        emitter.line(`type ${typeId} interface{}`);
        break;
    }
  }

  private renderTypeRef(ref: IRTypeRef): string {
    let t = 'interface{}';
    if (ref.ref) t = assertSafeIdentifier(ref.ref, 'type ref', 'general');
    else if (ref.inline) {
      if (ref.inline.kind === 'scalar')
        t = this.renderScalar(ref.inline.scalar);
      else if (ref.inline.kind === 'array')
        t = `[]${this.renderTypeRef(ref.inline.items)}`;
    }

    if (ref.isArray) t = `[]${t}`;
    if (ref.nullable) t = `*${t}`;
    return t;
  }

  private renderScalar(s: string): string {
    switch (s) {
      case 'integer':
        return 'int';
      case 'bigint':
        return 'int64';
      case 'number':
        return 'float64';
      case 'boolean':
        return 'bool';
      case 'string':
      case 'date':
      case 'datetime':
      case 'uuid':
      case 'uri':
      case 'email':
        return 'string';
      case 'binary':
        return '[]byte';
      default:
        return 'interface{}';
    }
  }

  private capitalize(s: string): string {
    return toSafePascalIdent(s);
  }

  private emitDoc(emitter: Emitter, text: string): void {
    for (const l of text.replace(/\r/g, '').split('\n'))
      emitter.line(`// ${l}`);
  }
}
