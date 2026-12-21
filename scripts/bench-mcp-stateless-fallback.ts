/**
 * Benchmark: what an MCP follow-up served by the stateless fallback costs, next to `initialize` and a follow-up on an owned
 * session (GitHub #406, OpenSpec change lift-single-replica-guard, task 4.4 and design D2, "Authentication is optional").
 *
 * This is a measuring script, not a test: it asserts nothing about speed, so a slow machine fails nothing. Run it by hand:
 *
 *   npx tsx scripts/bench-mcp-stateless-fallback.ts [--requests 3000] [--warmup 300] [--concurrency 8,32] [--method tools/list|ping] [--json]
 *
 * Three cases run under the same concurrent workload, with authentication off and on:
 *   initialize  a new session, closed again by a DELETE (so no session outlives its cycle). The latency is the initialize POST;
 *               the DELETE is not timed, but its work is in the cycle's wall time and CPU. The rate is cycles per second.
 *   owned       `tools/list` for a session the server holds (the session path).
 *   fallback    the same `tools/list`, for a session id the server does not hold, on the second server (the fallback path).
 * `--method ping` swaps the follow-up for `ping`, which does no work of its own, so the difference between owned and fallback
 * is then the cost of building and closing a server for the request, without the tool list's schema conversion.
 *
 * The servers (the holder, A, and the second server, B, with the fallback on) run in a child process, so the CPU time and the
 * resident set size reported are the servers' own, not the load generator's. Each case first sends `--warmup` requests that are
 * discarded, then `--requests` that are measured. The child's stdout goes to /dev/null: the fallback logs one info line per
 * request, as it does in a cluster, and an owned follow-up logs none.
 *
 * Memory: "RSS peak delta" is the child's peak resident set size during the case minus its size at the start (after a forced
 * collection); it moves in steps of tens of MiB with V8's heap growth and says little. "heap after GC delta" is the heap in use
 * after a forced collection at the end of the case minus the same at the start: a server or transport that was never released
 * would show as growth there.
 *
 * Reading the numbers: the child is one Node process, so it saturates about one core, and the load generator is another process
 * on the same machine. CPU per request is the figure that carries over to other machines; requests per second and latency are
 * for this machine only.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { Agent, request as httpRequest } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { cpus, totalmem, platform, release } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const AUTH_TOKEN = 'bench-token-not-a-secret';
const PROTOCOL_VERSION = '2025-06-18';

type CaseName = 'initialize' | 'owned' | 'fallback';
const CASES: CaseName[] = ['initialize', 'owned', 'fallback'];

// ---------------------------------------------------------------------------------------------------------------------
// The server role: two MCPServers in one child process, measured over IPC
// ---------------------------------------------------------------------------------------------------------------------

type ToChild =
  | { type: 'auth'; on: boolean }
  | { type: 'gc' }
  | { type: 'sample'; id: number }
  | { type: 'peak-reset' }
  | { type: 'stop' };

type FromChild =
  | { type: 'ready'; holderPort: number; otherPort: number }
  | { type: 'sample'; id: number; cpuMicros: number; rssBytes: number; peakRssBytes: number; heapUsedBytes: number };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function runServerRole(): Promise<void> {
  process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'bench-key-not-used';
  mkdirSync(join(process.cwd(), 'tmp'), { recursive: true });
  const sessionDir = mkdtempSync(join(process.cwd(), 'tmp', 'bench-sessions-'));
  process.env.NLP_MS_SESSION_DIR = sessionDir;
  delete process.env.NLP_MS_AUTH_TOKEN;
  // A server with no token refuses every request (GitHub #806), so the cases without one switch authentication off. A
  // configured token is required whatever this says, so the authenticated cases are unaffected.
  process.env.NLP_MS_AUTH_DISABLED = 'true';
  delete process.env.PORT;
  delete process.env.MCP_STATELESS_FALLBACK;

  const { MCPServer } = await import('../src/interfaces/mcp');
  const { NlpMs } = await import('../src/core');
  const holderPort = await freePort();
  const otherPort = await freePort();
  const make = (port: number, statelessFallback: boolean) =>
    new MCPServer(new NlpMs(), { name: 'nlp-ms-bench', version: '0.0.0-bench', description: 'benchmark server', port, host: '127.0.0.1', statelessFallback });
  const holder = make(holderPort, true);
  const other = make(otherPort, true);
  await holder.start();
  await other.start();

  // The resident set size is sampled while a case runs, so a peak that a garbage collection hides at the end is still seen.
  let peakRss = process.memoryUsage.rss();
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
  }, 25);

  process.on('message', async (message: ToChild) => {
    if (message.type === 'auth') {
      if (message.on) process.env.NLP_MS_AUTH_TOKEN = AUTH_TOKEN;
      else delete process.env.NLP_MS_AUTH_TOKEN;
    } else if (message.type === 'gc') {
      (globalThis as { gc?: () => void }).gc?.();
      peakRss = process.memoryUsage.rss();
    } else if (message.type === 'peak-reset') {
      peakRss = process.memoryUsage.rss();
    } else if (message.type === 'sample') {
      const usage = process.cpuUsage();
      const rss = process.memoryUsage.rss();
      peakRss = Math.max(peakRss, rss);
      process.send?.({
        type: 'sample',
        id: message.id,
        cpuMicros: usage.user + usage.system,
        rssBytes: rss,
        peakRssBytes: peakRss,
        heapUsedBytes: process.memoryUsage().heapUsed,
      } satisfies FromChild);
    } else if (message.type === 'stop') {
      clearInterval(sampler);
      await holder.stop();
      await other.stop();
      rmSync(sessionDir, { recursive: true, force: true });
      process.exit(0);
    }
  });
  process.send?.({ type: 'ready', holderPort, otherPort } satisfies FromChild);
}

// ---------------------------------------------------------------------------------------------------------------------
// The load generator
// ---------------------------------------------------------------------------------------------------------------------

interface Sample {
  cpuMicros: number;
  rssBytes: number;
  peakRssBytes: number;
  heapUsedBytes: number;
}

class ServerProcess {
  private child!: ChildProcess;
  private nextId = 1;
  private readonly waiting = new Map<number, (sample: Sample) => void>();
  holderPort = 0;
  otherPort = 0;

  async start(): Promise<void> {
    // stdout to /dev/null, stderr kept, IPC for control. The script's own execArgv carries tsx's loader to the child.
    this.child = fork(process.argv[1], ['--server'], { execArgv: [...process.execArgv, '--expose-gc'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    await new Promise<void>((resolve, reject) => {
      this.child.on('error', reject);
      this.child.on('exit', code => reject(new Error(`The server process exited with code ${code} before it was ready`)));
      this.child.on('message', (message: FromChild) => {
        if (message.type === 'ready') {
          this.holderPort = message.holderPort;
          this.otherPort = message.otherPort;
          resolve();
        } else if (message.type === 'sample') {
          this.waiting.get(message.id)?.(message);
          this.waiting.delete(message.id);
        }
      });
    });
  }

  get pid(): number {
    return this.child.pid ?? 0;
  }

  send(message: ToChild): void {
    this.child.send(message);
  }

  sample(): Promise<Sample> {
    const id = this.nextId++;
    return new Promise(resolve => {
      this.waiting.set(id, resolve);
      this.send({ type: 'sample', id });
    });
  }

  async stop(): Promise<void> {
    const exited = new Promise<void>(resolve => this.child.once('exit', () => resolve()));
    this.send({ type: 'stop' });
    await Promise.race([exited, new Promise<void>(resolve => setTimeout(resolve, 10000))]);
    if (this.child.exitCode === null) this.child.kill('SIGKILL');
  }
}

interface Reply {
  status: number;
  sessionId: string | null;
}

function call(agent: Agent, port: number, method: 'POST' | 'DELETE', headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/',
        method,
        agent,
        headers: { ...headers, ...(payload === undefined ? {} : { 'Content-Length': Buffer.byteLength(payload) }) },
      },
      res => {
        res.on('data', () => undefined);
        res.on('end', () => resolve({ status: res.statusCode ?? 0, sessionId: (res.headers['mcp-session-id'] as string | undefined) ?? null }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const baseHeaders = (authOn: boolean, sessionId?: string): Record<string, string> => ({
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  'mcp-protocol-version': PROTOCOL_VERSION,
  ...(authOn ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
  ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
});

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'bench', version: '1.0.0' } },
};

function expectStatus(what: string, reply: Reply, ...allowed: number[]): void {
  if (!allowed.includes(reply.status)) throw new Error(`${what}: expected ${allowed.join(' or ')}, got ${reply.status}`);
}

/** Run `total` operations with at most `concurrency` in flight; each returns its own latency in milliseconds. */
async function runPhase(total: number, concurrency: number, operation: (worker: number) => Promise<number>): Promise<{ latencies: number[]; wallMs: number }> {
  const latencies: number[] = [];
  let issued = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async (_, worker) => {
      while (issued < total) {
        issued += 1;
        // In sequence on purpose: a caller sends its next request only after the last one returned, so `concurrency` is the load.
        latencies.push(await operation(worker));
      }
    })
  );
  return { latencies, wallMs: performance.now() - started };
}

