/**
 * Unit tests: the server in per-caller mode (OpenSpec change add-per-caller-authentication, group 1; capabilities
 * caller-authentication and server-authentication).
 *
 * Real MCPServer instances on loopback ports: who a REST request and an MCP tool call are served as, which credentials are
 * refused, that single-token mode is as before, and the authorisation table that covers every REST route and MCP tool and
 * operation, checked before the request does any work.
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { TestServer } from './_helpers/http-test-server';
import { bearer, mcpCall, mcpClient, sha256, startCallerServer } from './_helpers/per-caller-server';
import { MCP_TOOL_ACCESS, REST_ROUTE_ACCESS, refuseRoute, refuseTool } from '../../../src/interfaces/authorization';
import { RestApiRouter } from '../../../src/interfaces/rest-api';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry';
import { routeDefinitions } from '../../../src/interfaces/routes';
import { requestContext, type UserIdentity } from '../../../src/interfaces/request-context';
import { ConsoleLogger, type Logger } from '../../../src/core/error-handling';
import { MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA } from '../../../src/tools/manage-knowledge';

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
mkdirSync('./tmp', { recursive: true });
const dir = mkdtempSync('./tmp/per-caller-server-');
process.env.NLP_MS_SESSION_DIR = dir;

const SHARED = 'shared-token-of-the-per-caller-server-test';
const ALICE = randomBytes(32).toString('hex');
const BOB = randomBytes(32).toString('hex');

const callersFile = join(dir, 'callers.json');
writeFileSync(
  callersFile,
  JSON.stringify({
    callers: [
      { id: 'alice', tokenSha256: [sha256(ALICE)], roles: ['override-approver'] },
      { id: 'bob', tokenSha256: [sha256(BOB)], roles: [] },
    ],
  })
);

const server = (file: string | null, extra: Record<string, string> = {}, disabled?: string): Promise<TestServer> =>
  startCallerServer(SHARED, file, extra, disabled);

async function restVersion(target: TestServer, headers: Record<string, string>): Promise<{ status: number; identity?: unknown; text: string }> {
  const response = await fetch(`${target.baseUrl}/api/v1/version`, { headers });
  const text = await response.text();
  const body = JSON.parse(text) as { data?: { result?: { identity?: unknown } } };
  return { status: response.status, identity: body.data?.result?.identity, text };
}

async function mcpIdentity(client: Client): Promise<unknown> {
  return (JSON.parse((await mcpCall(client, 'version')).content[0].text) as { identity?: unknown }).identity;
}

const identity = (userId: string, roles: string[]) => ({ userId, groups: [], source: 'token', roles });

let perCaller: TestServer;
let startLog: string;

beforeAll(async () => {
  const info = vi.spyOn(ConsoleLogger.prototype, 'info');
  perCaller = await server(callersFile);
  startLog = JSON.stringify(info.mock.calls.filter(([message]) => String(message).startsWith('Authentication')));
  info.mockRestore();
});

afterAll(async () => {
  await perCaller?.server.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('per-caller mode over REST', () => {
  test('logs at start the number of callers and a digest of the file, and no token hash', () => {
    expect(startLog).toContain('"callers":2');
    expect(startLog).toMatch(/"fileDigest":"[0-9a-f]{12}"/);
    expect(startLog).not.toMatch(/[0-9a-f]{64}/);
  });

  test.each([
    { token: ALICE, userId: 'alice', roles: ['override-approver'] },
    { token: BOB, userId: 'bob', roles: [] },
    { token: SHARED, userId: 'shared-token', roles: [] },
  ])('serves $userId as that caller', async ({ token, userId, roles }) => {
    expect(await restVersion(perCaller, bearer(token))).toMatchObject({ status: 200, identity: identity(userId, roles) });
  });

  test('takes the token from X-Nlp-Ms-Authorization first, as before', async () => {
    const answer = await restVersion(perCaller, { ...bearer(BOB), 'X-Nlp-Ms-Authorization': `Bearer ${ALICE}` });
    expect(answer).toMatchObject({ status: 200, identity: identity('alice', ['override-approver']) });
  });

  test.each<{ credential: string; headers: Record<string, string> }>([
    { credential: 'no credential', headers: {} },
    { credential: 'an unknown token', headers: bearer('made-up-unknown-token') },
    { credential: 'a token hash', headers: bearer(sha256(ALICE)) },
    { credential: 'another scheme', headers: { Authorization: `Basic ${ALICE}` } },
  ])('answers $credential with 401 and repeats none of it', async ({ headers }) => {
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
    const answer = await restVersion(perCaller, headers);
    const logged = JSON.stringify(warn.mock.calls);
    warn.mockRestore();

    expect(answer.status).toBe(401);
    for (const secret of [ALICE, sha256(ALICE), 'made-up-unknown-token']) {
      expect(answer.text).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
  });

  test('keeps the public routes public', async () => {
    for (const path of ['/healthz', '/api/v1/openapi']) expect((await fetch(`${perCaller.baseUrl}${path}`)).status).toBe(200);
  });

  test('refuses the shared token when it is switched off, and gives it the roles the setting names when it is on', async () => {
    const off = await server(callersFile, { NLP_MS_SHARED_TOKEN_ENABLED: 'false' });
    const roles = await server(callersFile, { NLP_MS_SHARED_TOKEN_ROLES: 'proxy-writer' });
    try {
      expect((await restVersion(off, bearer(SHARED))).status).toBe(401);
      expect((await restVersion(off, bearer(ALICE))).status).toBe(200);
      expect((await restVersion(roles, bearer(SHARED))).identity).toEqual(identity('shared-token', ['proxy-writer']));
    } finally {
      await off.server.stop();
      await roles.server.stop();
    }
  });

  test('stays authenticated with NLP_MS_AUTH_DISABLED=true', async () => {
    const switched = await server(callersFile, {}, 'true');
    try {
      expect((await restVersion(switched, {})).status).toBe(401);
      expect((await restVersion(switched, bearer('made-up-unknown-token'))).status).toBe(401);
      expect((await restVersion(switched, bearer(ALICE))).status).toBe(200);
    } finally {
      await switched.server.stop();
    }
  });

  test('a broken callers file stops the server being built, with no hash in the message', async () => {
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, JSON.stringify({ callers: [{ id: 'alice', tokenSha256: [sha256(ALICE)], roles: ['writer'] }] }));
    const failure = await server(broken).then(
      () => 'started',
      (error: Error) => error.message
    );
    expect(failure).toContain('callers[0] (id "alice")');
    expect(failure).not.toContain(sha256(ALICE));
  });
});

describe('per-caller mode over MCP', () => {
  test('two callers with a session each read their own identity, and neither session needs a role', async () => {
    const alice = await mcpClient(perCaller, ALICE);
    const bob = await mcpClient(perCaller, BOB);
    try {
      const answers = await Promise.all([mcpIdentity(alice), mcpIdentity(bob), mcpIdentity(alice)]);
      expect(answers).toEqual([identity('alice', ['override-approver']), identity('bob', []), identity('alice', ['override-approver'])]);
    } finally {
      await alice.close();
      await bob.close();
    }
  });

  test('an unknown token cannot open a session', async () => {
    await expect(mcpClient(perCaller, 'made-up-unknown-token')).rejects.toThrow();
  });
});

describe('single-token mode is as before', () => {
  test('the identity is anonymous, with no roles key', async () => {
    const single = await server(null);
    try {
      const answer = await restVersion(single, bearer(SHARED));
      expect(answer.identity).toEqual({ userId: 'anonymous', groups: [], source: 'token' });
      expect((await restVersion(single, bearer(ALICE))).status).toBe(401);
    } finally {
      await single.server.stop();
    }
  });
});

// ── The authorisation table ──────────────────────────────────────────────────

/** The tools the server registers, read from the shared REST registry, which holds the same set as each MCP server. */
function registeredTools(): string[] {
  return (perCaller.server as unknown as { restRegistry: RestToolRegistry }).restRegistry.getToolNames();
}

