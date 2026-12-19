/**
 * Unit tests for the plugin's TLS listener (GitHub #646, OpenSpec change add-plugin-tls, design D4, D5 and D10; spec
 * plugin-transport-tls): which listener starts, what it refuses to start with, the routes over TLS, the reload of a
 * replaced pair and the expiry warning.
 *
 * Certificates are made at run time (./_helpers/tls-certs.ts). Tokens are built at run time and never printed.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { once } from 'node:events';
import { randomBytes, X509Certificate } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest, Server as HttpsServer } from 'node:https';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import type { TLSSocket } from 'node:tls';

import { startServer } from '../../src/index';
import { TLS_CERT_FILE_ENV, TLS_KEY_FILE_ENV, TLS_RELOAD_INTERVAL_MS } from '../../src/tls';
import { rawExchange } from './_helpers/raw-http';
import { inDays, issueLeaf, makeCa, removeCerts, type LeafOptions, type TestCa, type TestLeaf } from './_helpers/tls-certs';

const SERVER_TOKEN = randomBytes(32).toString('hex');
const WORKER_TOKEN = randomBytes(32).toString('hex');
const DAY_MS = 24 * 60 * 60 * 1000;

let ca: TestCa;
/** The pair most tests serve, and a second one that replaces it. */
let first: TestLeaf;
let second: TestLeaf;
/** The files the plugin is given; a test replaces their content, as the kubelet does with a mounted Secret. */
let mountDir: string;
let certFile: string;
let keyFile: string;

let lines: Array<{ method: string; line: string }>;
let started: Server[];

beforeAll(() => {
  ca = makeCa();
  first = issueLeaf(ca);
  second = issueLeaf(ca);
});
afterAll(removeCerts);

beforeEach(() => {
  mountDir = mkdtempSync(join(resolve(__dirname, '../../tmp'), 'tls-mount-'));
  certFile = join(mountDir, 'tls.crt');
  keyFile = join(mountDir, 'tls.key');
  mount(first);
  lines = [];
  started = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push({ method, line: args.map((a) => String(a)).join(' ') });
    });
  }
});

afterEach(async () => {
  for (const server of started) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(mountDir, { recursive: true, force: true });
});

function mount(leaf: TestLeaf): void {
  copyFileSync(leaf.certPath, certFile);
  copyFileSync(leaf.keyPath, keyFile);
}

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  PORT: '0',
  HOST: '127.0.0.1',
  AGENTIC_TOOLS_SERVER_TOKEN: SERVER_TOKEN,
  AGENTIC_TOOLS_WORKER_TOKEN: WORKER_TOKEN,
  [TLS_CERT_FILE_ENV]: certFile,
  [TLS_KEY_FILE_ENV]: keyFile,
  ...extra,
});

async function start(extra: NodeJS.ProcessEnv = {}): Promise<{ server: Server; port: number }> {
  const server = startServer(env(extra), vi.fn());
  if (!server) throw new Error(`the plugin did not start: ${lines.map((l) => l.line).join('\n')}`);
  started.push(server);
  if (!server.listening) await once(server, 'listening');
  return { server, port: (server.address() as AddressInfo).port };
}

interface Reply {
  status: number;
  serial: string;
  body: string;
}

/** One request on a new TLS connection, verified against the test CA. */
function tlsCall(port: number, path: string, options: { method?: string; token?: string; body?: string } = {}): Promise<Reply> {
  return new Promise((done, fail) => {
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        servername: 'localhost',
        port,
        path,
        method: options.method ?? 'GET',
        ca: ca.certPem,
        agent: false,
        headers: options.token === undefined ? {} : { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
      },
      (response) => {
        const serial = (response.socket as TLSSocket).getPeerCertificate().serialNumber;
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => done({ status: response.statusCode ?? 0, serial, body }));
      }
    );
    request.on('error', fail);
    request.end(options.body);
  });
}

const serialOf = (leaf: TestLeaf): string => new X509Certificate(leaf.certPem).serialNumber;
const servedSerial = async (port: number): Promise<string> => (await tlsCall(port, '/health')).serial;

/** The parsed log events of one name. */
const events = (name: string): Array<Record<string, unknown>> =>
  lines.flatMap(({ line }) => {
    if (!line.startsWith('{')) return [];
    const parsed = JSON.parse(line) as Record<string, unknown>;
    return parsed.event === name ? [parsed] : [];
  });

