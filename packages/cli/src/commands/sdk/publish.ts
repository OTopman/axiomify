import { Command } from 'commander';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { promisify } from 'node:util';
import pc from 'picocolors';

const execFileAsync = promisify(execFile);

export interface PublishStep {
  cmd: string;
  args: string[];
}

export interface PublishOptions {
  dryRun: boolean;
  registry?: string;
  yes?: boolean;
  confirmFn?: (summary: string) => Promise<boolean>;
  execStepFn?: (step: PublishStep, cwd: string) => Promise<void>;
}

const TARGET_PACKAGE_DIRS: Record<string, string> = {
  typescript: 'generated-sdks/typescript',
  javascript: 'generated-sdks/javascript',
  python: 'generated-sdks/python',
  go: 'generated-sdks/go',
  kotlin: 'generated-sdks/kotlin',
  swift: 'generated-sdks/swift',
  dart: 'generated-sdks/dart',
};

export function validateRegistryUrl(registry: string): string {
  if (/[\x00-\x1F\x7F\s]/.test(registry)) {
    throw new Error(
      'Registry URL contains invalid whitespace or control characters.',
    );
  }
  const parsed = new URL(registry);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Registry URL must use http:// or https:// protocol.');
  }
  return parsed.toString();
}

export function buildPublishSteps(
  target: string,
  registry?: string,
  versionTag = 'v1.0.0',
): PublishStep[] {
  const safeRegistry = registry ? validateRegistryUrl(registry) : undefined;
  switch (target) {
    case 'typescript':
    case 'javascript':
      return [
        {
          cmd: 'npm',
          args: safeRegistry
            ? ['publish', '--registry', safeRegistry]
            : ['publish'],
        },
      ];
    case 'python':
      return [
        { cmd: 'python3', args: ['-m', 'build'] },
        { cmd: 'python3', args: ['-m', 'twine', 'upload', 'dist/*'] },
      ];
    case 'go':
      return [
        { cmd: 'git', args: ['tag', versionTag] },
        { cmd: 'git', args: ['push', 'origin', versionTag] },
      ];
    case 'kotlin':
      return [{ cmd: './gradlew', args: ['publish'] }];
    case 'swift':
      return [{ cmd: 'pod', args: ['trunk', 'push'] }];
    case 'dart':
      return [{ cmd: 'dart', args: ['pub', 'publish', '--force'] }];
    default:
      throw new Error(`Unsupported publish target: ${target}`);
  }
}

async function defaultConfirm(summary: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      'Live publishing requires an interactive TTY confirmation or explicit `--yes` flag.',
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `${summary}\nProceed with live publish? [y/N] `,
    );
    return ['y', 'yes'].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

async function defaultExecStep(step: PublishStep, cwd: string): Promise<void> {
  await execFileAsync(step.cmd, step.args, { cwd });
}

export async function runSdkPublish(
  options: PublishOptions,
  cwd: string = process.cwd(),
): Promise<boolean> {
  console.log(pc.blue('ℹ Initializing SDK publishing...\n'));

  const targets = Object.keys(TARGET_PACKAGE_DIRS);
  const plan = targets.map((target) => ({
    target,
    steps: buildPublishSteps(target, options.registry),
  }));

  if (options.dryRun) {
    for (const item of plan) {
      console.log(
        pc.cyan(`  • Preparing publishing for target [${item.target}]`),
      );
      for (const step of item.steps) {
        console.log(
          pc.dim(
            `      [Simulated] Would run: ${step.cmd} ${step.args.join(' ')}`,
          ),
        );
      }
    }
    console.log(pc.green('\n✓ Publish simulation complete.'));
    return true;
  }

  const previewLines = plan.flatMap((item) =>
    item.steps.map((s) => `  [${item.target}] ${s.cmd} ${s.args.join(' ')}`),
  );

  if (!options.yes) {
    const confirm = options.confirmFn ?? defaultConfirm;
    const approved = await confirm(
      `About to execute live publish commands:\n${previewLines.join('\n')}`,
    );
    if (!approved) {
      console.log(pc.yellow('\nPublishing cancelled.'));
      return false;
    }
  }

  const execStep = options.execStepFn ?? defaultExecStep;
  const rootReal = resolve(cwd);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;

  for (const item of plan) {
    const relTargetDir = TARGET_PACKAGE_DIRS[item.target];
    const targetCwd = resolve(rootReal, relTargetDir);
    if (targetCwd !== rootReal && !targetCwd.startsWith(rootPrefix)) {
      throw new Error(`Invalid target directory: ${targetCwd}`);
    }
    if (!existsSync(targetCwd)) {
      console.log(
        pc.dim(
          `  • Skipping target [${item.target}] (${relTargetDir} not found)`,
        ),
      );
      continue;
    }

    console.log(pc.cyan(`  • Publishing target [${item.target}]`));
    for (const step of item.steps) {
      console.log(
        pc.yellow(
          `      [Action] Executing: ${step.cmd} ${step.args.join(' ')}`,
        ),
      );
      await execStep(step, targetCwd);
    }
  }

  console.log(pc.green('\n✓ Publish complete.'));
  return true;
}

export function registerSdkPublishCommand(program: Command) {
  program
    .command('publish')
    .description(
      'Publish generated SDK packages to package registries (dry-run by default)',
    )
    .option('--dry-run', 'Simulate publishing without uploading', true)
    .option('--registry <url>', 'Override registry URL')
    .option(
      '-y, --yes',
      'Confirm live publishing non-interactively (CI)',
      false,
    )
    .action(async (options: PublishOptions) => {
      try {
        const ok = await runSdkPublish(options);
        if (!ok) {
          process.exit(1);
        }
      } catch (err: any) {
        console.error(pc.red(`\n✗ Publish failed: ${err.message}`));
        process.exit(1);
      }
    });
}
