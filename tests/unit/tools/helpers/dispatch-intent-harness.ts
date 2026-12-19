/**
 * Shared pieces for the handler-level tests of dispatchIntent: a logger whose calls can be read, `fetch` stubbed with a
 * mock that stands in for IC-MS/ID-MS, and the environment the dispatch path reads, set before each test and put back
 * after it.
 *
 * The importing test file keeps its own `vi.mock(...)` calls (they are hoisted per file), and calls
 * `useDispatchHarness(env)` once at its top level. Each test file gets its own copy of this module, so the mocks here
 * are not shared between files.
 */
import { afterEach, beforeEach, vi } from 'vitest';
import type { Logger } from '../../../../src/core/error-handling';
import { handleDispatchIntentTool, type DispatchIntentResult } from '../../../../src/tools/dispatch-intent';
import type { IntentResolutionResult } from '../../../../src/tools/intent-resolution';
import { getOperationMeta } from '../../../../src/tools/operation-catalogue';
import { signDispatchVerdict } from '../../../../src/tools/dispatch-verdict';
import { useInMemorySpentNonceStore } from './spent-nonce-store';

export const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

export type FetchInit = { method?: string; headers?: Record<string, string>; body?: string };

/** What `fetch` received, call by call: `fetchMock.mock.calls` is `[url, init]`. */
export const fetchMock = vi.fn<(url: string, init?: FetchInit) => Promise<unknown>>();

/** A JSON response from the stubbed service, with an ETag when one is given. */
export function httpResponse(status: number, etag?: string) {
  return {
    status,
    headers: {
      get(name: string) {
        const key = name.toLowerCase();
        if (key === 'content-type') return 'application/json';
        if (key === 'etag') return etag ?? null;
        return null;
      },
    },
    json: async () => ({ ok: true }),
    text: async () => '{"ok":true}',
  };
}

/** The token secret and the two services' hosts the target-id tests run with (`fetch` is stubbed, so nothing is contacted). */
export const DISPATCH_SECRET = 'test-secret-123';
export const IC_MS_URL = 'https://ic-ms:3000';
export const ID_MS_URL = 'https://id-ms:4000';

/** An environment for `useDispatchHarness` with that secret, and IC-MS and ID-MS on their own hosts with their own tokens. */
export const TWO_SERVICE_ENV: Record<string, string> = {
  DISPATCH_TOKEN_SECRET: DISPATCH_SECRET,
  IC_MS_BASE_URL: IC_MS_URL,
  IC_MS_BEARER_TOKEN: 'test-bearer-token',
  ID_MS_BASE_URL: ID_MS_URL,
  ID_MS_BEARER_TOKEN: 'id-ms-token',
};

/**
 * TWO_SERVICE_ENV with neither base URL set: `IC_MS_BASE_URL` and `ID_MS_BASE_URL` are deleted before each test, the secret
 * and both tokens stay (GitHub issue #319).
 */
export const NO_BASE_URL_ENV: Record<string, string | undefined> = { ...TWO_SERVICE_ENV, IC_MS_BASE_URL: undefined, ID_MS_BASE_URL: undefined };

/** Every request the stubbed IC-MS/ID-MS received, in order: method and URL. */
export function sentRequests(): Array<{ method?: string; url: string }> {
  return fetchMock.mock.calls.map(([url, init]) => ({ method: init?.method, url }));
}

/**
 * A resolve result for catalogue operation `operation` the way a caller can post it to dispatchIntent: the caller's own `target`
 * (any shape), its own `dispatch` block (ready by default) and request body.
 */
export function postedResult(
  operation: string,
  target: unknown,
  dispatch?: Record<string, unknown>,
  requestBody: unknown = {}
): IntentResolutionResult {
  const meta = getOperationMeta(operation as never)!;
  return {
    resolved: true,
    operation: {
      service: meta.service,
      operation,
      operationClass: meta.safetyClass,
      inScope: true,
      confidence: 0.9,
      reason: 'defined',
      target,
    },
    dispatch: dispatch ?? { ready: true },
    requestBody,
  } as unknown as IntentResolutionResult;
}

/**
 * `result` as resolveIntent would sign it (issue #237 Phase 2): a `dispatch.verdict` over its operation, target ids and request
 * body, signed with DISPATCH_SECRET (or `secret`) at the current time, beside the posted `dispatch` it already carries. Ready, with no holds,
 * unless `withheld` names some; `noOverride` names the ones that refuse an override. For tests whose subject is what happens
 * after the verdict is checked: a result built here stands in for one resolveIntent returned. Build the result first, then
 * sign it: an edit after signing is a mismatch, as it would be for a real caller.
 */
export function withVerdict(
  result: IntentResolutionResult,
  holds: { withheld?: string[]; noOverride?: string[] } = {},
  secret: string = DISPATCH_SECRET
): IntentResolutionResult {
  const withheld = holds.withheld ?? [];
  const verdictHolds = { ready: withheld.length === 0, withheld, noOverride: holds.noOverride ?? [] };
  const verdict = signDispatchVerdict(result, verdictHolds, secret);
  return { ...result, dispatch: { ready: verdictHolds.ready, ...(result.dispatch ?? {}), verdict } } as IntentResolutionResult;
}

/**
 * postedResult signed with the verdict resolveIntent would sign for it (issue #237 Phase 2): ready unless the posted
 * `dispatch.ready` is false, which is held for an inferred operation, a hold an override lifts. For a test whose subject comes
 * after the readiness and override checks (base URLs, paths, target ids): without a verdict every call would stop there. For an
 * id that cannot fill the path, or none, resolveIntent would sign a hold that refuses override instead; this stands in for it
 * so the dispatcher's own checks are reached.
 */
export function postedSignedResult(
  operation: string,
  target: unknown,
  dispatch?: Record<string, unknown>,
  requestBody?: unknown
): IntentResolutionResult {
  return withVerdict(postedResult(operation, target, dispatch, requestBody), dispatch?.ready === false ? { withheld: ['OPERATION_INFERRED'] } : {});
}

/** One call of the real dispatchIntent handler, logging to `mockLogger`. */
export function dispatchResult(
  resolveResult: IntentResolutionResult,
  extra: { confirmationToken?: string; override?: boolean; dryRun?: boolean } = {}
): Promise<DispatchIntentResult> {
  return handleDispatchIntentTool(null, mockLogger as unknown as Logger, { resolveResult, ...extra });
}

/**
 * Before each test: set each variable in `env` (an `undefined` value deletes it), clear every mock, install a fresh
 * in-memory spent-nonce store, and stub `fetch` so a GET answers 200 with an ETag and anything else answers 200. After each
 * test: unstub `fetch`, clear the installed store (and any cached store selection), and put every variable in `env` back as
 * it was.
 *
 * The store is installed through the test seam (useInMemorySpentNonceStore; OpenSpec change share-dispatch-spent-nonce-store,
 * design D3, cross-agent review CR-003), so no test reaches a database, even with POSTGRES_HOST set in the shell or in `env`.
 * A test may install another store (a stub that fails) with setSpentNonceStoreForTests; it is cleared after the test the
 * same way.
 */
export function useDispatchHarness(env: Record<string, string | undefined>): void {
  let savedEnv: Record<string, string | undefined> = {};

  // Each test starts with no confirmation token or verdict spent, in a store of its own.
  useInMemorySpentNonceStore();

  beforeEach(() => {
    savedEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    setEnv(env);

    vi.clearAllMocks();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'GET' ? httpResponse(200, 'W/"v1"') : httpResponse(200)));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setEnv(savedEnv);
  });
}

function setEnv(values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
