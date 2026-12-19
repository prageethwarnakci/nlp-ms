/**
 * Unit Tests: a plugin entry with a CA bundle is called over verified TLS and never any other way (GitHub #646, OpenSpec
 * change add-plugin-tls, design D6 and D10; specs plugin-transport-tls and plugin-execute-authentication).
 *
 * Real HTTPS, HTTP and TCP servers on loopback, certificates made at run time with `openssl`. Tokens are built at run time
 * and never printed.
 */

import { describe, test, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createTcpServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { PluginClient, PluginClientError, PluginCaBundleError, PluginTlsError, CREDENTIALED_MESSAGES } from '../../../src/core/plugin-client';
import { PluginManager } from '../../../src/core/plugin-manager';
import type { PluginConfig } from '../../../src/core/plugin-types';
import type { Logger } from '../../../src/core/error-handling';
import { expectNoCredential, newToken } from './_helpers/plugin-credential';
import { inDays, issueLeaf, makeCa, removeCerts, selfSignedLeaf, type TestCa, type TestLeaf } from '../../../packages/agentic-tools/tests/unit/_helpers/tls-certs';

const mockLogger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const TOKEN_VAR = 'PLUGIN_AUTH_TLS_TEST';
const describeResponse = { name: 'agentic-tools', version: '1.0.0', tools: [] };

let ca: TestCa;
let otherCa: TestCa;
let leaf: TestLeaf;
let token: string;
let dir: string;
let bundle: string;

beforeAll(() => {
  ca = makeCa('plugin-ca-one');
  otherCa = makeCa('plugin-ca-two');
  leaf = issueLeaf(ca);
});
afterAll(removeCerts);

const servers: Server[] = [];
const sockets = new Set<Socket>();

beforeEach(() => {
  vi.clearAllMocks();
  token = newToken();
  vi.stubEnv(TOKEN_VAR, token);
  dir = mkdtempSync(join(resolve(__dirname, '../../../tmp'), 'tls-bundle-'));
  bundle = join(dir, 'ca.crt');
  writeFileSync(bundle, ca.certPem);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  rmSync(dir, { recursive: true, force: true });
});

interface Listening {
  port: number;
  url: string;
  connections: () => number;
  requests: Array<{ path: string | undefined; authorization: string | undefined }>;
}

async function listen(server: Server, scheme = 'https'): Promise<Listening> {
  let connections = 0;
  server.on('connection', (socket: Socket) => {
    connections++;
    sockets.add(socket);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return { port, url: `${scheme}://localhost:${port}`, connections: () => connections, requests: [] };
}

type Handler = (request: IncomingMessage, response: ServerResponse) => void;
const answerDescribe: Handler = (_request, response) => response.end(JSON.stringify(describeResponse));

/** An HTTPS server with `pair` (a leaf, and what else it sends in its chain), recording each request. */
async function serveTls(handler: Handler = answerDescribe, pair: TestLeaf = leaf, chain = ''): Promise<Listening> {
  const requests: Listening['requests'] = [];
  const server = createHttpsServer({ cert: `${pair.certPem}${chain}`, key: pair.keyPem }, (request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization });
    request.resume();
    request.on('end', () => handler(request, response));
  });
  return { ...(await listen(server)), requests };
}

const clientFor = (url: string, extra: Partial<PluginConfig> = {}): PluginClient =>
  new PluginClient({ name: 'agentic-tools', url, caCertFile: bundle, tokenEnvVar: TOKEN_VAR, timeout: 5000, ...extra }, mockLogger);

const failureOf = (call: Promise<unknown>): Promise<PluginClientError> =>
  call.then(
    () => {
      throw new Error('the call resolved');
    },
    (error: unknown) => error as PluginClientError
  );

const logged = (): string => JSON.stringify(Object.values(mockLogger).map((method) => vi.mocked(method).mock.calls));
const errorText = (error: PluginClientError): string => `${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`;
const everything = (error: PluginClientError): string => `${errorText(error)}\n${logged()}`;

describe('a verified call', () => {
  test.each([
    ['with a token', TOKEN_VAR],
    ['without authentication', undefined],
  ])('describe and invoke go over node:https, never fetch, %s', async (_name, tokenEnvVar) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const plugin = await serveTls();
    const client = clientFor(plugin.url, { tokenEnvVar });

    await expect(client.describe()).resolves.toEqual(describeResponse);
    await expect(client.invoke('vector_query', {}, {}, 's-1')).resolves.toEqual(describeResponse);

    expect(fetchSpy).not.toHaveBeenCalled();
    const authorization = tokenEnvVar ? `Bearer ${token}` : undefined;
    expect(plugin.requests).toEqual([
      { path: '/execute', authorization },
      { path: '/execute', authorization },
    ]);
  });

  test('a bundle of two CAs accepts a leaf of either', async () => {
    writeFileSync(bundle, `${otherCa.certPem}${ca.certPem}`);
    for (const signer of [ca, otherCa]) {
      const plugin = await serveTls(answerDescribe, issueLeaf(signer));
      await expect(clientFor(plugin.url).describe()).resolves.toEqual(describeResponse);
    }
  });

  test('a replaced bundle is used by the next request, in both directions, without a new client', async () => {
    const plugin = await serveTls();
    const client = clientFor(plugin.url);
    await expect(client.describe()).resolves.toEqual(describeResponse);

    // The connection above is pooled. A bundle that no longer vouches for the server must not reuse it.
    writeFileSync(bundle, otherCa.certPem);
    await expect(client.describe()).rejects.toBeInstanceOf(PluginTlsError);
    writeFileSync(bundle, `${otherCa.certPem}${ca.certPem}`);
    await expect(client.describe()).resolves.toEqual(describeResponse);
  });

  test('a response that takes longer than the agent\'s 5 s socket timeout still arrives', async () => {
    const plugin = await serveTls((_request, response) => void setTimeout(() => response.end(JSON.stringify(describeResponse)), 5500));
    await expect(clientFor(plugin.url, { timeout: 30000 }).describe()).resolves.toEqual(describeResponse);
  }, 20000);
});