/** The JSON-RPC method of the owned and fallback follow-ups (`--method`). */
let followUpMethod = 'tools/list';

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

interface Result {
  auth: 'off' | 'on';
  callers: number;
  case: CaseName;
  requests: number;
  perSecond: number;
  p50: number;
  p95: number;
  p99: number;
  cpuMsPerRequest: number;
  cpuSeconds: number;
  rssStartMiB: number;
  rssPeakDeltaMiB: number;
  heapRetainedDeltaMiB: number;
}

const MiB = 1024 * 1024;
let rpcId = 100;

async function runCase(server: ServerProcess, authOn: boolean, callers: number, which: CaseName, sessions: string[], warmup: number, measured: number): Promise<Result> {
  const agent = new Agent({ keepAlive: true, maxSockets: callers });
  try {
    const operation = async (worker: number): Promise<number> => {
      const begun = performance.now();
      if (which === 'initialize') {
        const created = await call(agent, server.holderPort, 'POST', baseHeaders(authOn), INITIALIZE);
        const elapsed = performance.now() - begun;
        expectStatus('initialize', created, 200);
        if (!created.sessionId) throw new Error('initialize returned no session id');
        // Close the session this cycle created, so none outlives it. Not timed.
        expectStatus('DELETE', await call(agent, server.holderPort, 'DELETE', baseHeaders(authOn, created.sessionId)), 200);
        return elapsed;
      }
      const port = which === 'owned' ? server.holderPort : server.otherPort;
      const reply = await call(agent, port, 'POST', baseHeaders(authOn, sessions[worker % sessions.length]), { jsonrpc: '2.0', id: rpcId++, method: followUpMethod, params: {} });
      const elapsed = performance.now() - begun;
      expectStatus(which, reply, 200);
      // The fallback answers with no session id; the holder repeats the one it issued.
      if (which === 'fallback' && reply.sessionId) throw new Error('the fallback issued a session id');
      return elapsed;
    };

    await runPhase(warmup, callers, operation); // discarded
    server.send({ type: 'gc' });
    await new Promise(resolve => setTimeout(resolve, 100));
    const before = await server.sample();
    const { latencies, wallMs } = await runPhase(measured, callers, operation);
    const after = await server.sample();
    // What the case left on the heap once garbage is collected: a server or transport that was never released would show here.
    server.send({ type: 'gc' });
    await new Promise(resolve => setTimeout(resolve, 100));
    const settled = await server.sample();
    const sorted = [...latencies].sort((x, y) => x - y);
    const cpuMs = (after.cpuMicros - before.cpuMicros) / 1000;
    return {
      auth: authOn ? 'on' : 'off',
      callers,
      case: which,
      requests: latencies.length,
      perSecond: latencies.length / (wallMs / 1000),
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      cpuMsPerRequest: cpuMs / latencies.length,
      cpuSeconds: cpuMs / 1000,
      rssStartMiB: before.rssBytes / MiB,
      rssPeakDeltaMiB: (after.peakRssBytes - before.rssBytes) / MiB,
      heapRetainedDeltaMiB: (settled.heapUsedBytes - before.heapUsedBytes) / MiB,
    };
  } finally {
    agent.destroy();
  }
}

