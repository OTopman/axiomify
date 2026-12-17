/**
 * Axiomify Scripting Sandbox
 *
 * Provides safe, isolated execution for Pre-request scripts and Post-response
 * test assertions in both Request Builder and Collection Runner.
 *
 * Supports:
 * - `axiomify.*`: Canonical namespace
 * - `$.*`: Concise ergonomic shorthand
 * - `pm.*`: Postman compatibility shim
 */

export interface ScriptRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
  params: Record<string, string>;
}

export interface ScriptResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  responseTime: number;
  data?: any;
  text?: string;
}

export interface TestAssertion {
  name: string;
  passed: boolean;
  error?: string;
  durationMs: number;
}

export interface ScriptExecutionResult {
  success: boolean;
  tests: TestAssertion[];
  mutatedRequest?: Partial<ScriptRequest>;
  mutatedEnv: Record<string, string>;
  logs: string[];
  error?: string;
  durationMs: number;
}

export interface Expectation {
  toBe(expected: any): void;
  toEqual(expected: any): void;
  toBeDefined(): void;
  toBeUndefined(): void;
  toBeNull(): void;
  toBeTruthy(): void;
  toBeFalsy(): void;
  toBeGreaterThan(n: number): void;
  toBeGreaterThanOrEqual(n: number): void;
  toBeLessThan(n: number): void;
  toBeLessThanOrEqual(n: number): void;
  toContain(item: any): void;
  toBeOneOf(array: any[]): void;
  toHaveProperty(prop: string, value?: any): void;
  toThrow(): void;
  toMatch(regex: RegExp | string): void;
  not: Omit<Expectation, 'not'>;
}

