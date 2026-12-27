import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  beforeAll,
  vi,
} from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Axiomify, z } from '@axiomify/core';

let AxiomifyVault: any;
let vaultModule: any;
let vaultScope: any;
let restoreProcessEnv: any;
let setupProcessEnvProxy: any;
let getCallerModuleName: any;
let registerSecretForRedaction: any;
let unregisterSecretForRedaction: any;
let encrypt: any;
let decrypt: any;
let resolveKEK: any;

beforeAll(async () => {
  delete (globalThis as any)._axiomifyVaultContext;
  delete (process as any).__originalEnv;

  const index = await import('../src/index');
  AxiomifyVault = index.AxiomifyVault;
  vaultModule = index.vaultModule;
  vaultScope = index.vaultScope;

  const proxy = await import('../src/proxy');
  restoreProcessEnv = proxy.restoreProcessEnv;
  setupProcessEnvProxy = proxy.setupProcessEnvProxy;
  getCallerModuleName = proxy.getCallerModuleName;
  registerSecretForRedaction = proxy.registerSecretForRedaction;
  unregisterSecretForRedaction = proxy.unregisterSecretForRedaction;

  const crypto = await import('../src/crypto');
  encrypt = crypto.encrypt;
  decrypt = crypto.decrypt;
  resolveKEK = crypto.resolveKEK;
});