function argument(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

interface Options {
  measured: number;
  warmup: number;
  concurrencies: number[];
  asJson: boolean;
  followUp: string;
}

const isPositiveInteger = (value: number): boolean => Number.isInteger(value) && value > 0;

function parseOptions(): Options {
  const measured = Number(argument('requests', '3000'));
  const warmup = Number(argument('warmup', '300'));
  const concurrencies = argument('concurrency', '8,32').split(',').map(Number);
  const followUp = argument('method', 'tools/list');
  if (followUp !== 'tools/list' && followUp !== 'ping') throw new Error('--method must be tools/list or ping');
  if (![measured, warmup, ...concurrencies].every(isPositiveInteger)) {
    throw new Error('--requests, --warmup and --concurrency must be positive integers (--concurrency is a comma-separated list)');
  }
  return { measured, warmup, concurrencies, asJson: process.argv.includes('--json'), followUp };
}

/** Initialize one session on the holder and send the `initialized` notification; returns the session id. */
async function openSession(agent: Agent, server: ServerProcess, authOn: boolean): Promise<string> {
  const created = await call(agent, server.holderPort, 'POST', baseHeaders(authOn), INITIALIZE);
  expectStatus('initialize (setup)', created, 200);
  expectStatus(
    'initialized (setup)',
    await call(agent, server.holderPort, 'POST', baseHeaders(authOn, created.sessionId!), { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
    202
  );
  return created.sessionId!;
}

/** One session per caller on the holder; the owned and fallback cases both follow up on these. */
async function openSessions(server: ServerProcess, authOn: boolean, callers: number): Promise<string[]> {
  const setup = new Agent({ keepAlive: true, maxSockets: callers });
  const sessions: string[] = [];
  try {
    for (let index = 0; index < callers; index++) {
      // In sequence on purpose: the setup is not timed, and one request at a time keeps the holder quiet before a case starts.
      sessions.push(await openSession(setup, server, authOn));
    }
  } finally {
    setup.destroy();
  }
  return sessions;
}

/** The three cases for one authentication setting and caller count; progress goes to stderr unless `--json` keeps it quiet. */
async function runCases(server: ServerProcess, authOn: boolean, callers: number, sessions: string[], options: Options): Promise<Result[]> {
  const results: Result[] = [];
  for (const which of CASES) {
    // One case at a time on purpose: cases that overlapped would load the servers together and skew each other's figures.
    const result = await runCase(server, authOn, callers, which, sessions, options.warmup, options.measured);
    results.push(result);
    if (!options.asJson) process.stderr.write(`  done: auth ${result.auth}, ${callers} callers, ${which}: ${result.perSecond.toFixed(0)}/s\n`);
  }
  return results;
}

async function measureAll(server: ServerProcess, options: Options): Promise<Result[]> {
  const results: Result[] = [];
  for (const authOn of [false, true]) {
    server.send({ type: 'auth', on: authOn });
    for (const callers of options.concurrencies) {
      // In sequence on purpose: the next setting starts only once the previous one's cases are done, so the server carries one load at a time.
      const sessions = await openSessions(server, authOn, callers);
      results.push(...(await runCases(server, authOn, callers, sessions, options)));
    }
  }
  return results;
}

function describeMachine(options: Options) {
  return {
    node: process.version,
    platform: `${platform()} ${release()}`,
    cores: cpus().length,
    cpuModel: cpus()[0]?.model ?? 'unknown',
    memoryGiB: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
    requestsPerCase: options.measured,
    warmupPerCase: options.warmup,
    followUp: options.followUp,
  };
}

const renderRow = (r: Result): string =>
  `| ${r.auth} | ${r.callers} | ${r.case} | ${r.perSecond.toFixed(0)} | ${r.p50.toFixed(1)} | ${r.p95.toFixed(1)} | ${r.p99.toFixed(1)} | ${r.cpuMsPerRequest.toFixed(2)} | ${r.cpuSeconds.toFixed(1)} | ${r.rssStartMiB.toFixed(0)} | ${r.rssPeakDeltaMiB.toFixed(1)} | ${r.heapRetainedDeltaMiB.toFixed(1)} |`;

function renderTable(machine: ReturnType<typeof describeMachine>, results: Result[]): string {
  return [
    `Machine: ${machine.cores} cores (${machine.cpuModel}), ${machine.memoryGiB} GiB, ${machine.platform}, node ${machine.node}`,
    `Per case: ${machine.warmupPerCase} warm-up requests (discarded), then ${machine.requestsPerCase} measured. initialize = one new session, closed by a DELETE (rate is cycles/s, latency is the initialize POST). owned and fallback = ${machine.followUp}.`,
    '',
    '| auth | callers | case | req/s | p50 ms | p95 ms | p99 ms | server CPU ms/req | server CPU s | RSS at start MiB | RSS peak delta MiB | heap after GC delta MiB |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...results.map(renderRow),
    '',
  ].join('\n');
}

async function main(): Promise<void> {
  const options = parseOptions();
  followUpMethod = options.followUp;

  const server = new ServerProcess();
  await server.start();
  let results: Result[];
  try {
    results = await measureAll(server, options);
  } finally {
    await server.stop();
  }

  const machine = describeMachine(options);
  process.stdout.write(options.asJson ? `${JSON.stringify({ machine, results }, null, 2)}\n` : renderTable(machine, results));
}

if (process.argv.includes('--server')) {
  runServerRole().catch(error => {
    process.stderr.write(`server role failed: ${String(error)}\n`);
    process.exit(1);
  });
} else {
  main().catch(error => {
    process.stderr.write(`benchmark failed: ${String(error)}\n`);
    process.exit(1);
  });
}