export function createExpectation(actual: any, isNot = false): Expectation {
  const fail = (message: string) => {
    throw new Error(message);
  };

  const matchers = {
    toBe(expected: any) {
      const match = actual === expected;
      if (isNot ? match : !match) {
        fail(
          `Expected ${JSON.stringify(actual)} ${isNot ? 'not to be' : 'to be'} ${JSON.stringify(expected)}`,
        );
      }
    },
    toEqual(expected: any) {
      const actualJson = JSON.stringify(actual);
      const expectedJson = JSON.stringify(expected);
      const match = actualJson === expectedJson;
      if (isNot ? match : !match) {
        fail(
          `Expected ${actualJson} ${isNot ? 'not to equal' : 'to equal'} ${expectedJson}`,
        );
      }
    },
    toBeDefined() {
      const match = actual !== undefined;
      if (isNot ? match : !match) {
        fail(`Expected value ${isNot ? 'to be undefined' : 'to be defined'}`);
      }
    },
    toBeUndefined() {
      const match = actual === undefined;
      if (isNot ? match : !match) {
        fail(`Expected value ${isNot ? 'to be defined' : 'to be undefined'}`);
      }
    },
    toBeNull() {
      const match = actual === null;
      if (isNot ? match : !match) {
        fail(
          `Expected ${JSON.stringify(actual)} ${isNot ? 'not to be null' : 'to be null'}`,
        );
      }
    },
    toBeTruthy() {
      const match = Boolean(actual);
      if (isNot ? match : !match) {
        fail(
          `Expected ${JSON.stringify(actual)} ${isNot ? 'to be falsy' : 'to be truthy'}`,
        );
      }
    },
    toBeFalsy() {
      const match = !actual;
      if (isNot ? match : !match) {
        fail(
          `Expected ${JSON.stringify(actual)} ${isNot ? 'to be truthy' : 'to be falsy'}`,
        );
      }
    },
    toBeGreaterThan(n: number) {
      const match = typeof actual === 'number' && actual > n;
      if (isNot ? match : !match) {
        fail(
          `Expected ${actual} ${isNot ? 'not to be greater than' : 'to be greater than'} ${n}`,
        );
      }
    },
    toBeGreaterThanOrEqual(n: number) {
      const match = typeof actual === 'number' && actual >= n;
      if (isNot ? match : !match) {
        fail(
          `Expected ${actual} ${isNot ? 'not to be greater than or equal to' : 'to be greater than or equal to'} ${n}`,
        );
      }
    },
    toBeLessThan(n: number) {
      const match = typeof actual === 'number' && actual < n;
      if (isNot ? match : !match) {
        fail(
          `Expected ${actual} ${isNot ? 'not to be less than' : 'to be less than'} ${n}`,
        );
      }
    },
    toBeLessThanOrEqual(n: number) {
      const match = typeof actual === 'number' && actual <= n;
      if (isNot ? match : !match) {
        fail(
          `Expected ${actual} ${isNot ? 'not to be less than or equal to' : 'to be less than or equal to'} ${n}`,
        );
      }
    },
    toContain(item: any) {
      let match = false;
      if (typeof actual === 'string') {
        match = actual.includes(String(item));
      } else if (Array.isArray(actual)) {
        match = actual.includes(item);
      } else if (actual && typeof actual === 'object') {
        match = item in actual;
      }
      if (isNot ? match : !match) {
        fail(
          `Expected ${JSON.stringify(actual)} ${isNot ? 'not to contain' : 'to contain'} ${JSON.stringify(item)}`,
        );
      }
    },
    toBeOneOf(array: any[]) {
      const match = Array.isArray(array) && array.includes(actual);
      if (isNot ? match : !match) {
        fail(
          `Expected ${JSON.stringify(actual)} ${isNot ? 'not to be one of' : 'to be one of'} ${JSON.stringify(array)}`,
        );
      }
    },
    toHaveProperty(prop: string, value?: any) {
      const hasProp = actual && typeof actual === 'object' && prop in actual;
      const match = hasProp && (value === undefined || actual[prop] === value);
      if (isNot ? match : !match) {
        fail(
          `Expected object ${isNot ? 'not to have property' : 'to have property'} "${prop}"${value !== undefined ? ` with value ${JSON.stringify(value)}` : ''}`,
        );
      }
    },
    toThrow() {
      if (typeof actual !== 'function') {
        fail(`Expected a function to test throwing, got ${typeof actual}`);
      }
      let threw = false;
      try {
        actual();
      } catch {
        threw = true;
      }
      if (isNot ? threw : !threw) {
        fail(`Expected function ${isNot ? 'not to throw' : 'to throw'}`);
      }
    },
    toMatch(regex: RegExp | string) {
      const reg = typeof regex === 'string' ? new RegExp(regex) : regex;
      const match = reg.test(String(actual));
      if (isNot ? match : !match) {
        fail(
          `Expected ${JSON.stringify(actual)} ${isNot ? 'not to match' : 'to match'} ${regex}`,
        );
      }
    },
  };

  Object.defineProperty(matchers, 'not', {
    get() {
      return createExpectation(actual, !isNot);
    },
    configurable: true,
    enumerable: true,
  });

  return matchers as Expectation;
}

export interface SandboxContextOptions {
  request: ScriptRequest;
  response?: ScriptResponse;
  environment?: Record<string, string>;
  timeoutMs?: number;
}

