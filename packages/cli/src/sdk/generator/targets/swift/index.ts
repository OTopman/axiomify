import { TypeGraph } from '../../../ir/type-graph';
import { Generator, type GeneratedFile } from '../../generator';
import { GeneratorRegistry } from '../../registry';
import { escapeSwiftString } from '../../sanitize';
import { SwiftClientEmitter } from './client-emitter';
import { SwiftTypeEmitter } from './type-emitter';

export class SwiftGenerator extends Generator {
  async generate(): Promise<GeneratedFile[]> {
    const graph = TypeGraph.fromSchema(this.schema);

    const typeEmitter = new SwiftTypeEmitter(this.schema, graph);
    this.addFile('Types.swift', typeEmitter.emitAll());

    const clientEmitter = new SwiftClientEmitter(this.schema, 'ApiClient');
    this.addFile('Client.swift', clientEmitter.emitAll());

    const safeName = escapeSwiftString(this.options.packageName);
    this.addFile(
      'Package.swift',
      `// swift-tools-version:5.5\nimport PackageDescription\n\nlet package = Package(\n    name: "${safeName}",\n    products: [\n        .library(name: "${safeName}", targets: ["${safeName}"]),\n    ],\n    targets: [\n        .target(name: "${safeName}", path: ".")\n    ]\n)`,
    );

    return this.files;
  }
}

GeneratorRegistry.register('swift', SwiftGenerator);
