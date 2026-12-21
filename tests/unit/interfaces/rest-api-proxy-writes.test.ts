/**
 * Writes through the /intentManagement/v5/* proxy are off unless an operator turns them on (GitHub issue #805, OpenSpec change
 * disable-ims-proxy-writes-by-default).
 *
 * A proxy write carries the service's own credential and has no verdict, confirmation token, override rule or audit row, so by
 * default every request that would go upstream with a method other than GET answers 403 PROXY_WRITES_DISABLED and nothing is
 * contacted. IMS_PROXY_WRITES_ENABLED turns them on. The proxy GETs do not depend on it.
 *
 * In per-caller mode a write needs the role `proxy-writer` as well as the switch (GitHub issue #405, OpenSpec change
 * add-per-caller-authentication; capability dispatch-override-authorization).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { routerAnswer, routerLogger } from './helpers/rest-router-harness';
import type { UserIdentity } from '../../../src/interfaces/request-context';

const SWITCH = 'IMS_PROXY_WRITES_ENABLED';
const VARIABLES = [SWITCH, 'IC_MS_BASE_URL', 'ID_MS_BASE_URL', 'IC_MS_BEARER_TOKEN', 'ID_MS_BEARER_TOKEN'] as const;

const INTENT = '/intentManagement/v5/intent/int-1';
const SPECS = '/intentManagement/v5/intentSpecification';
const DRAFT = `${SPECS}/draft/draft-1`;
const SPEC = `${SPECS}/ispec-1`;

const PATCH = { 'x-http-method-override': 'PATCH' };

// [method, path, headers, the method that would be sent upstream]
const WRITES: Array<[string, string, Record<string, string>, string]> = [
  ['PUT', INTENT, {}, 'PUT'],
  ['POST', INTENT, {}, 'POST'],
  ['DELETE', INTENT, {}, 'DELETE'],
  ['POST', SPECS, {}, 'POST'],
  ['PUT', DRAFT, {}, 'PUT'],
  ['POST', DRAFT, {}, 'POST'],
  ['DELETE', DRAFT, {}, 'DELETE'],
  ['DELETE', SPEC, {}, 'DELETE'],
  ['POST', INTENT, PATCH, 'PATCH'],
  ['POST', DRAFT, PATCH, 'PATCH'],
  ['GET', INTENT, PATCH, 'PATCH'],
  ['GET', DRAFT, { 'x-http-method-override': 'patch' }, 'PATCH'],
  ['GET', SPEC, PATCH, 'PATCH'],
];
const READS = [INTENT, DRAFT, SPEC];

const REFUSED = { status: 403, body: { success: false, error: { code: 'PROXY_WRITES_DISABLED' } } };

const fetchMock = vi.fn(async (_url: string, _options: RequestInit) => ({ status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' }));
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(VARIABLES.map((key) => [key, process.env[key]]));
  for (const key of VARIABLES) delete process.env[key];
  process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
  process.env.ID_MS_BASE_URL = 'http://id-ms:4000';
  process.env.IC_MS_BEARER_TOKEN = 'service-credential';
  process.env.ID_MS_BEARER_TOKEN = 'service-credential';
  fetchMock.mockClear();
  vi.mocked(routerLogger.warn).mockClear();
  vi.mocked(routerLogger.info).mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of VARIABLES) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('by default: every write is refused and nothing is sent upstream', () => {
  test.each(WRITES)('%s %s %o', async (method, path, headers) => {
    const answer = await routerAnswer(method, path, { any: 'body' }, headers);

    expect(answer).toMatchObject(REFUSED);
    expect(answer.body.error?.message).toContain('intent.dispatch.allowProxyWrites');
    expect(answer.body.error?.message).toContain(SWITCH);
    expect(answer.body.error?.message).toContain('/api/v1/nlp/dispatches');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the refusal is logged with the method and the resource, not the caller-chosen id', async () => {
    await routerAnswer('DELETE', '/intentManagement/v5/intent/an-id-the-caller-chose');

    const logged = vi.mocked(routerLogger.warn).mock.calls.filter((call) => call[0] === 'Proxy write refused');
    expect(logged).toEqual([['Proxy write refused', expect.objectContaining({ method: 'DELETE', resource: '/intentManagement/v5/intent' })]]);
    expect(JSON.stringify(logged)).not.toContain('an-id-the-caller-chose');
  });

  test('a write is refused the same way when the upstream is not configured', async () => {
    delete process.env.IC_MS_BASE_URL;

    expect(await routerAnswer('DELETE', INTENT)).toMatchObject(REFUSED);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(['', ' ', 'false', '0', 'no', 'on', 'enabled', 'tru'])('%j does not turn writes on', async (value) => {
    process.env[SWITCH] = value;

    expect(await routerAnswer('DELETE', INTENT)).toMatchObject(REFUSED);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the proxy GETs do not depend on the switch', () => {
  test.each(READS)('GET %s is forwarded with writes off', async (path) => {
    expect((await routerAnswer('GET', path)).status).toBe(200);
    expect(fetchMock.mock.calls.map(([, options]) => options.method)).toEqual(['GET']);
  });

  test('an override the proxy ignores leaves a GET a GET', async () => {
    expect((await routerAnswer('GET', INTENT, undefined, { 'x-http-method-override': 'DELETE' })).status).toBe(200);
    expect(fetchMock.mock.calls.map(([, options]) => options.method)).toEqual(['GET']);
  });
});

describe('turned on: writes are forwarded with the service credential, and logged', () => {
  test.each(WRITES)('%s %s %o goes upstream as %s', async (method, path, headers, upstreamMethod) => {
    process.env[SWITCH] = 'true';

    expect((await routerAnswer(method, path, { any: 'body' }, headers)).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: upstreamMethod, headers: { Authorization: 'Bearer service-credential' } });
    expect(routerLogger.info).toHaveBeenCalledWith('Proxy write forwarded without dispatch checks', expect.objectContaining({ method: upstreamMethod }));
  });

  test.each(['TRUE', 'True', '1', 'yes', ' true '])('%j turns writes on', async (value) => {
    process.env[SWITCH] = value;

    expect((await routerAnswer('DELETE', INTENT)).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

const caller = (userId: string, roles: string[]): UserIdentity => ({ userId, groups: [], source: 'token', roles });
const WRITER = caller('writer', ['proxy-writer']);
/** Every other role is not enough. */
const OTHER = caller('bob', ['override-approver', 'knowledge-writer']);