const NOBODY: UserIdentity = { userId: 'bob', groups: [], source: 'token', roles: [] };

describe('the authorisation table', () => {
  const routeKeys = routeDefinitions.map((route) => `${route.method}:${route.path}`);

  test('has an entry for every registered REST route, and none for a route that does not exist', () => {
    expect(Object.keys(REST_ROUTE_ACCESS).sort()).toEqual([...routeKeys].sort());
  });

  test('has an entry for every registered MCP tool, and for each operation of a tool that has operations', () => {
    expect(Object.keys(MCP_TOOL_ACCESS).sort()).toEqual(registeredTools());
    expect(Object.keys(MCP_TOOL_ACCESS.manageKnowledge).sort()).toEqual([...MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA.operation.options].sort());
  });

  const PROXY_WRITE_ROUTES = routeKeys.filter((key) => key.includes(':/intentManagement/') && !key.startsWith('GET:'));
  const KNOWLEDGE_WRITE_ROUTES = [
    'DELETE:/api/v1/knowledge',
    'DELETE:/api/v1/knowledge/source/:sourceIdentifier',
    'POST:/api/v1/knowledge',
    'POST:/api/v1/knowledge/rollback',
    'POST:/api/v1/knowledge/source/:sourceIdentifier/reingest',
    'PUT:/api/v1/knowledge',
  ];

  test('a caller with no role is refused the proxy writes and the knowledge base writes, and nothing else', () => {
    expect(PROXY_WRITE_ROUTES).toHaveLength(8);
    expect(routeKeys.filter((key) => refuseRoute(key, NOBODY)).sort()).toEqual([...KNOWLEDGE_WRITE_ROUTES, ...PROXY_WRITE_ROUTES].sort());
    for (const key of PROXY_WRITE_ROUTES) expect(refuseRoute(key, NOBODY)).toMatchObject({ role: 'proxy-writer' });
    for (const key of KNOWLEDGE_WRITE_ROUTES) expect(refuseRoute(key, NOBODY)).toMatchObject({ role: 'knowledge-writer' });

    const refused = registeredTools().flatMap((tool) => {
      const operations = tool === 'manageKnowledge' ? MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA.operation.options : [undefined];
      return operations.filter((operation) => refuseTool(tool, { operation }, NOBODY)).map((operation) => `${tool} ${operation}`);
    });
    expect(refused.sort()).toEqual(['deleteAll', 'deleteByUri', 'ingest', 'rollback'].map((operation) => `manageKnowledge ${operation}`));
  });

  test('a proxy read route asked to send another method needs proxy-writer', () => {
    const read = 'GET:/intentManagement/v5/intent/:id';
    expect(refuseRoute(read, NOBODY, 'GET')).toBeUndefined();
    expect(refuseRoute(read, NOBODY, 'PATCH')).toMatchObject({ role: 'proxy-writer' });
    expect(refuseRoute(read, { ...NOBODY, roles: ['proxy-writer'] }, 'PATCH')).toBeUndefined();
    expect(refuseRoute('GET:/intentManagement/v5/not-listed', { ...NOBODY, roles: ['proxy-writer'] }, 'PATCH')).toBeDefined();
  });

  test('refuses what it does not list, and a request with no identity, but not a public route', () => {
    expect(refuseRoute('GET:/api/v1/not-listed', NOBODY)).toBeDefined();
    expect(refuseRoute('GET:/api/v1/version', undefined)).toBeDefined();
    expect(refuseRoute('GET:/api/v1/openapi', undefined)).toBeUndefined();
    expect(refuseTool('notListed', {}, NOBODY)).toBeDefined();
    expect(refuseTool('version', {}, undefined)).toBeDefined();
    for (const operation of ['unknown', 'toString', '__proto__', 'constructor', undefined, 7]) {
      expect(refuseTool('manageKnowledge', { operation }, NOBODY)).toBeDefined();
    }
    for (const name of ['toString', 'constructor', '__proto__']) {
      expect(refuseTool(name, {}, NOBODY)).toBeDefined();
      expect(refuseRoute(name, NOBODY)).toBeDefined();
    }
  });
});