/** Nothing of a private key in any line: not the PEM armour and not a line of its base64. */
function holdsKeyMaterial(leaf: TestLeaf): boolean {
  const text = lines.map((l) => l.line).join('\n');
  return text.includes('PRIVATE KEY') || leaf.keyPem.split('\n').some((part) => part.length > 20 && text.includes(part));
}

describe('which listener starts', () => {
  it('serves every route over TLS on the port, health without a token and POST /execute behind one', async () => {
    const { server, port } = await start();
    expect(server).toBeInstanceOf(HttpsServer);

    expect((await tlsCall(port, '/health')).status).toBe(200);
    expect((await tlsCall(port, '/ready')).status).toBe(200);
    const describe_ = JSON.stringify({ hook: 'describe' });
    expect((await tlsCall(port, '/execute', { method: 'POST', body: describe_ })).status).toBe(401);
    const accepted = await tlsCall(port, '/execute', { method: 'POST', body: describe_, token: SERVER_TOKEN });
    expect({ status: accepted.status, name: JSON.parse(accepted.body).name }).toEqual({ status: 200, name: 'agentic-tools' });
    expect(events('plugin_tls_certificate')).toMatchObject([{ level: 'info', serialNumber: serialOf(first) }]);
    expect(String(events('plugin_tls_certificate')[0].validTo)).not.toBe('');
  });

  it('answers no plaintext request', async () => {
    const { port } = await start();
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });

  it('refuses a caller with no token before it is invited to send a body, over TLS as without', async () => {
    const { port } = await start();
    const payload = JSON.stringify({ hook: 'describe' });
    const head = (token: string[]) => [
      'POST /execute HTTP/1.1', `Host: localhost:${port}`, 'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(payload)}`, 'Expect: 100-continue', 'Connection: close', ...token,
    ];
    const refused = await rawExchange(port, head([]), { body: payload, afterContinue: true, ca: ca.certPem });
    expect(refused.statuses).toEqual([401]);
    const accepted = await rawExchange(port, head([`Authorization: Bearer ${SERVER_TOKEN}`]), { body: payload, afterContinue: true, ca: ca.certPem });
    expect(accepted.statuses).toEqual([100, 200]);
  });

  it('serves a leaf followed by its intermediate as a chain', async () => {
    const intermediate = makeCa('intermediate', ca);
    const leaf = issueLeaf(intermediate);
    writeFileSync(certFile, `${leaf.certPem}${intermediate.certPem}`);
    copyFileSync(leaf.keyPath, keyFile);
    const { port } = await start();
    expect((await tlsCall(port, '/health')).status).toBe(200);
  });

  it('with neither variable serves plain HTTP, as before', async () => {
    const { server, port } = await start({ [TLS_CERT_FILE_ENV]: undefined, [TLS_KEY_FILE_ENV]: '' });
    expect(server).not.toBeInstanceOf(HttpsServer);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    expect(events('plugin_tls_certificate')).toEqual([]);
  });
});

interface Refusal {
  name: string;
  /** Arrange the files or the environment; returns what differs from `env()`. */
  arrange: () => NodeJS.ProcessEnv;
  cause: RegExp;
}

const leafWith = (options: LeafOptions) => () => {
  mount(issueLeaf(ca, options));
  return {};
};
const write = (file: () => string, content: string) => () => {
  writeFileSync(file(), content);
  return {};
};

describe('it does not start with unusable TLS material', () => {
  it.each<Refusal>([
    { name: 'only the certificate is configured', arrange: () => ({ [TLS_KEY_FILE_ENV]: undefined }), cause: new RegExp(TLS_KEY_FILE_ENV) },
    { name: 'only the key is configured', arrange: () => ({ [TLS_CERT_FILE_ENV]: '' }), cause: new RegExp(TLS_CERT_FILE_ENV) },
    { name: 'the certificate file is missing', arrange: () => ({ [TLS_CERT_FILE_ENV]: `${certFile}.gone` }), cause: /certificate file cannot be read/ },
    { name: 'the key file is missing', arrange: () => ({ [TLS_KEY_FILE_ENV]: `${keyFile}.gone` }), cause: /key file cannot be read/ },
    { name: 'the certificate is not PEM', arrange: write(() => certFile, 'not a certificate'), cause: /certificate cannot be parsed/ },
    { name: 'the key is not a key', arrange: write(() => keyFile, 'not a key'), cause: /key cannot be parsed/ },
    {
      name: 'an intermediate in the file is broken',
      arrange: () => {
        writeFileSync(certFile, `${first.certPem}-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n`);
        return {};
      },
      cause: /cannot be used/,
    },
    { name: 'the key belongs to another certificate', arrange: () => (copyFileSync(second.keyPath, keyFile), {}), cause: /does not match/ },
    { name: 'the certificate is expired', arrange: leafWith({ notBefore: inDays(-10), notAfter: inDays(-1) }), cause: /expired/ },
    { name: 'the certificate is not yet valid', arrange: leafWith({ notBefore: inDays(1), notAfter: inDays(10) }), cause: /not yet valid/ },
  ])('exits non-zero without listening when $name', ({ arrange, cause }) => {
    const changed = arrange();
    const exit = vi.fn();
    const server = startServer(env(changed), exit);

    expect(server).toBeUndefined();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    const errors = lines.filter((call) => call.method === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].line).toMatch(cause);
    expect(lines.some(({ line }) => /listening/i.test(line))).toBe(false);
    expect(holdsKeyMaterial(first)).toBe(false);
  });
});