describe('Axiomify Vault', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = join(
      __dirname,
      `test-vault-env-${Math.random().toString(36).slice(2)}`,
    );
    if (existsSync(testRoot)) {
      rmSync(testRoot, { recursive: true, force: true });
    }
    mkdirSync(testRoot, { recursive: true });
  });

  afterEach(() => {
    restoreProcessEnv();
    delete process.env.NODE_ENV;
    if (existsSync(testRoot)) {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  it('should initialize local KEK and vault.json file correctly', () => {
    // Set a process.env variable to seed the initial vault template
    process.env.DATABASE_URL = 'postgresql://localhost:5432/test';

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['DATABASE_URL'] },
        },
      },
    });
    expect(existsSync(join(testRoot, '.axiomify', 'vault.key'))).toBe(true);
    expect(existsSync(vault.vaultPath)).toBe(true);

    // Retrieve database secret via vault
    const dbUrl = vault.resolveSecret('DATABASE_URL');
    expect(dbUrl).toBe('postgresql://localhost:5432/test');
  });

  it('should encrypt and decrypt secrets on-demand', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['CUSTOM_API_KEY'] },
        },
      },
    });
    vault.setSecret('CUSTOM_API_KEY', 'secure-key-123456');

    // Retrieve secret JIT
    const resolved = vault.resolveSecret('CUSTOM_API_KEY');
    expect(resolved).toBe('secure-key-123456');
  });

  it('should enforce ABAC policy checks for modules', () => {
    const policy = {
      modules: {
        users: { allow: ['DATABASE_URL'] },
        billing: { allow: ['STRIPE_SECRET'] },
        '*': { allow: ['PUBLIC_VAR'] },
      },
    };

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy,
    });
    vault.setSecret('DATABASE_URL', 'db-conn-string');
    vault.setSecret('STRIPE_SECRET', 'sk_test_51');
    vault.setSecret('PUBLIC_VAR', 'hello-world');

    // Direct allowed policy matches
    expect(vault.isAllowed('users', 'DATABASE_URL')).toBe(true);
    expect(vault.isAllowed('users', 'STRIPE_SECRET')).toBe(false);
    expect(vault.isAllowed('billing', 'STRIPE_SECRET')).toBe(true);

    // Wildcard matching
    expect(vault.isAllowed('any-other', 'PUBLIC_VAR')).toBe(true);
    expect(vault.isAllowed('any-other', 'DATABASE_URL')).toBe(false);

    // No direct rule and no wildcard rule
    const vault2 = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          users: { allow: ['DATABASE_URL'] },
        },
      },
    });
    expect(vault2.isAllowed('billing', 'DATABASE_URL')).toBe(false);
  });

  it('should register within the Axiomify core DI container via vaultModule', async () => {
    const app = new Axiomify();
    app.use(vaultModule({ projectRoot: testRoot }));
    app.build();

    const vaultInstance = (app as any)._services.get('vault');
    expect(vaultInstance).toBeDefined();
    expect(vaultInstance).toBeInstanceOf(AxiomifyVault);
  });

  it('should seal the vault post-bootstrap and reject subsequent JIT decryption', async () => {
    // Seed initial env value
    process.env.DATABASE_URL = 'postgresql://localhost:5432/test';

    const app = new Axiomify();
    app.use(
      vaultModule({
        projectRoot: testRoot,
        policy: {
          modules: {
            default: { allow: ['DATABASE_URL', 'LATE_KEY'] },
          },
        },
      }),
    );

    const vaultInstance = (app as any)._services.get('vault') as AxiomifyVault;
    vaultInstance.setSecret('LATE_KEY', 'late-val');

    // Access DATABASE_URL to cache it in this instance
    vaultInstance.resolveSecret('DATABASE_URL');

    // Build the application, which triggers sealing the vault
    app.build();

    // After seal, ALL secrets should be inaccessible (cache is cleared for security)
    expect(() => vaultInstance.resolveSecret('DATABASE_URL')).toThrow(
      'Vault is sealed',
    );

    // Trying to resolve any secret post-seal must throw an Access Denied error
    expect(() => vaultInstance.resolveSecret('LATE_KEY')).toThrow(
      'Vault is sealed',
    );
  });

  it('should support custom vault path configuration', () => {
    process.env.MY_CONFIG_SECRET = 'custom-path-secret';

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      vaultPath: 'my-custom-vault-file.json',
      policy: {
        modules: {
          default: { allow: ['MY_CONFIG_SECRET'] },
        },
      },
    });

    expect(existsSync(join(testRoot, 'my-custom-vault-file.json'))).toBe(true);
    expect(vault.resolveSecret('MY_CONFIG_SECRET')).toBe('custom-path-secret');
  });

  it('should support environment swapping based on NODE_ENV', () => {
    process.env.NODE_ENV = 'staging';
    process.env.ENV_SPECIFIC_SECRET = 'staging-secret-value';

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['ENV_SPECIFIC_SECRET'] },
        },
      },
    });

    expect(existsSync(join(testRoot, 'axiomify-vault.staging.json'))).toBe(
      true,
    );
    expect(vault.resolveSecret('ENV_SPECIFIC_SECRET')).toBe(
      'staging-secret-value',
    );
  });

  it('should support importing from custom raw env files and arrays of env files with overrides', () => {
    // Setup mock env files
    writeFileSync(
      join(testRoot, '.env.default'),
      'PORT=8080\nAPI_URL=https://api.default.com\n',
      'utf8',
    );
    writeFileSync(
      join(testRoot, '.env.local'),
      'API_URL=https://api.local.dev\n',
      'utf8',
    );

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      envFiles: ['.env.default', '.env.local'],
      policy: {
        modules: {
          default: { allow: ['PORT', 'API_URL'] },
        },
      },
    });

    expect(vault.resolveSecret('PORT')).toBe('8080');
    expect(vault.resolveSecret('API_URL')).toBe('https://api.local.dev');
  });

  it('should support double-quoted escape sequence unescaping in env files', () => {
    // Setup mock env file with complex escape characters
    writeFileSync(
      join(testRoot, '.env.escaped'),
      'NEWLINE_VAL="hello\\nworld"\n' +
        'TAB_VAL="hello\\tworld"\n' +
        'QUOTE_VAL="hello\\\"world"\n' +
        'SLASH_VAL="hello\\\\nworld"\n',
      'utf8',
    );

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      envFiles: '.env.escaped',
      policy: {
        modules: {
          default: {
            allow: ['NEWLINE_VAL', 'TAB_VAL', 'QUOTE_VAL', 'SLASH_VAL'],
          },
        },
      },
    });

    expect(vault.resolveSecret('NEWLINE_VAL')).toBe('hello\nworld');
    expect(vault.resolveSecret('TAB_VAL')).toBe('hello\tworld');
    expect(vault.resolveSecret('QUOTE_VAL')).toBe('hello"world');
    expect(vault.resolveSecret('SLASH_VAL')).toBe('hello\\nworld');
  });

  it('should validate schemas at boot time, throw on missing/invalid, and inject defaults', () => {
    // 1. Validation Fail: Missing required environment variables
    const schema = z.object({
      PORT: z.coerce.number().default(3000),
      API_SECRET: z.string(),
    });

    expect(
      () =>
        new AxiomifyVault({
          projectRoot: testRoot,
          schema,
        }),
    ).toThrow('Schema Validation Failed');

    // 2. Validation Pass: Coerces types and injects defaults
    // Setup raw env first
    writeFileSync(
      join(testRoot, '.env'),
      'API_SECRET=super-secure-token\n',
      'utf8',
    );

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      schema,
      policy: {
        modules: {
          default: { allow: ['PORT', 'API_SECRET'] },
        },
      },
    });

    // Check defaults and decrypted secrets are fully active and cached
    expect(vault.resolveSecret('PORT')).toBe('3000');
    expect(vault.resolveSecret('API_SECRET')).toBe('super-secure-token');
  });

  it('should support custom KEK buffers and environmental KEK variables', () => {
    const rawKey = require('node:crypto').randomBytes(32);
    const keyHex = rawKey.toString('hex');

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      kek: keyHex,
      policy: {
        modules: {
          default: { allow: ['SEC_TEST'] },
        },
      },
    });

    vault.setSecret('SEC_TEST', 'my-val-secured');
    expect(vault.resolveSecret('SEC_TEST')).toBe('my-val-secured');
  });

  it('should support dynamic secret rotation in memory at runtime when sealed', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['ROTATED_VAL'] },
        },
      },
    });

    vault.setSecret('ROTATED_VAL', 'initial-state');
    expect(vault.resolveSecret('ROTATED_VAL')).toBe('initial-state');

    // Seal the vault
    vault.seal();

    // Verify JIT decryption throws
    expect(() => vault.resolveSecretJIT('ANY_OTHER')).toThrow(
      'Vault is sealed',
    );

    // Perform dynamic runtime rotation (updates the memory cache directly)
    vault.rotateSecret('ROTATED_VAL', 'newly-rotated-state');

    // Verify the rotated value is returned successfully
    expect(vault.resolveSecret('ROTATED_VAL')).toBe('newly-rotated-state');
  });

  it('should automatically sync and update the vault when raw env files change', () => {
    // 1. Initial creation
    writeFileSync(join(testRoot, '.env'), 'MY_VAR=initial-value\n', 'utf8');
    const vault1 = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['MY_VAR', 'NEW_VAR'] },
        },
      },
    });
    expect(vault1.resolveSecret('MY_VAR')).toBe('initial-value');

    // 2. Modify value and add new key in .env
    writeFileSync(
      join(testRoot, '.env'),
      'MY_VAR=updated-value\nNEW_VAR=hello-world\n',
      'utf8',
    );

    // Instantiate again (reboots the vault, triggering auto sync)
    const vault2 = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['MY_VAR', 'NEW_VAR'] },
        },
      },
    });

    expect(vault2.resolveSecret('MY_VAR')).toBe('updated-value');
    expect(vault2.resolveSecret('NEW_VAR')).toBe('hello-world');
  });

  it('should support direct process.env mutations and sync with vault cache', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['MUTATED_ENV_SECRET'] },
        },
      },
    });

    vault.setSecret('MUTATED_ENV_SECRET', 'initial-val');
    expect(process.env.MUTATED_ENV_SECRET).toBe('initial-val');

    // Mutate directly on process.env
    process.env.MUTATED_ENV_SECRET = 'mutated-val';
    expect(process.env.MUTATED_ENV_SECRET).toBe('mutated-val');
    expect(vault.resolveSecret('MUTATED_ENV_SECRET')).toBe('mutated-val');

    // Delete directly from process.env
    delete process.env.MUTATED_ENV_SECRET;
    expect(process.env.MUTATED_ENV_SECRET).toBeUndefined();
  });

  it('should support absolute vault path configuration', () => {
    const absolutePath = join(testRoot, 'my-absolute-vault.json');
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      vaultPath: absolutePath,
      policy: {
        modules: {
          default: { allow: ['SEC'] },
        },
      },
    });
    expect(vault.vaultPath).toBe(absolutePath);
  });

  it('should throw if configured env file does not exist', () => {
    expect(
      () =>
        new AxiomifyVault({
          projectRoot: testRoot,
          envFiles: 'missing-file.env',
        }),
    ).toThrow('[Axiomify Vault] Configured env file not found');
  });

  it('should throw if configured env file does not exist when loading existing vault', () => {
    new AxiomifyVault({
      projectRoot: testRoot,
    });
    expect(
      () =>
        new AxiomifyVault({
          projectRoot: testRoot,
          envFiles: 'non-existent.env',
        }),
    ).toThrow('[Axiomify Vault] Configured env file not found');
  });

  it('should remove keys from vault metadata if they are no longer in the policy or schema during auto-sync', () => {
    const fs = require('node:fs');
    if (!existsSync(testRoot)) {
      fs.mkdirSync(testRoot, { recursive: true });
    }
    writeFileSync(join(testRoot, '.env'), 'VAR_A=1\nVAR_B=2\n', 'utf8');
    new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['VAR_A', 'VAR_B'] },
        },
      },
    });

    const fileContent1 = fs.readFileSync(
      join(testRoot, 'axiomify-vault.json'),
      'utf8',
    );
    const meta1 = JSON.parse(fileContent1);
    expect(meta1.secrets.VAR_A).toBeDefined();
    expect(meta1.secrets.VAR_B).toBeDefined();

    writeFileSync(join(testRoot, '.env'), 'VAR_A=updated\n', 'utf8');
    new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['VAR_A'] },
        },
      },
    });

    const fileContent2 = fs.readFileSync(
      join(testRoot, 'axiomify-vault.json'),
      'utf8',
    );
    const meta2 = JSON.parse(fileContent2);
    expect(meta2.secrets.VAR_A).toBeDefined();
    expect(meta2.secrets.VAR_B).toBeUndefined();
  });

  it('should throw if loading corrupted or wrong-key vault file', () => {
    const fs = require('node:fs');
    fs.mkdirSync(join(testRoot, '.axiomify'), { recursive: true });
    fs.writeFileSync(
      join(testRoot, 'axiomify-vault.json'),
      'corrupted-data',
      'utf8',
    );

    expect(
      () =>
        new AxiomifyVault({
          projectRoot: testRoot,
        }),
    ).toThrow('[Axiomify Vault] Failed to load/decrypt vault');
  });

  it('should handle custom schema parser that throws on validation failure', () => {
    const customSchema = {
      parse: () => {
        throw new Error('Custom schema error');
      },
    };
    expect(
      () =>
        new AxiomifyVault({
          projectRoot: testRoot,
          schema: customSchema,
        }),
    ).toThrow('[Axiomify Vault] Schema Validation Failed: Custom schema error');
  });

  it('should support custom schema parser that succeeds', () => {
    const customSchema = {
      parse: () => {
        return { CUSTOM_VAL: 'value' };
      },
    };
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      schema: customSchema,
    });
    expect(vault.resolveSecretJIT('CUSTOM_VAL')).toBe('value');
  });

  it('should support base64 encoded KEKs in options or environment variables', () => {
    const rawKey = require('node:crypto').randomBytes(32);
    const keyBase64 = rawKey.toString('base64');

    const vault1 = new AxiomifyVault({
      projectRoot: testRoot,
      kek: keyBase64,
      policy: {
        modules: {
          default: { allow: ['B64_TEST'] },
        },
      },
    });
    vault1.setSecret('B64_TEST', 'ok');
    expect(vault1.resolveSecret('B64_TEST')).toBe('ok');

    process.env.AXIOMIFY_VAULT_KEK = keyBase64;
    const vault2 = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['B64_TEST_ENV'] },
        },
      },
    });
    vault2.setSecret('B64_TEST_ENV', 'ok-env');
    expect(vault2.resolveSecret('B64_TEST_ENV')).toBe('ok-env');
    delete process.env.AXIOMIFY_VAULT_KEK;
  });

  it('should redact secrets from stdout and stderr write streams with various inputs', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['STDOUT_SECRET'] },
        },
      },
    });
    vault.setSecret('STDOUT_SECRET', 'my-super-secret-password-xyz');
    vault.resolveSecret('STDOUT_SECRET');

    const capturedStdout: string[] = [];
    const capturedStderr: string[] = [];

    const stdoutWriteSpy = vi
      .spyOn(process.stdout, '_write')
      .mockImplementation((chunk, encoding, callback) => {
        capturedStdout.push(chunk.toString());
        callback();
      });
    const stderrWriteSpy = vi
      .spyOn(process.stderr, '_write')
      .mockImplementation((chunk, encoding, callback) => {
        capturedStderr.push(chunk.toString());
        callback();
      });

    process.stdout.write('hello my-super-secret-password-xyz world');
    expect(capturedStdout.some((c) => c.includes('hello •••••••• world'))).toBe(
      true,
    );

    capturedStdout.length = 0;
    process.stdout.write(
      Buffer.from('hello my-super-secret-password-xyz world'),
    );
    expect(capturedStdout.some((c) => c.includes('hello •••••••• world'))).toBe(
      true,
    );

    capturedStdout.length = 0;
    const cb = () => {};
    process.stdout.write('hello my-super-secret-password-xyz callback', cb);
    expect(
      capturedStdout.some((c) => c.includes('hello •••••••• callback')),
    ).toBe(true);

    process.stderr.write('error: my-super-secret-password-xyz');
    expect(capturedStderr.some((c) => c.includes('error: ••••••••'))).toBe(
      true,
    );

    stdoutWriteSpy.mockRestore();
    stderrWriteSpy.mockRestore();
  });

  it('should allow Symbol property access on process.env Proxy', () => {
    new AxiomifyVault({
      projectRoot: testRoot,
    });
    const symbolKey = Symbol('test-symbol');
    expect((process.env as any)[symbolKey]).toBeUndefined();
  });

  it('should remove secret from vault Cache and encrypted map when deleted from process.env', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['DELETABLE_SECRET'] },
        },
      },
    });
    vault.setSecret('DELETABLE_SECRET', 'temp-secret');
    expect(vault.hasSecret('DELETABLE_SECRET')).toBe(true);

    delete process.env.DELETABLE_SECRET;
    expect(vault.hasSecret('DELETABLE_SECRET')).toBe(false);
  });

  it('should get own property descriptor from process.env Proxy', () => {
    process.env.SOME_ENV_PROP = 'val';
    const desc = Object.getOwnPropertyDescriptor(process.env, 'SOME_ENV_PROP');
    expect(desc).toBeDefined();
    expect(desc?.value).toBe('val');
    delete process.env.SOME_ENV_PROP;
  });

  it('should parse caller module name from stack trace when AsyncLocalStorage is empty', () => {
    const caller1 = getCallerModuleName();
    expect(caller1).toBe('default');

    const OriginalError = globalThis.Error;
    const MockError = class extends OriginalError {
      constructor(message?: string) {
        super(message);
        this.stack =
          'Error\n    at myAppModuleAction (file.js:10:5)\n    at AppModule.register (index.js:5:10)';
      }
    };
    globalThis.Error = MockError as any;

    try {
      const caller2 = getCallerModuleName();
      expect(caller2).toBe('myAppModuleAction');
    } finally {
      globalThis.Error = OriginalError;
    }
  });

  it('should default to permissive access when no policy is configured', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
    });
    expect(vault.isAllowed('any-module', 'ANY_SECRET')).toBe(true);
  });

  it('should support wildcard secret key matching in policy rules', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          billing: { allow: ['*'] },
        },
      },
    });
    expect(vault.isAllowed('billing', 'ANY_KEY_AT_ALL')).toBe(true);
  });

  it('should throw validation errors on invalid KEK size or type', () => {
    // 1. Not a buffer
    expect(() => encrypt('test', 'not-a-buffer' as any)).toThrow(
      'Expected a Buffer',
    );
    expect(() =>
      decrypt({ ciphertext: 'a', iv: 'b', tag: 'c' }, 'not-a-buffer' as any),
    ).toThrow('Expected a Buffer');

    // 2. Wrong buffer size
    const shortBuffer = Buffer.alloc(16);
    expect(() => encrypt('test', shortBuffer)).toThrow(
      'must be exactly 32 bytes',
    );
    expect(() =>
      decrypt({ ciphertext: 'a', iv: 'b', tag: 'c' }, shortBuffer),
    ).toThrow('must be exactly 32 bytes');

    // 3. Invalid key string format / decode key failures
    expect(() =>
      resolveKEK(testRoot, 'invalid-hex-or-base64-length-key'),
    ).toThrow('Unable to decode key string');

    // 4. Custom options kek buffer size validation
    expect(() => resolveKEK(testRoot, shortBuffer)).toThrow(
      'must be exactly 32 bytes',
    );
  });

  it('should validate loaded local key size and format', () => {
    const fs = require('node:fs');
    fs.mkdirSync(join(testRoot, '.axiomify'), { recursive: true });
    // Write an invalid 16-character hex KEK file
    fs.writeFileSync(
      join(testRoot, '.axiomify', 'vault.key'),
      '0102030405060708',
      'utf8',
    );

    expect(() => new AxiomifyVault({ projectRoot: testRoot })).toThrow(
      'must be exactly 32 bytes',
    );
  });

  it('should cover all process.stdout and process.stderr write branches', () => {
    new AxiomifyVault({
      projectRoot: testRoot,
    });

    const stdoutSpy = vi
      .spyOn(process.stdout, '_write')
      .mockImplementation((chunk, enc, cb) => cb());
    const stderrSpy = vi
      .spyOn(process.stderr, '_write')
      .mockImplementation((chunk, enc, cb) => cb());

    try {
      // 1. Force activePlaintextSecrets.size === 0 (via unregistering)
      registerSecretForRedaction('temp-secret-to-remove');
      unregisterSecretForRedaction('temp-secret-to-remove');

      // Call write to hit activePlaintextSecrets.size === 0 path
      process.stdout.write('test-no-regex');
      process.stderr.write('error-no-regex');

      // 2. Re-register a secret to restore regex
      registerSecretForRedaction('active-secret-here');

      // 3. Buffer chunk
      process.stdout.write(Buffer.from('hello buffer') as any);
      process.stderr.write(Buffer.from('error buffer') as any);

      // 4. Non-string, non-buffer chunk
      process.stdout.write(123 as any);
      process.stderr.write(true as any);

      // 5. Callback only
      const cb = () => {};
      process.stdout.write('hello callback', cb);
      process.stderr.write('error callback', cb);

      // 6. Encoding only
      process.stdout.write('hello utf8', 'utf8');
      process.stderr.write('error utf8', 'utf8');

      // 7. Callback and encoding
      process.stdout.write('hello both', 'utf8', cb);
      process.stderr.write('error both', 'utf8', cb);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      unregisterSecretForRedaction('active-secret-here');
    }
  });

  it('should handle stack trace parsing edge cases when stack is missing or weird', () => {
    const OriginalError = globalThis.Error;

    // 1. Missing stack
    const MockErrorNoStack = class extends OriginalError {
      constructor() {
        super();
        this.stack = undefined;
      }
    };
    globalThis.Error = MockErrorNoStack as any;
    try {
      expect(getCallerModuleName()).toBe('default');
    } finally {
      globalThis.Error = OriginalError;
    }

    // 2. Weird stack format (AppModule present but no 'at ')
    const MockErrorWeirdStack = class extends OriginalError {
      constructor() {
        super();
        this.stack = 'Error\n    AppModule.register (index.js:5:10)';
      }
    };
    globalThis.Error = MockErrorWeirdStack as any;
    try {
      expect(getCallerModuleName()).toBe('default');
    } finally {
      globalThis.Error = OriginalError;
    }
  });

  it('should list vault secret keys in Object.keys(process.env)', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['MY_OWN_KEYS_SECRET'] },
        },
      },
    });
    vault.setSecret('MY_OWN_KEYS_SECRET', 'my-secret-val');

    const keys = Object.keys(process.env);
    expect(keys).toContain('MY_OWN_KEYS_SECRET');

    const desc = Object.getOwnPropertyDescriptor(
      process.env,
      'MY_OWN_KEYS_SECRET',
    );
    expect(desc).toBeDefined();
    expect(desc?.value).toBe('••••••••');
  });

  it('should support vaultScope execution context and vault.scope method', () => {
    const result = vaultScope('payments', () => {
      return getCallerModuleName();
    });
    expect(result).toBe('payments');

    const vault = new AxiomifyVault({ projectRoot: testRoot });
    const methodResult = vault.scope('billing', () => {
      return getCallerModuleName();
    });
    expect(methodResult).toBe('billing');
  });

  it('should support listSecretKeys', () => {
    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy: {
        modules: {
          default: { allow: ['SECRET_A', 'SECRET_B'] },
        },
      },
    });
    vault.setSecret('SECRET_A', 'a');
    vault.setSecret('SECRET_B', 'b');

    expect(vault.listSecretKeys()).toContain('SECRET_A');
    expect(vault.listSecretKeys()).toContain('SECRET_B');
  });

  it('should warn when vault.key is tracked by git in non-production, throw in production', () => {
    const consoleWarnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});

    const fs = require('node:fs');
    fs.mkdirSync(join(testRoot, '.axiomify'), { recursive: true });
    fs.writeFileSync(
      join(testRoot, '.axiomify', 'vault.key'),
      require('node:crypto').randomBytes(32).toString('hex'),
      'utf8',
    );

    const childProcess = require('node:child_process');
    const originalExec = childProcess.execFileSync;

    // Mock git ls-files returning successfully (tracked)
    childProcess.execFileSync = vi.fn().mockReturnValue(Buffer.from('tracked'));

    try {
      new AxiomifyVault({ projectRoot: testRoot });
      expect(consoleWarnSpy).toHaveBeenCalled();

      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        expect(() => new AxiomifyVault({ projectRoot: testRoot })).toThrow(
          /tracked by git/,
        );
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    } finally {
      childProcess.execFileSync = originalExec;
      consoleWarnSpy.mockRestore();
    }
  });

  it('should initialize vaultContext and originalEnv on global state when undefined', async () => {
    // Save existing globals
    const cachedContext = (globalThis as any)._axiomifyVaultContext;
    const cachedOriginalEnv = (process as any).__originalEnv;

    // Delete them
    delete (globalThis as any)._axiomifyVaultContext;
    delete (process as any).__originalEnv;

    try {
      // Clear require cache for the proxy file so its top-level code runs again
      const proxyPath = require.resolve('../src/proxy.ts');
      delete require.cache[proxyPath];

      // Re-load the proxy module
      require('../src/proxy.ts');

      // Assert they got populated
      expect((globalThis as any)._axiomifyVaultContext).toBeDefined();
      expect((process as any).__originalEnv).toBeDefined();
    } finally {
      // Restore cached globals
      if (cachedContext !== undefined) {
        (globalThis as any)._axiomifyVaultContext = cachedContext;
      }
      if (cachedOriginalEnv !== undefined) {
        (process as any).__originalEnv = cachedOriginalEnv;
      }
    }
  });

  it('should enforce ABAC policies via process.env Proxy and vaultScope/vault.scope', () => {
    delete process.env.DATABASE_URL;
    delete process.env.STRIPE_SECRET;
    delete process.env.PUBLIC_VAR;

    const policy = {
      modules: {
        users: { allow: ['DATABASE_URL'] },
        billing: { allow: ['STRIPE_SECRET'] },
        '*': { allow: ['PUBLIC_VAR'] },
      },
    };

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy,
    });
    vault.setSecret('DATABASE_URL', 'db-conn-string');
    vault.setSecret('STRIPE_SECRET', 'sk_test_51');
    vault.setSecret('PUBLIC_VAR', 'hello-world');

    setupProcessEnvProxy(vault);

    try {
      // 1. Test vaultScope('users')
      vaultScope('users', () => {
        expect(process.env.DATABASE_URL).toBe('db-conn-string');
        expect(process.env.STRIPE_SECRET).toBe('••••••••');
        expect(process.env.PUBLIC_VAR).toBe('••••••••');
      });

      // 2. Test vaultScope('billing')
      vaultScope('billing', () => {
        expect(process.env.DATABASE_URL).toBe('••••••••');
        expect(process.env.STRIPE_SECRET).toBe('sk_test_51');
        expect(process.env.PUBLIC_VAR).toBe('••••••••');
      });

      // 3. Test wildcard module fallback (some-other-module has no specific rules, so falls back to '*')
      vaultScope('some-other-module', () => {
        expect(process.env.DATABASE_URL).toBe('••••••••');
        expect(process.env.STRIPE_SECRET).toBe('••••••••');
        expect(process.env.PUBLIC_VAR).toBe('hello-world');
      });

      // 4. Test vault.scope('users')
      vault.scope('users', () => {
        expect(process.env.DATABASE_URL).toBe('db-conn-string');
        expect(process.env.STRIPE_SECRET).toBe('••••••••');
      });

      // 5. Test nested scopes
      vaultScope('users', () => {
        // Outer scope is 'users'
        expect(process.env.DATABASE_URL).toBe('db-conn-string');
        expect(process.env.STRIPE_SECRET).toBe('••••••••');

        vaultScope('billing', () => {
          // Inner scope is 'billing' and should take precedence
          expect(process.env.DATABASE_URL).toBe('••••••••');
          expect(process.env.STRIPE_SECRET).toBe('sk_test_51');
        });

        // Restores back to outer scope 'users'
        expect(process.env.DATABASE_URL).toBe('db-conn-string');
        expect(process.env.STRIPE_SECRET).toBe('••••••••');
      });
    } finally {
      restoreProcessEnv();
    }
  });

  it('should support wildcard key matching (allow: ["*"]) in process.env Proxy', () => {
    delete process.env.SECRET_A;
    delete process.env.SECRET_B;

    const policy = {
      modules: {
        admin: { allow: ['*'] },
      },
    };

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy,
    });
    vault.setSecret('SECRET_A', 'val-a');
    vault.setSecret('SECRET_B', 'val-b');

    setupProcessEnvProxy(vault);

    try {
      vaultScope('admin', () => {
        expect(process.env.SECRET_A).toBe('val-a');
        expect(process.env.SECRET_B).toBe('val-b');
      });
      vaultScope('other', () => {
        expect(process.env.SECRET_A).toBe('••••••••');
        expect(process.env.SECRET_B).toBe('••••••••');
      });
    } finally {
      restoreProcessEnv();
    }
  });

  it('should fallback to stack trace parsing in getCallerModuleName when not in vaultScope', () => {
    delete process.env.SECRET_A;

    const policy = {
      modules: {
        myAppModuleAction: { allow: ['SECRET_A'] },
      },
    };

    const vault = new AxiomifyVault({
      projectRoot: testRoot,
      policy,
    });
    vault.setSecret('SECRET_A', 'val-a');

    setupProcessEnvProxy(vault);

    const OriginalError = globalThis.Error;
    const MockError = class extends OriginalError {
      constructor(message?: string) {
        super(message);
        this.stack =
          'Error\n    at myAppModuleAction (file.js:10:5)\n    at AppModule.register (index.js:5:10)';
      }
    };
    globalThis.Error = MockError as any;

    try {
      // Access outside vaultScope context — should check stack trace and match 'myAppModuleAction'
      expect(process.env.SECRET_A).toBe('val-a');
    } finally {
      globalThis.Error = OriginalError;
      restoreProcessEnv();
    }
  });
});