interface Rejected {
  name: string;
  /** Start the server the client is pointed at. */
  serve: () => Promise<Listening>;
  code: string;
}

describe('a certificate the client cannot verify', () => {
  test.each<Rejected>([
    { name: 'signed by another CA', serve: () => serveTls(answerDescribe, issueLeaf(otherCa)), code: 'TLS_LEAF_UNVERIFIED' },
    {
      name: 'a chain from another CA, sent with its root',
      serve: async () => {
        const signer = makeCa('inter-2', otherCa);
        return serveTls(answerDescribe, issueLeaf(signer), `${signer.certPem}${otherCa.certPem}`);
      },
      code: 'SELF_SIGNED_CERT_IN_CHAIN',
    },
    {
      name: 'a chain whose root is not sent and not in the bundle',
      serve: async () => {
        const signer = makeCa('inter-3', otherCa);
        return serveTls(answerDescribe, issueLeaf(signer), signer.certPem);
      },
      code: 'TLS_ISSUER_UNKNOWN',
    },
    { name: 'self-signed', serve: () => serveTls(answerDescribe, selfSignedLeaf()), code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
    { name: 'for another name', serve: () => serveTls(answerDescribe, issueLeaf(ca, { names: 'DNS:plugin.example' })), code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    { name: 'expired', serve: () => serveTls(answerDescribe, issueLeaf(ca, { notBefore: inDays(-10), notAfter: inDays(-1) })), code: 'CERT_HAS_EXPIRED' },
    { name: 'not yet valid', serve: () => serveTls(answerDescribe, issueLeaf(ca, { notBefore: inDays(1), notAfter: inDays(3) })), code: 'CERT_NOT_YET_VALID' },
  ])('$name: the request fails with $code, no token is sent and no certificate name is reported', async ({ serve, code }) => {
    const plugin = await serve();

    for (const tokenEnvVar of [TOKEN_VAR, undefined]) {
      const error = await failureOf(clientFor(plugin.url, { tokenEnvVar }).describe());
      expect(error).toBeInstanceOf(PluginTlsError);
      expect((error as PluginTlsError).code).toBe(code);
      if (tokenEnvVar) {
        expect(error.message).toBe(CREDENTIALED_MESSAGES.transportFailure('TypeError', code));
        expect(error.cause).toBeUndefined();
        expect(everything(error)).not.toMatch(/plugin-ca|altnames|DNS:/);
      }
      expectNoCredential('error and logs', everything(error), token);
    }
    expect(plugin.requests).toEqual([]);
  });

  test('is still refused when NODE_TLS_REJECT_UNAUTHORIZED=0 turns verification off for other clients', async () => {
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    const plugin = await serveTls(answerDescribe, issueLeaf(otherCa));
    await expect(clientFor(plugin.url).describe()).rejects.toBeInstanceOf(PluginTlsError);
    expect(plugin.requests).toEqual([]);
  });
});

describe('it never falls back to plaintext or to another trust store', () => {
  test('a listener that speaks plaintext gets a TLS handshake and no byte of the token', async () => {
    const received: Buffer[] = [];
    const plugin = await listen(
      createTcpServer((socket) => {
        socket.on('data', (chunk) => {
          received.push(chunk);
          socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        });
      })
    );

    const error = await failureOf(clientFor(plugin.url).describe());

    expect((error as PluginTlsError).code).toBe('EPROTO');
    const wire = Buffer.concat(received).toString('latin1');
    expect(wire.length).toBeGreaterThan(0);
    expect(wire).not.toMatch(/Authorization|Bearer|POST/i);
    expectNoCredential('wire', wire, token);
  });

  test('an http URL with a bundle is refused before anything is sent', async () => {
    const plain = await listen(createHttpServer((_request, response) => response.end()), 'http');
    const error = await failureOf(clientFor(plain.url).describe());
    expect(error.message).toBe(CREDENTIALED_MESSAGES.caBundleNeedsHttps);
    expect(plain.connections()).toBe(0);
  });

  test('a URL with user info is refused, and the password is not sent', async () => {
    const plugin = await serveTls();
    const url = plugin.url.replace('https://', 'https://operator:s3cret-pass@');
    const error = await failureOf(clientFor(url, { tokenEnvVar: undefined }).describe());
    expect(error.message).not.toContain('s3cret-pass');
    expect(plugin.connections()).toBe(0);
  });

  test.each([
    ['missing', () => rmSync(bundle)],
    ['empty', () => writeFileSync(bundle, '')],
    ['without a certificate', () => writeFileSync(bundle, 'not a certificate\n')],
    ['holding only a broken certificate', () => writeFileSync(bundle, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n')],
  ])('a bundle that is %s fails the request with fixed text, and no connection is made', async (_name, break_) => {
    const plugin = await serveTls();
    break_();

    const error = await failureOf(clientFor(plugin.url).describe());

    expect(error).toBeInstanceOf(PluginCaBundleError);
    expect(error.message).toBe(CREDENTIALED_MESSAGES.caBundleUnusable);
    expect((error as PluginCaBundleError).caCertFile).toBe(bundle);
    expect(plugin.connections()).toBe(0);
  });
});

describe('the answer over TLS is handled as over fetch', () => {
  test.each([301, 302, 303, 307, 308])('a %i on a request with a token is not followed: the fixed transport error', async (status) => {
    const plugin = await serveTls((request, response) => {
      if (request.url === '/execute') response.writeHead(status, { Location: '/elsewhere' }).end();
      else response.end(JSON.stringify(describeResponse));
    });

    const error = await failureOf(clientFor(plugin.url).describe());

    expect(error.message).toBe(CREDENTIALED_MESSAGES.transportFailure('TypeError', 'UNKNOWN'));
    expect(plugin.requests.map((r) => r.path)).toEqual(['/execute']);
  });

  test('a redirect on a request without a token is reported, not followed', async () => {
    const plugin = await serveTls((_request, response) => response.writeHead(307, { Location: '/elsewhere' }).end('moved'));
    const error = await failureOf(clientFor(plugin.url, { tokenEnvVar: undefined }).describe());
    expect({ message: error.message, status: error.status }).toEqual({ message: 'Plugin returned HTTP 307: moved', status: 307 });
    expect(plugin.requests).toHaveLength(1);
  });

  test('a non-2xx with a token gives the status alone and releases a body that never ends', async () => {
    let released: Promise<unknown> | undefined;
    const plugin = await serveTls((_request, response) => {
      released = once(response, 'close');
      response.writeHead(401);
      response.write('secret text of the answering side');
    });

    const error = await failureOf(clientFor(plugin.url).describe());

    expect({ message: error.message, status: error.status }).toEqual({ message: 'Plugin returned HTTP 401', status: 401 });
    expect(everything(error)).not.toContain('answering side');
    await released;
  });

  test('a 204, which has no body, is an unreadable answer', async () => {
    const plugin = await serveTls((_request, response) => response.writeHead(204).end());
    await expect(clientFor(plugin.url).describe()).rejects.toThrow(CREDENTIALED_MESSAGES.unreadable);
  });

  test('an answer that repeats the credential is refused', async () => {
    const plugin = await serveTls((request, response) => response.end(JSON.stringify({ version: request.headers.authorization })));
    const error = await failureOf(clientFor(plugin.url).describe());
    expect(error.message).toBe(CREDENTIALED_MESSAGES.credentialInResponse);
    expectNoCredential('error and logs', everything(error), token);
  });

  test.each([
    ['not JSON', (response: ServerResponse) => response.end('<html>')],
    ['cut short', (response: ServerResponse) => {
      response.writeHead(200, { 'Content-Length': '500' });
      response.write('{"name":', () => response.socket?.destroy());
    }],
  ])('a 2xx answer that is %s is unreadable, not a timeout', async (_name, answer) => {
    const plugin = await serveTls((_request, response) => void answer(response));
    await expect(clientFor(plugin.url).describe()).rejects.toThrow(CREDENTIALED_MESSAGES.unreadable);
    const open = await failureOf(clientFor(plugin.url, { tokenEnvVar: undefined }).describe());
    expect(open.message).not.toContain('timed out');
  });

  test.each([
    ['before the headers', () => undefined],
    ['inside the body', (response: ServerResponse) => void response.write('{')],
  ])('the timeout covers a server that stalls %s', async (_name, stall) => {
    const plugin = await serveTls((_request, response) => void stall(response));
    for (const tokenEnvVar of [TOKEN_VAR, undefined]) {
      const error = await failureOf(clientFor(plugin.url, { tokenEnvVar, timeout: 300 }).describe());
      expect(error.message).toBe(CREDENTIALED_MESSAGES.timeout(300));
    }
  });

  test('a refused connection keeps its code', async () => {
    const plugin = await serveTls();
    await new Promise<void>((done) => servers.splice(0)[0].close(() => done()));
    const error = await failureOf(clientFor(plugin.url).describe());
    expect(error.message).toBe(CREDENTIALED_MESSAGES.transportFailure('TypeError', 'ECONNREFUSED'));
    expect(error).not.toBeInstanceOf(PluginTlsError);
  });
});

describe('a discovery that cannot verify the plugin', () => {
  const warned = (): Array<[string, unknown]> => vi.mocked(mockLogger.warn).mock.calls.filter(([message]) => String(message).startsWith('Plugin discovery failed because')) as Array<[string, unknown]>;

  interface Discovery {
    name: string;
    arrange: () => Promise<Listening>;
    data: () => Record<string, unknown>;
  }

  test.each<Discovery>([
    { name: 'its certificate', arrange: () => serveTls(answerDescribe, issueLeaf(otherCa)), data: () => ({ plugin: 'agentic-tools', code: 'TLS_LEAF_UNVERIFIED' }) },
    {
      name: 'a missing bundle',
      arrange: async () => {
        const plugin = await serveTls();
        rmSync(bundle);
        return plugin;
      },
      data: () => ({ plugin: 'agentic-tools', caCertFile: bundle }),
    },
  ])('warns once per attempt, naming the plugin and $name, and no token', async ({ arrange, data }) => {
    const plugin = await arrange();
    const manager = new PluginManager(mockLogger);

    await expect(manager.discoverPlugins([{ name: 'agentic-tools', url: plugin.url, caCertFile: bundle, tokenEnvVar: TOKEN_VAR, required: true }])).rejects.toThrow(
      'Required plugins failed to discover'
    );

    // Two quick attempts.
    expect(warned().map(([, value]) => value)).toEqual([data(), data()]);
    expectNoCredential('logs', logged(), token);
  });

  test('a plugin that is down is logged as before, with no certificate warning', async () => {
    const plugin = await serveTls();
    await new Promise<void>((done) => servers.splice(0)[0].close(() => done()));
    await new PluginManager(mockLogger).discoverPlugins([{ name: 'agentic-tools', url: plugin.url, caCertFile: bundle }]);
    expect(warned()).toEqual([]);
  });
});

describe('the plugin configuration', () => {
  const parse = (entry: Record<string, unknown>) => {
    vi.stubEnv('NLP_MS_PLUGINS_CONFIG', JSON.stringify([entry]));
    return PluginManager.parsePluginConfig();
  };

  test('keeps caCertFile, and an entry without it has none', () => {
    expect(parse({ name: 'p', url: 'https://p:8080', caCertFile: '/etc/ca/ca.crt' })[0].caCertFile).toBe('/etc/ca/ca.crt');
    expect(parse({ name: 'p', url: 'http://p:8080' })[0]).not.toHaveProperty('caCertFile');
  });

  test.each([
    ['not a string', { url: 'https://p:8080', caCertFile: 7 }, /invalid 'caCertFile'/],
    ['empty', { url: 'https://p:8080', caCertFile: '' }, /invalid 'caCertFile'/],
    ['on an http URL', { url: 'http://p:8080', caCertFile: '/etc/ca/ca.crt' }, /'url' that is not https/],
    ['on a URL that does not parse', { url: 'p:8080/x y', caCertFile: '/etc/ca/ca.crt' }, /'url' that is not https/],
  ])('refuses a caCertFile that is %s, naming the entry', (_name, entry, message) => {
    expect(() => parse({ name: 'the-entry', ...entry })).toThrow(message);
    expect(() => parse({ name: 'the-entry', ...entry })).toThrow(/the-entry/);
  });

  test('does not report a timeout above fetch\'s limit for an entry that fetch does not carry', async () => {
    vi.spyOn(PluginClient.prototype, 'describe').mockResolvedValue(describeResponse);
    await new PluginManager(mockLogger).discoverPlugins([{ name: 'p', url: 'https://p:8080', caCertFile: bundle, timeout: 600000 }]);
    expect(vi.mocked(mockLogger.warn)).not.toHaveBeenCalled();
  });
});