describe('a replaced pair', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  });

  const tick = (times = 1) => vi.advanceTimersByTimeAsync(TLS_RELOAD_INTERVAL_MS * times);

  it('is served to new connections after a reload interval, and its serial is logged', async () => {
    const { port } = await start();
    mount(second);
    expect(await servedSerial(port)).toBe(serialOf(first));
    await tick();
    expect(await servedSerial(port)).toBe(serialOf(second));
    expect(events('plugin_tls_certificate').map((e) => e.serialNumber)).toEqual([serialOf(first), serialOf(second)]);
    // Unchanged files are not applied or logged again.
    await tick(3);
    expect(events('plugin_tls_certificate')).toHaveLength(2);
  });

  interface Broken {
    name: string;
    replace: () => void;
    cause: RegExp;
  }

  it.each<Broken>([
    { name: 'does not match', replace: () => copyFileSync(second.certPath, certFile), cause: /does not match/ },
    { name: 'is expired', replace: () => mount(issueLeaf(ca, { notBefore: inDays(-10), notAfter: inDays(-1) })), cause: /expired/ },
    { name: 'is missing', replace: () => rmSync(keyFile), cause: /key file cannot be read/ },
  ])('is not applied when it $name: the old pair stays, with one error, until a good pair arrives', async ({ replace, cause }) => {
    const { port } = await start();
    replace();
    await tick(3);
    expect(await servedSerial(port)).toBe(serialOf(first));
    expect(events('plugin_tls_reload_failed')).toHaveLength(1);
    expect(events('plugin_tls_reload_failed')[0]).toMatchObject({ level: 'error', message: expect.stringMatching(cause) });
    expect(holdsKeyMaterial(second)).toBe(false);

    mount(second);
    await tick();
    expect(await servedSerial(port)).toBe(serialOf(second));
  });

  it('that is not valid yet is applied once it becomes valid', async () => {
    const { port } = await start();
    const later = issueLeaf(ca, { notBefore: inDays(1 / 24), notAfter: inDays(30) });
    mount(later);
    await tick();
    expect(await servedSerial(port)).toBe(serialOf(first));
    await tick(70);
    // The server presents it; this client still checks against its own (real) clock, so it reads the serial from the log.
    expect(events('plugin_tls_certificate').at(-1)?.serialNumber).toBe(serialOf(later));
  });

  it('is no longer watched once the server is closed', async () => {
    const { server } = await start();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    started.length = 0;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the expiry warning', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  });

  const warnings = () => events('plugin_tls_certificate_expiring');

  it('is written at start and once a day while under 14 days remain', async () => {
    mount(issueLeaf(ca, { notAfter: inDays(10) }));
    await start();
    expect(warnings()).toMatchObject([{ level: 'warn' }]);
    await vi.advanceTimersByTimeAsync(DAY_MS - TLS_RELOAD_INTERVAL_MS);
    expect(warnings()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2 * TLS_RELOAD_INTERVAL_MS);
    expect(warnings()).toHaveLength(2);
  });

  it('is written when the certificate crosses 14 days while the plugin runs', async () => {
    mount(issueLeaf(ca, { notAfter: inDays(14 + 1 / 24) }));
    await start();
    expect(warnings()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(warnings()).toHaveLength(1);
  });

  it('is not written for a certificate with 90 days left', async () => {
    await start();
    await vi.advanceTimersByTimeAsync(2 * DAY_MS);
    expect(warnings()).toEqual([]);
  });
});
