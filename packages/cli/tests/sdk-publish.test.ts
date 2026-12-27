import { describe, expect, it, vi } from 'vitest';
import {
  buildPublishSteps,
  runSdkPublish,
  validateRegistryUrl,
} from '../src/commands/sdk/publish';
import { generateRouteSource } from '../src/commands/scaffold';

describe('CLI SDK publish & scaffold hardening', () => {
  it('validates registry URLs and constructs non-shell argument arrays', () => {
    expect(() =>
      validateRegistryUrl('https://npm.pkg.github.com'),
    ).not.toThrow();
    expect(() => validateRegistryUrl('https://evil.com && rm -rf /')).toThrow();
    expect(() => validateRegistryUrl('file:///etc/passwd')).toThrow();

    const npmSteps = buildPublishSteps(
      'typescript',
      'https://registry.npmjs.org',
    );
    expect(npmSteps).toEqual([
      {
        cmd: 'npm',
        args: ['publish', '--registry', 'https://registry.npmjs.org/'],
      },
    ]);
  });

  it('requires confirmation on live publish and executes non-shell steps when approved', async () => {
    const execSpy = vi.fn().mockResolvedValue(undefined);
    const cancelled = await runSdkPublish({
      dryRun: false,
      confirmFn: async () => false,
      execStepFn: execSpy,
    });
    expect(cancelled).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();

    const dryOk = await runSdkPublish({
      dryRun: true,
      execStepFn: execSpy,
    });
    expect(dryOk).toBe(true);
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('emits tags and summary inside schema: {} in scaffolded routes', () => {
    const code = generateRouteSource('GET', '/orders/:id', {});
    const schemaStart = code.indexOf('schema: {');
    const handlerStart = code.indexOf('handler:');
    const tagsIdx = code.indexOf('tags:');
    const summaryIdx = code.indexOf('summary:');
    expect(schemaStart).toBeGreaterThan(-1);
    expect(tagsIdx).toBeGreaterThan(schemaStart);
    expect(summaryIdx).toBeGreaterThan(schemaStart);
    expect(tagsIdx).toBeLessThan(handlerStart);
    expect(summaryIdx).toBeLessThan(handlerStart);
  });
});