const SANDBOX_RUNTIME_JS = `
  function createExpectation(actual, isNot) {
    if (isNot === undefined) isNot = false;
    function fail(message) {
      throw new Error(message);
    }
    const matchers = {
      toBe(expected) {
        const match = actual === expected;
        if (isNot ? match : !match) {
          fail("Expected " + JSON.stringify(actual) + (isNot ? " not to be " : " to be ") + JSON.stringify(expected));
        }
      },
      toEqual(expected) {
        const actualJson = JSON.stringify(actual);
        const expectedJson = JSON.stringify(expected);
        const match = actualJson === expectedJson;
        if (isNot ? match : !match) {
          fail("Expected " + actualJson + (isNot ? " not to equal " : " to equal ") + expectedJson);
        }
      },
      toBeDefined() {
        const match = actual !== undefined;
        if (isNot ? match : !match) {
          fail("Expected value " + (isNot ? "to be undefined" : "to be defined"));
        }
      },
      toBeUndefined() {
        const match = actual === undefined;
        if (isNot ? match : !match) {
          fail("Expected value " + (isNot ? "to be defined" : "to be undefined"));
        }
      },
      toBeNull() {
        const match = actual === null;
        if (isNot ? match : !match) {
          fail("Expected " + JSON.stringify(actual) + (isNot ? " not to be null" : " to be null"));
        }
      },
      toBeTruthy() {
        const match = Boolean(actual);
        if (isNot ? match : !match) {
          fail("Expected " + JSON.stringify(actual) + (isNot ? " to be falsy" : " to be truthy"));
        }
      },
      toBeFalsy() {
        const match = !actual;
        if (isNot ? match : !match) {
          fail("Expected " + JSON.stringify(actual) + (isNot ? " to be truthy" : " to be falsy"));
        }
      },
      toBeGreaterThan(n) {
        const match = typeof actual === "number" && actual > n;
        if (isNot ? match : !match) {
          fail("Expected " + actual + (isNot ? " not to be greater than " : " to be greater than ") + n);
        }
      },
      toBeGreaterThanOrEqual(n) {
        const match = typeof actual === "number" && actual >= n;
        if (isNot ? match : !match) {
          fail("Expected " + actual + (isNot ? " not to be greater than or equal to " : " to be greater than or equal to ") + n);
        }
      },
      toBeLessThan(n) {
        const match = typeof actual === "number" && actual < n;
        if (isNot ? match : !match) {
          fail("Expected " + actual + (isNot ? " not to be less than " : " to be less than ") + n);
        }
      },
      toBeLessThanOrEqual(n) {
        const match = typeof actual === "number" && actual <= n;
        if (isNot ? match : !match) {
          fail("Expected " + actual + (isNot ? " not to be less than or equal to " : " to be less than or equal to ") + n);
        }
      },
      toContain(item) {
        let match = false;
        if (typeof actual === "string") {
          match = actual.includes(String(item));
        } else if (Array.isArray(actual)) {
          match = actual.includes(item);
        } else if (actual && typeof actual === "object") {
          match = item in actual;
        }
        if (isNot ? match : !match) {
          fail("Expected " + JSON.stringify(actual) + (isNot ? " not to contain " : " to contain ") + JSON.stringify(item));
        }
      },
      toBeOneOf(array) {
        const match = Array.isArray(array) && array.includes(actual);
        if (isNot ? match : !match) {
          fail("Expected " + JSON.stringify(actual) + (isNot ? " not to be one of " : " to be one of ") + JSON.stringify(array));
        }
      },
      toHaveProperty(prop, value) {
        const hasProp = actual && typeof actual === "object" && prop in actual;
        const match = hasProp && (value === undefined || actual[prop] === value);
        if (isNot ? match : !match) {
          fail("Expected object " + (isNot ? "not to have property" : "to have property") + ' "' + prop + '"' + (value !== undefined ? " with value " + JSON.stringify(value) : ""));
        }
      },
      toThrow() {
        if (typeof actual !== "function") {
          fail("Expected a function to test throwing, got " + typeof actual);
        }
        let threw = false;
        try {
          actual();
        } catch {
          threw = true;
        }
        if (isNot ? threw : !threw) {
          fail("Expected function " + (isNot ? "not to throw" : "to throw"));
        }
      },
      toMatch(regex) {
        const reg = typeof regex === "string" ? new RegExp(regex) : regex;
        const match = reg.test(String(actual));
        if (isNot ? match : !match) {
          fail("Expected " + JSON.stringify(actual) + (isNot ? " not to match " : " to match ") + regex);
        }
      },
    };

    Object.defineProperty(matchers, "not", {
      get: function() {
        return createExpectation(actual, !isNot);
      },
      configurable: true,
      enumerable: true,
    });

    return matchers;
  }

  async function runSandbox(script, options) {
    const startTime = Date.now();
    const logs = [];
    const tests = [];

    const envMap = Object.assign({}, options.environment || {});
    const mutatedEnv = {};

    const requestClone = {
      url: options.request.url,
      method: options.request.method,
      headers: Object.assign({}, options.request.headers),
      body:
        typeof options.request.body === "object" && options.request.body !== null
          ? JSON.parse(JSON.stringify(options.request.body))
          : options.request.body,
      params: Object.assign({}, options.request.params),
    };

    let responseData = options.response?.data;
    const responseText = options.response?.text;
    if (options.response && responseData === undefined && responseText) {
      try {
        responseData = JSON.parse(responseText);
      } catch {
        responseData = null;
      }
    }

    const responseObj = options.response
      ? {
          status: options.response.status,
          statusText: options.response.statusText,
          headers: Object.assign({}, options.response.headers),
          responseTime: options.response.responseTime,
          json: () => responseData,
          text: () => (responseText !== undefined ? responseText : JSON.stringify(responseData)),
        }
      : undefined;

    const pendingPromises = [];

    const axiomify = {
      request: requestClone,
      response: responseObj,
      env: {
        get: (key) => envMap[key],
        set: (key, value) => {
          const valStr = String(value);
          envMap[key] = valStr;
          mutatedEnv[key] = valStr;
        },
        unset: (key) => {
          delete envMap[key];
          mutatedEnv[key] = "";
        },
        toObject: () => Object.assign({}, envMap),
      },
      test: (name, fn) => {
        const testStart = Date.now();
        try {
          const res = fn();
          if (res && typeof res.then === "function") {
            pendingPromises.push(
              res
                .then(() => {
                  tests.push({
                    name,
                    passed: true,
                    durationMs: Date.now() - testStart,
                  });
                })
                .catch((err) => {
                  tests.push({
                    name,
                    passed: false,
                    error: err?.message || String(err),
                    durationMs: Date.now() - testStart,
                  });
                }),
            );
            return;
          }
          tests.push({
            name,
            passed: true,
            durationMs: Date.now() - testStart,
          });
        } catch (err) {
          tests.push({
            name,
            passed: false,
            error: err?.message || String(err),
            durationMs: Date.now() - testStart,
          });
        }
      },
      expect: (actual) => createExpectation(actual),
      log: (...args) => {
        logs.push(
          args
            .map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))
            .join(" "),
        );
      },
    };

    const $ = axiomify;

    const pm = {
      test: axiomify.test,
      expect: axiomify.expect,
      response: responseObj
        ? {
            code: responseObj.status,
            status: responseObj.statusText,
            responseTime: responseObj.responseTime,
            headers: responseObj.headers,
            json: responseObj.json,
            text: responseObj.text,
            to: {
              have: {
                status: (code) => {
                  if (responseObj.status !== code) {
                    throw new Error(
                      "expected response code " + responseObj.status + " to be " + code,
                    );
                  }
                },
              },
            },
          }
        : undefined,
      environment: {
        get: axiomify.env.get,
        set: axiomify.env.set,
        unset: axiomify.env.unset,
      },
      variables: {
        get: axiomify.env.get,
        set: axiomify.env.set,
      },
    };

    let scriptError;

    try {
      const consoleShim = {
        log: axiomify.log,
        info: axiomify.log,
        warn: axiomify.log,
        error: axiomify.log,
      };
      const wrappedCode =
        '"use strict"; return (async function(console) { ' +
        script +
        ' }).call(undefined, arguments[3]);';

      const runner = new Function("axiomify", "$", "pm", wrappedCode);

      await runner.call(undefined, axiomify, $, pm, consoleShim);
      if (pendingPromises.length > 0) {
        await Promise.all(pendingPromises);
      }
    } catch (err) {
      scriptError = err?.message || String(err);
    }

    const durationMs = Date.now() - startTime;
    const allTestsPassed = tests.length === 0 || tests.every((t) => t.passed);
    const success = !scriptError && allTestsPassed;

    return {
      success,
      tests,
      mutatedRequest: requestClone,
      mutatedEnv,
      logs,
      error: scriptError,
      durationMs,
    };
  }
`;

