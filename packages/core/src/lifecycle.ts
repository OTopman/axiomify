import { AxiomifyLogger, defaultLogger } from './internal';
import type {
  AxiomifyRequest,
  AxiomifyResponse,
  HookType,
  RouteDefinition,
} from './types';

export type HookHandlerMap = {
  onRequest: (
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ) => void | Promise<void>;
  onPreHandler: (
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    match: { route: RouteDefinition; params: Record<string, string> },
  ) => void | Promise<void>;
  onPostHandler: (
    req: AxiomifyRequest,
    res: AxiomifyResponse,
    match: { route: RouteDefinition; params: Record<string, string> },
  ) => void | Promise<void>;
  onError: (
    err: unknown,
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ) => void | Promise<void>;
  onClose: (
    req: AxiomifyRequest,
    res: AxiomifyResponse,
  ) => void | Promise<void>;
};

type AnyHookFn = (a?: unknown, b?: unknown, c?: unknown) => unknown;

function isThenable(value: unknown): value is Promise<void> {
  return (
    value !== undefined &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export class HookManager {
  public readonly hooks: { [K in HookType]: HookHandlerMap[K][] } = {
    onRequest: [],
    onPreHandler: [],
    onPostHandler: [],
    onError: [],
    onClose: [],
  };

  // Cached immutable snapshots per hook type. Invalidated only when `add()`
  // is called (typically at startup), so per-request dispatch pays zero
  // `.slice()` allocations while still preserving snapshot isolation if a
  // hook dynamically registers another hook mid-request.
  private readonly _snapshots: Record<HookType, readonly AnyHookFn[] | null> = {
    onRequest: null,
    onPreHandler: null,
    onPostHandler: null,
    onError: null,
    onClose: null,
  };

  constructor(private readonly logger: AxiomifyLogger = defaultLogger) {}

  add<T extends HookType>(type: T, fn: HookHandlerMap[T]): void {
    this.hooks[type].push(fn);
    this._snapshots[type] = null;
  }

  private _getSnapshot(type: HookType): readonly AnyHookFn[] {
    let snap = this._snapshots[type];
    const list = this.hooks[type];
    if (snap === null || snap.length !== list.length) {
      snap = (list as unknown as AnyHookFn[]).slice();
      this._snapshots[type] = snap;
    }
    return snap;
  }

  /**
   * Zero-allocation synchronous-first hook runner.
   * - Returns `undefined` synchronously when no hooks exist or all hooks are
   *   synchronous — zero Promise allocation and zero `.slice()` copy.
   * - Seamlessly transitions to an async continuation only if a hook returns a
   *   thenable, preserving exact sequential order and snapshot semantics.
   */
  public run<T extends HookType>(
    type: T,
    ...args: Parameters<HookHandlerMap[T]>
  ): Promise<void> | void {
    const list = this.hooks[type];
    const len = list.length;
    if (len === 0) return;

    const a = args[0];
    const b = args[1];
    const c = args[2];

    if (len === 1) {
      const ret = (list[0] as unknown as AnyHookFn)(a, b, c);
      return isThenable(ret) ? ret : undefined;
    }

    const snap = this._getSnapshot(type);
    for (let i = 0; i < snap.length; i++) {
      const ret = snap[i](a, b, c);
      if (isThenable(ret)) {
        return this._finishSequential(snap, i + 1, ret, a, b, c);
      }
    }
    return;
  }

  private async _finishSequential(
    snapshot: readonly AnyHookFn[],
    startIdx: number,
    pending: Promise<void>,
    a: unknown,
    b: unknown,
    c: unknown,
  ): Promise<void> {
    await pending;
    for (let i = startIdx; i < snapshot.length; i++) {
      const ret = snapshot[i](a, b, c);
      if (isThenable(ret)) await ret;
    }
  }

  /**
   * Like `run` but swallows errors — used for onError and onClose where a
   * throwing hook must not prevent the finally block from completing.
   *
   * Runs synchronously when all registered hooks are synchronous (zero Promise
   * allocation), falling back to an async continuation only when a hook
   * returns a thenable.
   */
  public runSafe<T extends HookType>(
    type: T,
    ...args: Parameters<HookHandlerMap[T]>
  ): Promise<void> | void {
    const list = this.hooks[type];
    if (list.length === 0) return;

    const a = args[0];
    const b = args[1];
    const c = args[2];
    const snap = this._getSnapshot(type);

    for (let i = 0; i < snap.length; i++) {
      try {
        const ret = snap[i](a, b, c);
        if (isThenable(ret)) {
          return this._finishSafeSequential(type, snap, i + 1, ret, a, b, c);
        }
      } catch (e) {
        this.logger.error(`[Axiomify] Hook "${type}" threw`, { error: e });
      }
    }
    return;
  }

  private async _finishSafeSequential(
    type: HookType,
    snapshot: readonly AnyHookFn[],
    startIdx: number,
    pending: Promise<void>,
    a: unknown,
    b: unknown,
    c: unknown,
  ): Promise<void> {
    try {
      await pending;
    } catch (e) {
      this.logger.error(`[Axiomify] Hook "${type}" threw`, { error: e });
    }
    for (let i = startIdx; i < snapshot.length; i++) {
      try {
        const ret = snapshot[i](a, b, c);
        if (isThenable(ret)) await ret;
      } catch (e) {
        this.logger.error(`[Axiomify] Hook "${type}" threw`, { error: e });
      }
    }
  }
}
