/**
 * Axiomify Unbiased Multi-Framework Benchmark Runner (3-Round Balanced Median)
 *
 * Methodology:
 *  - Isolated child process per framework (NODE_ENV=production), unique port.
 *  - Strict pre-flight correctness verification on every endpoint before timing
 *    (verifies exact JSON fields, unknown-field stripping, 400 on invalid body,
 *    401 on missing auth, security headers + X-Request-Id on /protected).
 *  - Thermal-neutral 3-round balanced ordering:
 *      * Round 1: Interleaved uWS / node:http order
 *      * Round 2: Reversed order
 *      * Round 3: Half-rotated order
 *    Every server runs once early, once mid, and once late. Final metrics are
 *    the MEDIAN across all rounds (with full per-round array preserved in JSON)
 *    to eliminate macOS Intel Turbo Boost / thermal-throttle bias.
 *  - Measures:
 *      * Cold startup time (median of 3 fresh spawns -> READY, ms)
 *      * Idle & post-load memory (RSS & HeapUsed, MB)
 *      * S1a: GET /ping (pipelining=1, realistic HTTP/1.1 keep-alive)
 *      * S1b: GET /ping (pipelining=10, synthetic peak throughput)
 *      * S2:  GET /users/42/posts/99?include=comments&limit=20&sort=desc (p=1)
 *      * S3:  POST /users valid JSON + schema validation + unknown-key strip (p=1)
 *      * S4:  POST /users invalid JSON payload rejection -> 400 (p=1)
 *      * S5:  GET /protected (Request-ID + security headers + Bearer auth, p=1)
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTH_TOKEN,
  INVALID_USER_PAYLOAD,
  VALID_USER_PAYLOAD,
} from './shared.mjs';

const require = createRequire(import.meta.url);
const autocannon = require('../../node_modules/autocannon');

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVERS_DIR = join(__dirname, 'servers');

const ROUNDS = Number(process.env.BENCH_ROUNDS || 3);
const WARMUP_SEC = Number(process.env.BENCH_WARMUP || 1);
const DURATION_SEC = Number(process.env.BENCH_DURATION || 2);
const CONNECTIONS = Number(process.env.BENCH_CONNS || 64);
const WORKERS = Number(process.env.BENCH_WORKERS || 2);
const SERVER_COOLDOWN_MS = Number(process.env.BENCH_SERVER_COOLDOWN_MS || 1200);
const ROUND_COOLDOWN_MS = Number(process.env.BENCH_ROUND_COOLDOWN_MS || 8000);

// Interleaved uWS and node:http order so neither transport sits in one thermal block
const SERVERS = [
  { id: 'raw-uws', label: 'Raw uWebSockets.js', transport: 'uWS (C++)', file: 'raw-uws.mjs', port: 3200, envelope: false },
  { id: 'raw-node-http', label: 'Raw Node.js http', transport: 'node:http', file: 'raw-node-http.mjs', port: 3205, envelope: false },
  { id: 'axiomify-native-flat', label: 'Axiomify Native (flat JSON)', transport: 'uWS (C++)', file: 'axiomify-native-flat.mjs', port: 3201, envelope: false },
  { id: 'fastify', label: 'Fastify 5 (AJV + fast-json)', transport: 'node:http', file: 'fastify.mjs', port: 3208, envelope: false },
  { id: 'hyper-express', label: 'HyperExpress 6', transport: 'uWS (C++)', file: 'hyper-express.mjs', port: 3204, envelope: false },
  { id: 'polka', label: 'Polka 0.5', transport: 'node:http', file: 'polka.mjs', port: 3206, envelope: false },
  { id: 'axiomify-native', label: 'Axiomify Native (default envelope)', transport: 'uWS (C++)', file: 'axiomify-native.mjs', port: 3202, envelope: true },
  { id: 'hono', label: 'Hono 4 (@hono/node-server)', transport: 'node:http', file: 'hono.mjs', port: 3207, envelope: false },
  { id: 'axiomify-native-helmet', label: 'Axiomify Native (+Helmet+ReqId)', transport: 'uWS (C++)', file: 'axiomify-native-helmet.mjs', port: 3214, envelope: false },
  { id: 'fastify-helmet', label: 'Fastify 5 (+@fastify/helmet+ReqId)', transport: 'node:http', file: 'fastify-helmet.mjs', port: 3215, envelope: false },
  { id: 'axiomify-native-hardened', label: 'Axiomify Native (+Helmet+Sec+ReqId)', transport: 'uWS (C++)', file: 'axiomify-native-hardened.mjs', port: 3203, envelope: false },
  { id: 'koa', label: 'Koa 2 (@koa/router)', transport: 'node:http', file: 'koa.mjs', port: 3209, envelope: false },
  { id: 'hapi', label: 'Hapi 21 (Joi)', transport: 'node:http', file: 'hapi.mjs', port: 3211, envelope: false },
  { id: 'express', label: 'Express 5', transport: 'node:http', file: 'express.mjs', port: 3210, envelope: false },
  { id: 'nestjs-fastify', label: 'NestJS 11 (Fastify + class-val)', transport: 'node:http', file: 'nestjs-fastify.mjs', port: 3212, envelope: false },
  { id: 'nestjs-express', label: 'NestJS 11 (Express + class-val)', transport: 'node:http', file: 'nestjs-express.mjs', port: 3213, envelope: false },
];

const SCENARIOS = [
  { id: 'ping_p1', name: 'GET /ping (p=1 keep-alive)', path: '/ping', method: 'GET', pipelining: 1, expectedStatusClass: '2xx' },
  { id: 'ping_p10', name: 'GET /ping (p=10 pipelined)', path: '/ping', method: 'GET', pipelining: 10, expectedStatusClass: '2xx' },
  { id: 'params_query', name: 'GET /users/:id/posts/:postId?...', path: '/users/42/posts/99?include=comments&limit=20&sort=desc', method: 'GET', pipelining: 1, expectedStatusClass: '2xx' },
  { id: 'post_valid', name: 'POST /users (validate + strip)', path: '/users', method: 'POST', pipelining: 1, headers: { 'content-type': 'application/json' }, body: VALID_USER_PAYLOAD, expectedStatusClass: '2xx' },
  { id: 'post_invalid', name: 'POST /users (invalid -> 400)', path: '/users', method: 'POST', pipelining: 1, headers: { 'content-type': 'application/json' }, body: INVALID_USER_PAYLOAD, expectedStatusClass: '4xx' },
  { id: 'protected', name: 'GET /protected (Headers+ReqId+Auth)', path: '/protected', method: 'GET', pipelining: 1, headers: { authorization: AUTH_TOKEN }, expectedStatusClass: '2xx' },
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : +((s[mid - 1] + s[mid]) / 2).toFixed(2);
}

function getRoundOrder(list, roundIdx) {
  if (roundIdx % 3 === 0) return [...list];
  if (roundIdx % 3 === 1) return [...list].reverse();
  const half = Math.floor(list.length / 2);
  return [...list.slice(half), ...list.slice(0, half)];
}

function startServer(srv) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [join(SERVERS_DIR, srv.file), String(srv.port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'production' },
    });

    let ready = false;
    let stderrBuf = '';
    const timer = setTimeout(() => {
      if (!ready) {
        child.kill('SIGKILL');
        reject(new Error(`Timeout waiting for READY (${stderrBuf.trim()})`));
      }
    }, 15_000);

    child.stdout.on('data', (chunk) => {
      if (!ready && chunk.toString().includes('READY')) {
        ready = true;
        clearTimeout(timer);
        resolve({ child, startupMs: +(performance.now() - t0).toFixed(1) });
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
    });

    child.on('exit', (code, signal) => {
      if (!ready) {
        clearTimeout(timer);
        reject(new Error(`Exited before READY (code=${code} signal=${signal}): ${stderrBuf.trim().slice(0, 300)}`));
      }
    });
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 2000).unref();
  });
}

function unwrap(body, isEnvelope) {
  return isEnvelope ? body.data : body;
}

async function preflight(srv, fullCheck) {
  const base = `http://127.0.0.1:${srv.port}`;

  if (fullCheck) {
    const rPing = await fetch(`${base}/ping`);
    if (rPing.status !== 200) throw new Error(`/ping returned ${rPing.status}`);
    const pingData = unwrap(await rPing.json(), srv.envelope);
    if (pingData?.ok !== true || pingData?.msg !== 'pong') {
      throw new Error(`/ping bad body: ${JSON.stringify(pingData)}`);
    }

    const rParams = await fetch(`${base}/users/42/posts/99?include=comments&limit=20&sort=desc`);
    if (rParams.status !== 200) throw new Error(`/users/:id/posts/:postId returned ${rParams.status}`);
    const pData = unwrap(await rParams.json(), srv.envelope);
    if (pData.userId !== '42' || pData.postId !== '99' || pData.include !== 'comments' || pData.limit !== 20 || pData.sort !== 'desc') {
      throw new Error(`params/query mismatch: ${JSON.stringify(pData)}`);
    }

    const rValid = await fetch(`${base}/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: VALID_USER_PAYLOAD,
    });
    if (rValid.status !== 201) throw new Error(`POST /users valid returned ${rValid.status}: ${await rValid.text()}`);
    const vData = unwrap(await rValid.json(), srv.envelope);
    if (vData.email !== 'ada@example.com' || vData.age !== 36 || 'extraUnknownField' in vData) {
      throw new Error(`POST /users validation/strip failed: ${JSON.stringify(vData)}`);
    }

    const rInvalid = await fetch(`${base}/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: INVALID_USER_PAYLOAD,
    });
    if (rInvalid.status !== 400) {
      throw new Error(`POST /users invalid returned ${rInvalid.status} (expected 400)`);
    }

    const rUnauth = await fetch(`${base}/protected`);
    if (rUnauth.status !== 401) throw new Error(`/protected unauth returned ${rUnauth.status}`);
    const rAuth = await fetch(`${base}/protected`, { headers: { authorization: AUTH_TOKEN } });
    if (rAuth.status !== 200) throw new Error(`/protected auth returned ${rAuth.status}`);
    if (!rAuth.headers.get('x-request-id')) throw new Error(`/protected missing x-request-id`);
    if (rAuth.headers.get('x-content-type-options') !== 'nosniff') {
      throw new Error(`/protected missing x-content-type-options: nosniff`);
    }
    const authData = unwrap(await rAuth.json(), srv.envelope);
    if (authData.user !== 'u_42' || authData.ok !== true) {
      throw new Error(`/protected bad body: ${JSON.stringify(authData)}`);
    }
  }

  const rMem = await fetch(`${base}/_mem`);
  return unwrap(await rMem.json(), srv.envelope);
}

async function runCannon(url, scenario, durationSec, connections) {
  return await autocannon({
    url,
    method: scenario.method,
    connections,
    pipelining: scenario.pipelining,
    duration: durationSec,
    workers: WORKERS,
    headers: scenario.headers || {},
    ...(scenario.body ? { body: scenario.body } : {}),
  });
}

function aggregateServer(acc) {
  const scenarios = {};
  for (const sc of SCENARIOS) {
    const arr = acc.rounds.map((r) => r.scenarios[sc.id]).filter(Boolean);
    if (!arr.length) continue;
    const reqs = arr.map((x) => x.reqPerSecAvg);
    scenarios[sc.id] = {
      reqPerSecMedian: Math.round(median(reqs)),
      reqPerSecMin: Math.min(...reqs),
      reqPerSecMax: Math.max(...reqs),
      reqPerSecRounds: reqs,
      latAvgMs: +median(arr.map((x) => x.latAvgMs)).toFixed(2),
      latP50Ms: +median(arr.map((x) => x.latP50Ms)).toFixed(2),
      latP97_5Ms: +median(arr.map((x) => x.latP97_5Ms)).toFixed(2),
      latP99Ms: +median(arr.map((x) => x.latP99Ms)).toFixed(2),
      latMaxMs: +Math.max(...arr.map((x) => x.latMaxMs)).toFixed(2),
      throughputMBs: +median(arr.map((x) => x.throughputMBs)).toFixed(2),
      totalOkCount: arr.reduce((s, x) => s + x.okCount, 0),
      totalUnexpectedStatus: arr.reduce((s, x) => s + x.unexpectedStatus, 0),
      totalErrors: arr.reduce((s, x) => s + x.errors, 0),
      totalTimeouts: arr.reduce((s, x) => s + x.timeouts, 0),
    };
  }

  return {
    id: acc.id,
    label: acc.label,
    transport: acc.transport,
    startupMsMedian: +median(acc.rounds.map((r) => r.startupMs)).toFixed(1),
    startupMsRounds: acc.rounds.map((r) => r.startupMs),
    idleMem: {
      rssMB: +median(acc.rounds.map((r) => r.idleMem.rssMB)).toFixed(2),
      heapUsedMB: +median(acc.rounds.map((r) => r.idleMem.heapUsedMB)).toFixed(2),
    },
    peakMem: {
      rssMB: +Math.max(...acc.rounds.map((r) => r.peakMem.rssMB)).toFixed(2),
      heapUsedMB: +Math.max(...acc.rounds.map((r) => r.peakMem.heapUsedMB)).toFixed(2),
    },
    scenarios,
    errors: acc.errors,
  };
}

async function main() {
  const filter = process.argv.slice(2);
  const selected = filter.length > 0 ? SERVERS.filter((s) => filter.includes(s.id)) : SERVERS;

  const meta = {
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuModel: os.cpus()[0]?.model ?? 'unknown',
    cpuLogicalCores: os.cpus().length,
    totalMemGB: +(os.totalmem() / 1024 / 1024 / 1024).toFixed(1),
    rounds: ROUNDS,
    connections: CONNECTIONS,
    workers: WORKERS,
    warmupSec: WARMUP_SEC,
    durationSec: DURATION_SEC,
    serverCooldownMs: SERVER_COOLDOWN_MS,
    roundCooldownMs: ROUND_COOLDOWN_MS,
  };

  console.log('\n══════════════════════════════════════════════════════════════════════════');
  console.log('  AXIOMIFY UNBIASED MULTI-FRAMEWORK BENCHMARK (3-ROUND BALANCED MEDIAN)');
  console.log(`  Node ${meta.node} | ${meta.platform}/${meta.arch} | ${meta.cpuModel}`);
  console.log(`  Rounds: ${ROUNDS} | Conns: ${CONNECTIONS} | Workers: ${WORKERS} | Warmup: ${WARMUP_SEC}s | Run: ${DURATION_SEC}s`);
  console.log('══════════════════════════════════════════════════════════════════════════\n');

  const accumulators = new Map();
  for (const srv of selected) {
    accumulators.set(srv.id, {
      id: srv.id,
      label: srv.label,
      transport: srv.transport,
      rounds: [],
      errors: [],
    });
  }

  const outPath = join(__dirname, 'results.json');
  const save = () => {
    const results = selected.map((s) => aggregateServer(accumulators.get(s.id)));
    writeFileSync(outPath, JSON.stringify({ meta, results }, null, 2));
  };

  for (let roundIdx = 0; roundIdx < ROUNDS; roundIdx++) {
    const order = getRoundOrder(selected, roundIdx);
    console.log(`\n──────────── ROUND ${roundIdx + 1}/${ROUNDS} (${order.length} servers) ────────────`);

    for (const srv of order) {
      const acc = accumulators.get(srv.id);
      process.stdout.write(`▶ [R${roundIdx + 1} ${srv.id}] `);
      let handle;
      try {
        handle = await startServer(srv);
      } catch (err) {
        console.log(`START FAILED: ${err.message}`);
        acc.errors.push(`R${roundIdx + 1}: ${err.message}`);
        continue;
      }

      try {
        const idleMem = await preflight(srv, roundIdx === 0);
        const scenarioResults = {};

        for (const sc of SCENARIOS) {
          const url = `http://127.0.0.1:${srv.port}${sc.path}`;
          await runCannon(url, sc, WARMUP_SEC, Math.min(40, CONNECTIONS));
          await sleep(150);
          const res = await runCannon(url, sc, DURATION_SEC, CONNECTIONS);

          const okCount = sc.expectedStatusClass === '4xx' ? res['4xx'] : res['2xx'];
          const badCount =
            sc.expectedStatusClass === '4xx'
              ? (res['1xx'] || 0) + (res['2xx'] || 0) + (res['3xx'] || 0) + (res['5xx'] || 0)
              : (res.non2xx || 0);

          scenarioResults[sc.id] = {
            reqPerSecAvg: Math.round(res.requests.average),
            reqPerSecStddev: Math.round(res.requests.stddev),
            latAvgMs: +res.latency.average.toFixed(2),
            latP50Ms: +res.latency.p50.toFixed(2),
            latP97_5Ms: +res.latency.p97_5.toFixed(2),
            latP99Ms: +res.latency.p99.toFixed(2),
            latMaxMs: +res.latency.max.toFixed(2),
            throughputMBs: +(res.throughput.average / 1024 / 1024).toFixed(2),
            okCount,
            unexpectedStatus: badCount,
            errors: res.errors || 0,
            timeouts: res.timeouts || 0,
          };
          await sleep(250);
        }

        const rPeakMem = await fetch(`http://127.0.0.1:${srv.port}/_mem`);
        const peakMem = unwrap(await rPeakMem.json(), srv.envelope);

        acc.rounds.push({
          round: roundIdx + 1,
          startupMs: handle.startupMs,
          idleMem,
          peakMem,
          scenarios: scenarioResults,
        });

        const s = scenarioResults;
        const totalBad = Object.values(s).reduce((sum, x) => sum + x.unexpectedStatus + x.errors + x.timeouts, 0);
        console.log(
          `boot=${handle.startupMs}ms | ` +
            `p1=${s.ping_p1.reqPerSecAvg} p10=${s.ping_p10.reqPerSecAvg} ` +
            `prm=${s.params_query.reqPerSecAvg} post=${s.post_valid.reqPerSecAvg} ` +
            `400=${s.post_invalid.reqPerSecAvg} sec=${s.protected.reqPerSecAvg} | bad=${totalBad}`,
        );
        save();
      } catch (err) {
        console.log(`ERROR: ${err.message}`);
        acc.errors.push(`R${roundIdx + 1}: ${err.message}`);
      } finally {
        await stopServer(handle.child);
        await sleep(SERVER_COOLDOWN_MS);
      }
    }

    if (roundIdx < ROUNDS - 1) {
      console.log(`  Cooling down ${ROUND_COOLDOWN_MS / 1000}s before Round ${roundIdx + 2}...`);
      await sleep(ROUND_COOLDOWN_MS);
    }
  }

  save();
  console.log(`\nSaved 3-round median results to ${outPath}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