function buildFailureResult(
  options: SandboxContextOptions,
  error: string,
  durationMs = 0,
): ScriptExecutionResult {
  return {
    success: false,
    tests: [],
    mutatedRequest: options.request,
    mutatedEnv: {},
    logs: [],
    error,
    durationMs,
  };
}

function executeInSandboxedIframe(
  script: string,
  options: SandboxContextOptions,
  timeoutMs: number,
): Promise<ScriptExecutionResult> {
  return new Promise<ScriptExecutionResult>((resolve) => {
    const nonce =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.cssText =
      'position:fixed;width:0;height:0;border:0;visibility:hidden;pointer-events:none;';

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      window.removeEventListener('message', onMessage);
      iframe.remove();
    };

    const finish = (result: ScriptExecutionResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onMessage = (event: MessageEvent) => {
      if (
        event.source !== iframe.contentWindow ||
        !event.data ||
        event.data.nonce !== nonce
      ) {
        return;
      }
      if (event.data.type === 'ready') {
        iframe.contentWindow?.postMessage(
          { nonce, type: 'exec', script, options },
          '*',
        );
      } else if (event.data.type === 'result') {
        finish(event.data.result);
      } else if (event.data.type === 'error') {
        finish(
          buildFailureResult(
            options,
            event.data.error || 'Sandboxed script execution error',
          ),
        );
      }
    };

    window.addEventListener('message', onMessage);

    timer = setTimeout(() => {
      finish(
        buildFailureResult(
          options,
          `Script execution timed out after ${timeoutMs}ms`,
          timeoutMs,
        ),
      );
    }, timeoutMs);

    iframe.srcdoc = [
      '<!doctype html><html><head>',
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval';\">",
      '</head><body><script>',
      '(function() {',
      '  var postToParent = window.parent.postMessage.bind(window.parent);',
      `  var expectedNonce = ${JSON.stringify(nonce)};`,
      SANDBOX_RUNTIME_JS,
      '  window.addEventListener("message", async function(e) {',
      '    if (e.source !== window.parent || !e.data || e.data.nonce !== expectedNonce || e.data.type !== "exec") return;',
      '    try {',
      '      var res = await runSandbox(e.data.script, e.data.options);',
      '      postToParent({ nonce: expectedNonce, type: "result", result: res }, "*");',
      '    } catch (err) {',
      '      postToParent({ nonce: expectedNonce, type: "error", error: err && err.message ? err.message : String(err) }, "*");',
      '    }',
      '  });',
      '  postToParent({ nonce: expectedNonce, type: "ready" }, "*");',
      '})();',
      '</script></body></html>',
    ].join('\n');

    document.body.appendChild(iframe);
  });
}