describe('SecretPolicyEngine', () => {
  let SecretPolicyEngine: any;

  beforeAll(async () => {
    ({ SecretPolicyEngine } = await import('../src/policy'));
  });

  it('is permissive with no policy configured and warns exactly once (CWE-1188)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const engine = new SecretPolicyEngine();
      expect(engine.isAllowed('anyModule', 'ANY_SECRET')).toBe(true);
      // Second access must not warn again.
      expect(engine.isAllowed('otherModule', 'OTHER_SECRET')).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain('no');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('denies all access with no policy when defaultDeny is enabled (strict mode)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const engine = new SecretPolicyEngine(undefined, { defaultDeny: true });
      expect(engine.isAllowed('anyModule', 'ANY_SECRET')).toBe(false);
      // Strict mode must not emit the permissive warning.
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('enforces module allow-lists and wildcards when a policy is configured', () => {
    const engine = new SecretPolicyEngine({
      modules: {
        billing: { allow: ['STRIPE_KEY'] },
        '*': { allow: ['PUBLIC_KEY'] },
      },
    });
    // Direct module match
    expect(engine.isAllowed('billing', 'STRIPE_KEY')).toBe(true);
    expect(engine.isAllowed('billing', 'STRIPE_SECRET')).toBe(false);
    // Wildcard module fallback
    expect(engine.isAllowed('unknownModule', 'PUBLIC_KEY')).toBe(true);
    expect(engine.isAllowed('unknownModule', 'PRIVATE_KEY')).toBe(false);
  });

  it('allows every secret for a module whose allow-list contains "*"', () => {
    const engine = new SecretPolicyEngine({
      modules: { admin: { allow: ['*'] } },
    });
    expect(engine.isAllowed('admin', 'ANYTHING')).toBe(true);
    // Non-listed module is still denied once a policy exists.
    expect(engine.isAllowed('guest', 'ANYTHING')).toBe(false);
  });
});

describe('resolveConfidentCallerModuleName', () => {
  let resolveConfidentCallerModuleName: any;
  let UNKNOWN_CALLER: any;
  let vaultScopeFn: any;

  beforeAll(async () => {
    const proxy = await import('../src/proxy');
    resolveConfidentCallerModuleName = proxy.resolveConfidentCallerModuleName;
    UNKNOWN_CALLER = proxy.UNKNOWN_CALLER;
    const index = await import('../src/index');
    vaultScopeFn = index.vaultScope;
  });

  it('exports the UNKNOWN_CALLER sentinel distinct from "default"', () => {
    expect(UNKNOWN_CALLER).toBe('unknown');
    expect(UNKNOWN_CALLER).not.toBe('default');
  });

  it('returns UNKNOWN_CALLER (not "default") when no ALS context and stack has no module match (CWE-807)', () => {
    const OriginalError = globalThis.Error;
    const MockError = class extends OriginalError {
      constructor(message?: string) {
        super(message);
        this.stack = 'Error\n    at someUnrelatedFn (file.js:10:5)';
      }
    };
    globalThis.Error = MockError as any;
    try {
      expect(resolveConfidentCallerModuleName()).toBe(UNKNOWN_CALLER);
    } finally {
      globalThis.Error = OriginalError;
    }
  });

  it('uses the ALS context value when inside a vaultScope', () => {
    const result = vaultScopeFn('billingModule', () =>
      resolveConfidentCallerModuleName(),
    );
    expect(result).toBe('billingModule');
  });

  it('resolves a confident module name from the stack trace when outside a vaultScope', () => {
    const OriginalError = globalThis.Error;
    const MockError = class extends OriginalError {
      constructor(message?: string) {
        super(message);
        this.stack =
          'Error\n    at myAppModuleAction (file.js:10:5)\n    at AppModule.register (index.js:5:10)';
      }
    };
    globalThis.Error = MockError as any;
    try {
      expect(resolveConfidentCallerModuleName()).toBe('myAppModuleAction');
    } finally {
      globalThis.Error = OriginalError;
    }
  });

  it('rejects shortened GCM authentication tags and non-12-byte IVs (NIST SP 800-38D)', async () => {
    const { encrypt, decrypt } = await import('../src/crypto');
    const key = Buffer.alloc(32, 7);
    const envelope = encrypt('top-secret', key);

    expect(() =>
      decrypt({ ...envelope, tag: envelope.tag.slice(0, 8) }, key),
    ).toThrow(/GCM authentication tag must be 16 bytes/);
    expect(() => decrypt({ ...envelope, tag: '' }, key)).toThrow(
      /Malformed encrypted envelope/,
    );
    expect(() =>
      decrypt({ ...envelope, iv: envelope.iv.slice(0, 16) }, key),
    ).toThrow(/IV must be 12 bytes/);
  });
});
