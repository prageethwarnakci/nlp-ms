/**
 * dispatchIntent and the spent-nonce store (OpenSpec change share-dispatch-spent-nonce-store, GitHub issue #350).
 *
 * Spec `dispatch-confirmation-gate`, requirements "A store failure refuses the write and sends nothing" and "Tokens and
 * verdicts from a version with a per-process store are refused"; design D3, D5 and D10:
 *   - any error from the store, at the spend or at the check that guards a bootstrap token, refuses the call with
 *     `status: "error"` and SPENT_NONCE_STORE_UNAVAILABLE, sends nothing, issues no token and returns no request;
 *   - a read, a dry run and a preview that issues no token never touch the store;
 *   - the refusal's log line and audit row carry only the allowlisted fields (cross-agent review CR-004): never the
 *     error's message, detail or stack, which can quote a nonce or a token;
 *   - a token or verdict in the previous format (a version with a per-process store) is refused, so a spend recorded only
 *     in that version's memory can never be followed by a second write here (D10).
 *
 * The whole file runs with POSTGRES_HOST pointing at an unreachable database. The harness installs a fresh in-memory store
 * before each test (cross-agent review CR-003), so the honest flows below prove that no test reaches it.
 */
import { describe, test, expect, vi } from 'vitest';
import { createHmac } from 'crypto';
import { Pool } from 'pg';

vi.mock('../../../src/db/audit-repository', () => ({
  auditResolution: vi.fn(async () => undefined),
  auditDispatch: vi.fn(async () => undefined),
}));

import { auditDispatch } from '../../../src/db/audit-repository';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { buildConfirmationBody, canonicalConfirmationBody } from '../../../src/tools/operation-dispatcher';
import { SpentNonceStoreBusyError } from '../../../src/db/db-error-fields';
import { setSpentNonceStoreForTests, type SpentNonceStore } from '../../../src/tools/confirmation-tokens';
import {
  DISPATCH_SECRET,
  TWO_SERVICE_ENV,
  dispatchResult,
  fetchMock,
  mockLogger,
  postedResult,
  postedSignedResult,
  sentRequests,
  useDispatchHarness,
  withVerdict,
} from './helpers/dispatch-intent-harness';

useDispatchHarness({
  ...TWO_SERVICE_ENV,
  POSTGRES_HOST: '127.0.0.1',
  POSTGRES_PORT: '1',
  POSTGRES_DB: 'nope',
  POSTGRES_USER: 'nope',
  POSTGRES_PASSWORD: 'nope',
});

const TARGET = { intentId: 'int-350' };
const NONCE_CANARY = '0123456789abcdef0123456789abcdef';
const TOKEN_CANARY = `v3.1700000000000.${NONCE_CANARY}.${'c'.repeat(64)}`;
const DETAIL_CANARY = 'Key (nonce_key)=(token:0123456789abcdef0123456789abcdef) already exists.';

/** A database error whose every text field quotes a nonce and a token, as a real constraint or trigger error can. */
function hostileStoreError(): Error {
  const error = new Error(`duplicate key value violates unique constraint: ${DETAIL_CANARY} ${TOKEN_CANARY}`);
  Object.assign(error, { code: '23505', detail: DETAIL_CANARY, hint: TOKEN_CANARY, where: TOKEN_CANARY, constraint: 'spent_nonces_pkey' });
  error.stack = `error: ${TOKEN_CANARY}\n    at spend (${NONCE_CANARY})`;
  return error;
}

/** A store that answers the bootstrap check as `checkAnswer` and the spend as `spendAnswer`, counting the calls. */
function stubStore(behaviour: { check?: () => Promise<boolean>; spend?: () => Promise<'spent' | 'token-used' | 'verdict-used'> }) {
  const calls = { check: 0, spend: 0 };
  const store: SpentNonceStore = {
    kind: 'memory',
    isVerdictSpent: async () => {
      calls.check += 1;
      return (behaviour.check ?? (async () => false))();
    },
    spend: async () => {
      calls.spend += 1;
      return (behaviour.spend ?? (async () => 'spent' as const))();
    },
  };
  return { store, calls };
}

