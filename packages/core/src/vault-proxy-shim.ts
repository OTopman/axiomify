/**
 * Vault proxy shim for @axiomify/core.
 *
 * This module is required at runtime by app.ts when a vault is registered.
 * It provides the vaultScope() function that wraps any callable in the correct
 * AsyncLocalStorage context so Vault ABAC policy checks work at request time.
 *
 * This shim uses a conditional require so that @axiomify/core does not need a
 * hard runtime dependency on @axiomify/vault. If vault is not installed, the
 * shim falls back to a passthrough (no-op) implementation.
 *
 * Why a shim file rather than a direct import?
 *   - @axiomify/core must not list @axiomify/vault as a required dependency
 *     (not all users install vault).
 *   - A dynamic require() lets Node resolve vault when present and gracefully
 *     degrade when absent, without TypeScript seeing a broken import path.
 */

const VAULT_ALS_SYMBOL = Symbol.for('axiomify.vault.context.v1');

interface AlsLike<T> {
  run<R>(store: T, callback: () => R): R;
}

let _vaultScope: ((moduleName: string, fn: () => any) => any) | null = null;

function resolveVaultScope():
  ((moduleName: string, fn: () => any) => any) | null {
  if (_vaultScope) return _vaultScope;
  if (typeof require === 'function') {
    for (const specifier of ['@axiomify/vault', '@axiomify/vault/proxy']) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vaultProxy = require(specifier);
        if (typeof vaultProxy.vaultScope === 'function') {
          _vaultScope = vaultProxy.vaultScope;
          return _vaultScope;
        }
      } catch {
        // Try next resolution strategy
      }
    }
  }
  const sharedAls = (globalThis as Record<symbol, unknown>)[
    VAULT_ALS_SYMBOL
  ] as AlsLike<string> | undefined;
  if (sharedAls && typeof sharedAls.run === 'function') {
    return (moduleName, fn) => sharedAls.run(moduleName, fn);
  }
  return null;
}

/**
 * Wraps `fn` in the Vault ABAC AsyncLocalStorage context for `moduleName`.
 * If @axiomify/vault is not installed, `fn` is called directly.
 */
export function vaultScope<T>(moduleName: string, fn: () => T): T {
  const scopeFn = resolveVaultScope();
  if (scopeFn) {
    return scopeFn(moduleName, fn) as T;
  }
  return fn();
}
