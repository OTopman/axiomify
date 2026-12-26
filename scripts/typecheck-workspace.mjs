#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.cwd();
const tscBin = resolve(root, 'node_modules', '.bin', 'tsc');
const packagesDir = resolve(root, 'packages');

if (!existsSync(join(packagesDir, 'core', 'dist', 'index.d.ts'))) {
  console.error(
    'Workspace declaration files are missing (packages/core/dist/index.d.ts). Run "npm run build" before "npm run typecheck".',
  );
  process.exit(1);
}

const pkgDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

let checked = 0;
let failed = 0;

for (const name of pkgDirs) {
  const tsconfigPath = join(packagesDir, name, 'tsconfig.json');
  if (!existsSync(tsconfigPath)) continue;
  checked += 1;
  try {
    execFileSync(tscBin, ['-p', tsconfigPath, '--noEmit'], {
      stdio: 'inherit',
    });
  } catch {
    console.error(`Typecheck failed for packages/${name}`);
    failed += 1;
  }
}

if (failed > 0) {
  process.exit(1);
}

console.log(`Typechecked ${checked} workspace packages.`);