/** A ready, signed deleteIntent result posted without its confirmation body: its preview earns a bootstrap token. */
function readyDelete(): IntentResolutionResult {
  return postedSignedResult('deleteIntent', TARGET);
}

/** Every argument of every logger call, as one text. */
function everythingLogged(): string {
  return JSON.stringify(
    Object.values(mockLogger).flatMap((fn) =>
      fn.mock.calls.map((args: unknown[]) => args.map((a) => (a instanceof Error ? `${a.name} ${a.message} ${a.stack}` : a)))
    )
  );
}

const lastAuditRow = () => vi.mocked(auditDispatch).mock.calls.at(-1)![0] as unknown as Record<string, unknown>;

const STORE_REFUSAL = {
  status: 'error',
  error: { code: 'SPENT_NONCE_STORE_UNAVAILABLE', message: expect.stringContaining('Nothing was sent') },
};

describe('a store failure at the spend refuses the write and sends nothing', () => {
  test('a confirmed write: status error, SPENT_NONCE_STORE_UNAVAILABLE, no fetch, no request or response, and the audit row has the code only', async () => {
    const preview = await dispatchResult(readyDelete());
    const confirmationToken = preview.confirmationToken!;
    expect(confirmationToken).toEqual(expect.any(String));

    const { store, calls } = stubStore({ spend: async () => { throw hostileStoreError(); } });
    setSpentNonceStoreForTests(store);
    const result = await dispatchResult(readyDelete(), { confirmationToken });

    expect(result).toMatchObject(STORE_REFUSAL);
    expect(result.error?.message).toMatch(/try again/i);
    expect(result.request).toBeUndefined();
    expect(result.response).toBeUndefined();
    expect(result.confirmationToken).toBeUndefined();
    expect(calls.spend).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(lastAuditRow()).toMatchObject({ outcome: 'error', http_status: null, request_path: null, downstream_response: null });
    expect(lastAuditRow().error_detail).toEqual({ code: 'SPENT_NONCE_STORE_UNAVAILABLE', message: result.error!.message });
  });

  test('a spend the store rejects only later (as at its deadline) is refused the same way', async () => {
    const preview = await dispatchResult(readyDelete());
    const { store } = stubStore({
      spend: () => new Promise((_resolve, reject) => setTimeout(() => reject(Object.assign(new Error('deadline'), { name: 'SpentNonceStoreDeadlineError' })), 5)),
    });
    setSpentNonceStoreForTests(store);

    const result = await dispatchResult(readyDelete(), { confirmationToken: preview.confirmationToken! });
    expect(result).toMatchObject(STORE_REFUSAL);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('a store failure at the bootstrap check issues no token', () => {
  test('the preview of a ready result posted without its confirmation body: SPENT_NONCE_STORE_UNAVAILABLE and no token', async () => {
    const { store, calls } = stubStore({ check: async () => { throw hostileStoreError(); } });
    setSpentNonceStoreForTests(store);

    const result = await dispatchResult(readyDelete());

    expect(result).toMatchObject(STORE_REFUSAL);
    expect(result.confirmationToken).toBeUndefined();
    expect(result.request).toBeUndefined();
    expect(calls).toEqual({ check: 1, spend: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastAuditRow().error_detail).toEqual({ code: 'SPENT_NONCE_STORE_UNAVAILABLE', message: result.error!.message });
  });

  test('a check the store refused for load (GitHub issue #422) is the same refusal, with reason busy in the log', async () => {
    const { store } = stubStore({ check: async () => { throw new SpentNonceStoreBusyError(); } });
    setSpentNonceStoreForTests(store);

    const result = await dispatchResult(readyDelete());

    expect(result).toMatchObject(STORE_REFUSAL);
    expect(result.confirmationToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Dispatch refused: the spent-nonce store is unavailable',
      expect.objectContaining({ operation: 'check', reason: 'busy' })
    );
  });

  test('an accepted override of a not-ready verdict: SPENT_NONCE_STORE_UNAVAILABLE and no token', async () => {
    const { store } = stubStore({ check: async () => { throw hostileStoreError(); } });
    setSpentNonceStoreForTests(store);

    const notReady = withVerdict(postedResult('createIntent', undefined, { ready: false }, { name: 'override-350' }), { withheld: ['OPERATION_INFERRED'] });
    const result = await dispatchResult(notReady, { override: true });

    expect(result).toMatchObject(STORE_REFUSAL);
    expect(result.confirmationToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('reads, dry runs and a preview that issues no token never touch the store', () => {
  function failingStore() {
    return stubStore({
      check: async () => { throw hostileStoreError(); },
      spend: async () => { throw hostileStoreError(); },
    });
  }

  test('a read is sent and answered as before', async () => {
    const { store, calls } = failingStore();
    setSpentNonceStoreForTests(store);

    const result = await dispatchResult(postedSignedResult('getIntent', TARGET));

    expect(result.status).toBe('dispatched');
    expect(sentRequests()).toHaveLength(1);
    expect(calls).toEqual({ check: 0, spend: 0 });
  });

  test('a dry run of a write reports dry_run and sends nothing', async () => {
    const { store, calls } = failingStore();
    setSpentNonceStoreForTests(store);

    const result = await dispatchResult(readyDelete(), { dryRun: true });

    expect(result.status).toBe('dry_run');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls).toEqual({ check: 0, spend: 0 });
  });

  test('the preview of a result that posts its confirmation body issues no token, and is answered', async () => {
    const { store, calls } = failingStore();
    setSpentNonceStoreForTests(store);

    const base = postedResult('deleteIntent', TARGET);
    const confirmationBody = buildConfirmationBody(base.operation!, base.requestBody);
    const result = await dispatchResult(withVerdict({ ...base, dispatch: { ready: true, confirmationBody } } as unknown as IntentResolutionResult));

    expect(result.status).toBe('needs_confirmation');
    expect(result.confirmationToken).toBeUndefined();
    expect(calls).toEqual({ check: 0, spend: 0 });
  });
});

// Cross-agent review CR-004: a database error's message, detail, hint, where and stack can quote row data, such as an
// offending key, which is a nonce. None of it may reach a log line, the response or the audit row.
describe('a store error that quotes a nonce and a token is logged only as allowlisted fields', () => {
  const NEVER_SHOWN = [NONCE_CANARY, TOKEN_CANARY, DETAIL_CANARY, 'duplicate key value', 'spent_nonces_pkey'];

  test('at the spend', async () => {
    const preview = await dispatchResult(readyDelete());
    setSpentNonceStoreForTests(stubStore({ spend: async () => { throw hostileStoreError(); } }).store);
    vi.clearAllMocks();

    const result = await dispatchResult(readyDelete(), { confirmationToken: preview.confirmationToken! });

    expect(result.error?.code).toBe('SPENT_NONCE_STORE_UNAVAILABLE');
    for (const secret of NEVER_SHOWN) {
      expect(everythingLogged()).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(lastAuditRow())).not.toContain(secret);
    }
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Dispatch refused: the spent-nonce store is unavailable',
      { requestId: expect.any(String), operation: 'spend', reason: 'other', sqlstate: '23505' }
    );
  });

  test('at the bootstrap check', async () => {
    setSpentNonceStoreForTests(stubStore({ check: async () => { throw hostileStoreError(); } }).store);

    const result = await dispatchResult(readyDelete());

    expect(result.error?.code).toBe('SPENT_NONCE_STORE_UNAVAILABLE');
    for (const secret of NEVER_SHOWN) {
      expect(everythingLogged()).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(lastAuditRow())).not.toContain(secret);
    }
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Dispatch refused: the spent-nonce store is unavailable',
      { requestId: expect.any(String), operation: 'check', reason: 'other', sqlstate: '23505' }
    );
  });

  test('a thrown value that is not an Error is refused the same way, with reason other and no sqlstate', async () => {
    const preview = await dispatchResult(readyDelete());
    setSpentNonceStoreForTests(stubStore({ spend: () => Promise.reject(`string rejection ${TOKEN_CANARY}`) }).store);

    const result = await dispatchResult(readyDelete(), { confirmationToken: preview.confirmationToken! });

    expect(result).toMatchObject(STORE_REFUSAL);
    expect(everythingLogged()).not.toContain(TOKEN_CANARY);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Dispatch refused: the spent-nonce store is unavailable',
      { requestId: expect.any(String), operation: 'spend', reason: 'other' }
    );
  });
});

// Design D10: a version with a per-process store issued `v2.` tokens (MAC domain nlp-ms.confirmation-token.v2) and `v1.`
// verdicts (nlp-ms.dispatch-verdict.v1). Their spends were only in that version's memory, so this version refuses them.
describe('tokens and verdicts from a version with a per-process store are refused (design D10)', () => {
  /** The text a token's MAC covers after its domain, issue time and nonce: the canonical confirmation body of `result`. */
  function signedBodyText(result: IntentResolutionResult): string {
    const body = canonicalConfirmationBody(buildConfirmationBody(result.operation!, result.requestBody));
    return String(JSON.stringify(body, (_key, value: unknown) => (value === null ? undefined : value)));
  }

  const mac = (domain: string, issuedAt: string, nonce: string, text: string) =>
    createHmac('sha256', DISPATCH_SECRET).update(`${domain}\n${issuedAt}\n${nonce}\n${text}`).digest('hex');

  test('a previous-format token (v2., valid under the previous MAC domain) gets INVALID_TOKEN, and nothing is sent or spent', async () => {
    const result = readyDelete();
    const preview = await dispatchResult(result);
    const [version, issuedAt, nonce, currentMac] = preview.confirmationToken!.split('.');
    // The test rebuilds the signed text the way the code does: the current token's MAC must come out the same.
    expect(version).toBe('v3');
    expect(currentMac).toBe(mac('nlp-ms.confirmation-token.v3', issuedAt, nonce, signedBodyText(result)));
    const previousToken = `v2.${issuedAt}.${nonce}.${mac('nlp-ms.confirmation-token.v2', issuedAt, nonce, signedBodyText(result))}`;

    const { store, calls } = stubStore({});
    setSpentNonceStoreForTests(store);
    const refused = await dispatchResult(result, { confirmationToken: previousToken });

    expect(refused).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.spend).toBe(0);
  });

  test('a previous-format verdict (v1., valid under the previous MAC domain) posted without a token gets no bootstrap token', async () => {
    const current = readyDelete();
    const payload = current.dispatch!.verdict!.split('.')[1];
    const previousVerdict = `v1.${payload}.${createHmac('sha256', DISPATCH_SECRET).update(`nlp-ms.dispatch-verdict.v1\n${payload}`).digest('hex')}`;
    const posted = { ...current, dispatch: { ...current.dispatch, verdict: previousVerdict } } as IntentResolutionResult;

    const { store, calls } = stubStore({});
    setSpentNonceStoreForTests(store);
    const result = await dispatchResult(posted);

    expect(result).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    expect(result.confirmationToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls).toEqual({ check: 0, spend: 0 });
  });
});

// Cross-agent review CR-003: POSTGRES_HOST points at an unreachable database for this whole file, and the harness installed
// a fresh in-memory store: the honest round trip spends there and never opens a connection.
describe('the harness store is used whatever POSTGRES_HOST says', () => {
  test('preview, dispatch, then the same token refused: no connection is attempted', async () => {
    const connect = vi.spyOn(Pool.prototype, 'connect');
    try {
      const preview = await dispatchResult(readyDelete());
      const confirmationToken = preview.confirmationToken!;

      expect((await dispatchResult(readyDelete(), { confirmationToken })).status).toBe('dispatched');
      expect(await dispatchResult(readyDelete(), { confirmationToken })).toMatchObject({ status: 'rejected', error: { code: 'TOKEN_ALREADY_USED' } });
      expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
  });
});