/** One request through a router in per-caller mode, as `identityOfRequest` (or outside any request context). */
async function routed(router: RestApiRouter, url: string, identityOfRequest: UserIdentity | undefined): Promise<{ status: number; code?: string; message?: string }> {
  let status = 0;
  let text = '';
  const res = {
    setHeader: () => undefined,
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: string) => {
      text = chunk ?? '';
    },
  } as unknown as ServerResponse;
  await requestContext.run({ identity: identityOfRequest }, () => router.handleRequest({ method: 'GET', url, headers: {} } as unknown as IncomingMessage, res));
  const error = (text ? JSON.parse(text) : {}).error as { code?: string; message?: string } | undefined;
  return { status, code: error?.code, message: error?.message };
}

function perCallerRouter(): { router: RestApiRouter; logger: Logger; discovery: ReturnType<typeof vi.fn> } {
  const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
  const registry = new RestToolRegistry(logger);
  const discovery = vi.fn(() => []);
  registry.getToolsFiltered = discovery as unknown as RestToolRegistry['getToolsFiltered'];
  const router = new RestApiRouter(registry, {} as never, logger, undefined, { perCallerAccess: true });
  return { router, logger, discovery };
}

describe('the check in the REST router', () => {
  test('refuses a registered route with no table entry, before any handler', async () => {
    const { router, logger } = perCallerRouter();
    router.getRouteRegistry().register({ path: '/api/v1/unlisted', method: 'GET', description: 'no entry', tags: [], response: {} as never });

    expect(await routed(router, '/api/v1/unlisted', NOBODY)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(logger.warn).toHaveBeenCalledWith('Access refused', expect.objectContaining({ caller: 'bob', route: 'GET:/api/v1/unlisted' }));
  });

  test('refuses a listed route for a request with no identity, and its handler does not run', async () => {
    const { router, discovery } = perCallerRouter();

    expect(await routed(router, '/api/v1/tools', undefined)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(discovery).not.toHaveBeenCalled();
    expect(await routed(router, '/api/v1/tools', NOBODY)).toMatchObject({ status: 200 });
    expect(discovery).toHaveBeenCalledTimes(1);
  });

  test('names the role a route needs, logs it, and serves a caller who has it', async () => {
    const table = REST_ROUTE_ACCESS as Record<string, string>;
    table['GET:/api/v1/tools'] = 'proxy-writer';
    try {
      const { router, logger, discovery } = perCallerRouter();
      const refused = await routed(router, '/api/v1/tools', NOBODY);

      expect(refused).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect(refused.message).toContain('proxy-writer');
      expect(discovery).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith('Access refused', expect.objectContaining({ caller: 'bob', role: 'proxy-writer' }));
      expect(await routed(router, '/api/v1/tools', { ...NOBODY, roles: ['proxy-writer'] })).toMatchObject({ status: 200 });
    } finally {
      table['GET:/api/v1/tools'] = 'any';
    }
  });

  test('checks no role outside per-caller mode', async () => {
    const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
    const router = new RestApiRouter(new RestToolRegistry(logger), {} as never, logger);
    expect(await routed(router, '/api/v1/tools', undefined)).toMatchObject({ status: 200 });
  });
});

describe('the check in the MCP tool wrapper', () => {
  test('refuses an operation that needs a role, with isError naming it, and the handler does not run', async () => {
    const table = MCP_TOOL_ACCESS.manageKnowledge as Record<string, string>;
    table.search = 'knowledge-writer';
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
    const info = vi.spyOn(ConsoleLogger.prototype, 'info');
    const bob = await mcpClient(perCaller, BOB);
    try {
      const refused = await mcpCall(bob, 'manageKnowledge', { operation: 'search', query: 'anything' });

      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('knowledge-writer');
      expect(info).not.toHaveBeenCalledWith('Processing manageKnowledge tool request', expect.anything());
      expect(warn).toHaveBeenCalledWith('Access refused', expect.objectContaining({ caller: 'bob', tool: 'manageKnowledge', role: 'knowledge-writer' }));
    } finally {
      table.search = 'any';
      warn.mockRestore();
      info.mockRestore();
      await bob.close();
    }
  });

  test('refuses a tool with no table entry, with a tool that has an output schema too', async () => {
    const table = MCP_TOOL_ACCESS as Record<string, unknown>;
    const entry = table.askQueries;
    delete table.askQueries;
    const bob = await mcpClient(perCaller, BOB);
    try {
      const refused = await mcpCall(bob, 'askQueries', { query: 'anything' });

      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('not permitted');
    } finally {
      table.askQueries = entry;
      await bob.close();
    }
  });
});

// The identity has to reach the dispatch handler through the real server, over REST and through the MCP SDK.
describe('override: true through the server (GitHub issue #405)', () => {
  // A whole operation: the MCP SDK checks the arguments against the tool's schema before the handler runs.
  const operation = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.9, reason: 'defined' };
  const overriding = { resolveResult: { resolved: true, operation, requestBody: {} }, override: true };
  const missingRole = { error: { code: 'OVERRIDE_NOT_ALLOWED', message: expect.stringContaining('override-approver') } };
  // Past the role check, the unsigned result is refused for its verdict.
  const pastTheRole = { reason: 'VERDICT_MISSING', error: { code: 'OVERRIDE_NOT_ALLOWED' } };

  async function overRest(token: string): Promise<unknown> {
    const response = await fetch(`${perCaller.baseUrl}/api/v1/nlp/dispatches`, {
      method: 'POST',
      headers: { ...bearer(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(overriding),
    });
    return ((await response.json()) as { data?: { result?: unknown } }).data?.result;
  }

  async function overMcp(token: string): Promise<unknown> {
    const client = await mcpClient(perCaller, token);
    try {
      return JSON.parse((await mcpCall(client, 'dispatchIntent', overriding)).content[0].text);
    } finally {
      await client.close();
    }
  }

  test.each([
    { transport: 'REST', send: overRest },
    { transport: 'MCP', send: overMcp },
  ])('over $transport, bob is refused for the role and alice gets past it', async ({ send }) => {
    expect(await send(BOB)).toMatchObject(missingRole);
    expect(await send(ALICE)).toMatchObject(pastTheRole);
  });
});
