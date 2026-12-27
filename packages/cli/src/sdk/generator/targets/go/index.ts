import { TypeGraph } from '../../../ir/type-graph';
import { Generator, type GeneratedFile } from '../../generator';
import { GeneratorRegistry } from '../../registry';
import { assertSafeIdentifier } from '../../sanitize';
import { GoClientEmitter } from './client-emitter';
import { GoTypeEmitter } from './type-emitter';

export class GoGenerator extends Generator {
  async generate(): Promise<GeneratedFile[]> {
    const graph = TypeGraph.fromSchema(this.schema);
    const pkgName =
      this.options.packageName
        .replace(/[^a-zA-Z0-9]/g, '')
        .replace(/^[0-9]/, '_$&') || 'sdk';
    const modulePath = assertSafeIdentifier(
      this.options.packageName.replace(/\s+/g, '-'),
      'module',
      'package',
    );

    const typeEmitter = new GoTypeEmitter(this.schema, graph, pkgName);
    this.addFile('types.go', typeEmitter.emitAll());

    const clientEmitter = new GoClientEmitter(this.schema, pkgName);
    this.addFile('client.go', clientEmitter.emitAll());

    this.addFile('go.mod', `module ${modulePath}\n\ngo 1.20\n`);

    return this.files;
  }
}

GeneratorRegistry.register('go', GoGenerator);