const as = (identity: UserIdentity, method: string, path: string, headers: Record<string, string> = {}) =>
  routerAnswer(method, path, { any: 'body' }, headers, undefined, identity);

describe('per-caller mode: a write needs proxy-writer, whether or not writes are on', () => {
  describe.each(['', 'true'])('IMS_PROXY_WRITES_ENABLED=%j', (value) => {
    test.each(WRITES)('%s %s %o without the role is FORBIDDEN and nothing is sent', async (method, path, headers) => {
      process.env[SWITCH] = value;
      const answer = await as(OTHER, method, path, headers);

      expect(answer).toMatchObject({ status: 403, body: { success: false, error: { code: 'FORBIDDEN' } } });
      expect(answer.body.error?.message).toContain('proxy-writer');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(routerLogger.warn).toHaveBeenCalledWith(
        'Access refused',
        expect.objectContaining({ caller: 'bob', role: 'proxy-writer', route: expect.stringContaining(':/intentManagement/v5/') })
      );
    });
  });

  test('the role alone does not turn writes on, and the refusal names the caller', async () => {
    expect(await as(WRITER, 'DELETE', INTENT)).toMatchObject(REFUSED);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(routerLogger.warn).toHaveBeenCalledWith('Proxy write refused', expect.objectContaining({ caller: 'writer' }));
  });

  test.each(WRITES)('%s %s %o by a writer, with writes on, goes upstream as %s', async (method, path, headers, upstreamMethod) => {
    process.env[SWITCH] = 'true';

    expect((await as(WRITER, method, path, headers)).status).toBe(200);
    expect(fetchMock.mock.calls.map(([, options]) => options.method)).toEqual([upstreamMethod]);
    expect(routerLogger.info).toHaveBeenCalledWith(
      'Proxy write forwarded without dispatch checks',
      expect.objectContaining({ caller: 'writer', method: upstreamMethod, route: expect.stringContaining(':/intentManagement/v5/') })
    );
    expect(JSON.stringify(vi.mocked(routerLogger.info).mock.calls.at(-1))).not.toMatch(/int-1|draft-1|ispec-1/);
  });

  test.each(READS)('GET %s is open to a caller with no role', async (path) => {
    expect((await as(caller('bob', []), 'GET', path)).status).toBe(200);
    expect((await as(caller('bob', []), 'GET', path, { 'x-http-method-override': 'DELETE' })).status).toBe(200);
    expect(fetchMock.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'GET']);
  });
});