async function getNodeVm(): Promise<typeof import('node:vm') | null> {
  if (typeof process === 'undefined' || !process.versions?.node) {
    return null;
  }
  const getter = (process as { getBuiltinModule?: (id: string) => unknown })
    .getBuiltinModule;
  if (typeof getter === 'function') {
    const mod = getter('node:vm');
    if (mod) return mod as typeof import('node:vm');
  }
  try {
    const dynamicImport = Function('m', 'return import(m)') as (
      m: string,
    ) => Promise<typeof import('node:vm')>;
    return await dynamicImport('node:vm');
  } catch {
    return null;
  }
}

async function executeInIsolatedVm(
  script: string,
  options: SandboxContextOptions,
  timeoutMs: number,
): Promise<ScriptExecutionResult> {
  const vm = await getNodeVm();
  if (!vm) {
    return buildFailureResult(
      options,
      'Script sandbox isolation is unavailable in this runtime environment.',
    );
  }

  const vmContext = vm.createContext(Object.create(null));
  const payloadJson = JSON.stringify({
    script,
    options: {
      request: options.request,
      response: options.response,
      environment: options.environment,
    },
  })
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  const vmCode = `"use strict";
const __vmTimers = [];
let __nextVmTimerId = 1;
globalThis.setTimeout = function(fn, ms) {
  const id = __nextVmTimerId++;
  const delay = Number(ms) || 0;
  __vmTimers.push({
    id,
    fn: typeof fn === "function" ? fn : function() {},
    fireAt: Date.now() + Math.max(0, Math.min(delay, 60000)),
  });
  return id;
};
globalThis.clearTimeout = function(id) {
  const idx = __vmTimers.findIndex(function(t) { return t.id === id; });
  if (idx !== -1) __vmTimers.splice(idx, 1);
};
globalThis.__pumpVmTimers = function() {
  if (__vmTimers.length === 0) return;
  const now = Date.now();
  for (let i = __vmTimers.length - 1; i >= 0; i--) {
    if (__vmTimers[i].fireAt <= now) {
      const entry = __vmTimers.splice(i, 1)[0];
      entry.fn();
    }
  }
};
${SANDBOX_RUNTIME_JS}
(async function() {
  const payload = ${payloadJson};
  const result = await runSandbox(payload.script, payload.options);
  return JSON.stringify(result);
})();`;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let pumpInterval: ReturnType<typeof setInterval> | null = null;
  try {
    const vmPromise = vm.runInContext(vmCode, vmContext, {
      timeout: timeoutMs,
    }) as Promise<string>;
    pumpInterval = setInterval(() => {
      try {
        vm.runInContext('globalThis.__pumpVmTimers()', vmContext, {
          timeout: timeoutMs,
        });
      } catch {
        // Execution errors or timeouts during timer pump are handled below
      }
    }, 5);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(new Error(`Script execution timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    const resultJson = await Promise.race([vmPromise, timeoutPromise]);
    return JSON.parse(resultJson) as ScriptExecutionResult;
  } catch (err: any) {
    return buildFailureResult(options, err?.message || String(err), timeoutMs);
  } finally {
    if (pumpInterval) {
      clearInterval(pumpInterval);
    }
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function executeScriptSandbox(
  script: string,
  options: SandboxContextOptions,
): Promise<ScriptExecutionResult> {
  const timeoutMs = options.timeoutMs ?? 1500;

  if (!script || !script.trim()) {
    return {
      success: true,
      tests: [],
      mutatedRequest: options.request,
      mutatedEnv: {},
      logs: [],
      durationMs: 0,
    };
  }

  const isVitestNode =
    typeof process !== 'undefined' &&
    Boolean(process.versions?.node) &&
    Boolean(process.env?.VITEST);

  if (
    !isVitestNode &&
    typeof document !== 'undefined' &&
    typeof window !== 'undefined' &&
    document.body
  ) {
    return executeInSandboxedIframe(script, options, timeoutMs);
  }

  return executeInIsolatedVm(script, options, timeoutMs);
}

/**
 * Built-in snippets for quick insertion into Pre-request and Tests tabs.
 */
export const SCRIPT_SNIPPETS = {
  preRequest: [
    {
      label: 'Set Timestamp Header',
      description: 'Add an X-Timestamp header with current UTC milliseconds',
      code: `const timestamp = Date.now().toString();\n$.request.headers['X-Timestamp'] = timestamp;\n$.env.set('timestamp', timestamp);`,
    },
    {
      label: 'Generate Random UUID',
      description: 'Set a random correlation/request ID header',
      code: `const uuid = 'req-' + Math.random().toString(36).substring(2, 11);\n$.request.headers['X-Request-ID'] = uuid;`,
    },
    {
      label: 'Set Environment Variable',
      description: 'Store a variable into the active environment',
      code: `$.env.set('myKey', 'myValue');`,
    },
    {
      label: 'Log Request Details',
      description: 'Print request debug info into sandbox logs',
      code: `$.log('Executing ' + $.request.method + ' ' + $.request.url);`,
    },
  ],
  test: [
    {
      label: 'Status code: 200 OK',
      description: 'Verify HTTP status is 200',
      code: `$.test('Status code is 200', () => {\n  $.expect($.response.status).toBe(200);\n});`,
    },
    {
      label: 'Status code: 2xx Success',
      description: 'Verify HTTP status is within 200-299',
      code: `$.test('Successful 2xx status', () => {\n  $.expect($.response.status).toBeGreaterThanOrEqual(200);\n  $.expect($.response.status).toBeLessThan(300);\n});`,
    },
    {
      label: 'Latency SLA (< 300ms)',
      description: 'Verify response latency is under threshold',
      code: `$.test('Response time is under 300ms', () => {\n  $.expect($.response.responseTime).toBeLessThan(300);\n});`,
    },
    {
      label: 'Check JSON Field',
      description: 'Verify property exists and contains expected value',
      code: `$.test('Response body contains valid data', () => {\n  const res = $.response.json();\n  $.expect(res).toBeDefined();\n  $.expect(res).toHaveProperty('id');\n});`,
    },
    {
      label: 'Extract Token to Environment',
      description: 'Save auth token from response body to {{token}}',
      code: `$.test('Extract auth token', () => {\n  const res = $.response.json();\n  $.expect(res.token).toBeDefined();\n  $.env.set('token', res.token);\n});`,
    },
    {
      label: 'Array length and items',
      description: 'Verify response list is not empty',
      code: `$.test('Array has items', () => {\n  const list = $.response.json();\n  $.expect(Array.isArray(list)).toBeTruthy();\n  $.expect(list.length).toBeGreaterThan(0);\n});`,
    },
  ],
};
