/**
 * dispatchIntent and the spent-nonce store MODE (OpenSpec change make-spent-nonce-store-mode-explicit, GitHub issue #421).
 *
 * A partial Postgres configuration (here: only POSTGRES_PASSWORD and POSTGRES_DB set, POSTGRES_HOST empty) used to select the
 * per-process memory store with one warning, so a real write was sent and its token spent in memory only. Now the store is
 * Postgres whenever any POSTGRES_* variable is set (or SPENT_NONCE_STORE=postgres), the incomplete configuration is a store
 * failure, and dispatchIntent fails closed on it (spec dispatch-confirmation-gate):
 *   - a real write is refused with status "error" and SPENT_NONCE_STORE_UNAVAILABLE, and nothing is sent;
 *   - no token is spent in memory (the memory store that issued the preview stays empty);
 *   - a bootstrap token is not issued either.
 * An explicit SPENT_NONCE_STORE=memory keeps the per-process store, as the operator's choice.
 *
 * The store selection itself is covered in confirmation-tokens.test.ts ("Store selection"). Here the harness's installed
 * in-memory store is used to issue a preview token, then cleared (the test seam) so the next call selects from the environment.
 */
import { describe, test, expect, vi } from 'vitest';

vi.mock('../../../src/db/audit-repository', () => ({
  auditResolution: vi.fn(async () => undefined),
  auditDispatch: vi.fn(async () => undefined),
}));

import { auditDispatch } from '../../../src/db/audit-repository';
import {
  activeSpentNonceStoreForTests,
  createInMemorySpentNonceStore,
  setSpentNonceStoreForTests,
} from '../../../src/tools/confirmation-tokens';
import {
  TWO_SERVICE_ENV,
  dispatchResult,
  postedSignedResult,
  sentRequests,
  useDispatchHarness,
} from './helpers/dispatch-intent-harness';

const NO_POSTGRES = {
  SPENT_NONCE_STORE: undefined,
  POSTGRES_HOST: undefined,
  POSTGRES_PORT: undefined,
  POSTGRES_DB: undefined,
  POSTGRES_USER: undefined,
  POSTGRES_PASSWORD: undefined,
};

// POSTGRES_HOST empty, the others set: an extraEnv or templating error that used to fall back to memory.
useDispatchHarness({ ...TWO_SERVICE_ENV, ...NO_POSTGRES, POSTGRES_HOST: '', POSTGRES_DB: 'audit', POSTGRES_PASSWORD: 'pw-not-logged' });

const readyDelete = () => postedSignedResult('deleteIntent', { intentId: 'int-421' });
const lastAuditRow = () => vi.mocked(auditDispatch).mock.calls.at(-1)![0] as unknown as Record<string, unknown>;

const STORE_REFUSAL = {
  status: 'error',
  error: { code: 'SPENT_NONCE_STORE_UNAVAILABLE', message: expect.stringContaining('Nothing was sent') },
};

/** A preview token issued while a memory store was installed (the harness's own), then the installed store is dropped. */
async function previewTokenThenSelectFromEnv() {
  const memory = createInMemorySpentNonceStore();
  setSpentNonceStoreForTests(memory);
  const preview = await dispatchResult(readyDelete());
  expect(preview.confirmationToken).toEqual(expect.any(String));
  setSpentNonceStoreForTests(undefined);
  return { memory, confirmationToken: preview.confirmationToken! };
}

describe('a partial Postgres configuration fails closed at dispatch (issue #421)', () => {
  test('a confirmed write is refused with SPENT_NONCE_STORE_UNAVAILABLE, nothing is sent and no token is spent in memory', async () => {
    const { memory, confirmationToken } = await previewTokenThenSelectFromEnv();

    const result = await dispatchResult(readyDelete(), { confirmationToken });

    expect(result).toMatchObject(STORE_REFUSAL);
    expect(result.request).toBeUndefined();
    expect(result.response).toBeUndefined();
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(0);
    expect(memory.size()).toBe(0);
    expect(activeSpentNonceStoreForTests().kind).toBe('postgres');
    expect(lastAuditRow()).toMatchObject({ outcome: 'error' });
    expect(lastAuditRow().error_detail).toMatchObject({ code: 'SPENT_NONCE_STORE_UNAVAILABLE' });
  });

  test('the same token is refused again, not spent: a retry cannot be sent either', async () => {
    const { memory, confirmationToken } = await previewTokenThenSelectFromEnv();

    expect(await dispatchResult(readyDelete(), { confirmationToken })).toMatchObject(STORE_REFUSAL);
    expect(await dispatchResult(readyDelete(), { confirmationToken })).toMatchObject(STORE_REFUSAL);
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(0);
    expect(memory.size()).toBe(0);
  });

  test('a ready result posted without its confirmation body gets no bootstrap token', async () => {
    setSpentNonceStoreForTests(undefined);

    const result = await dispatchResult(readyDelete());

    expect(result).toMatchObject(STORE_REFUSAL);
    expect(result.confirmationToken).toBeUndefined();
  });

  test('a read is unaffected: it spends nothing, so it is sent and answered', async () => {
    setSpentNonceStoreForTests(undefined);

    const result = await dispatchResult(postedSignedResult('getIntent', { intentId: 'int-421' }));

    expect(result.status).toBe('dispatched');
    expect(sentRequests().filter((r) => r.method === 'GET')).toHaveLength(1);
  });
});

describe('SPENT_NONCE_STORE=memory keeps the per-process store beside the same partial configuration', () => {
  test('the token is spent once in memory, and a replay is refused with TOKEN_ALREADY_USED', async () => {
    process.env.SPENT_NONCE_STORE = 'memory';
    setSpentNonceStoreForTests(undefined);

    const preview = await dispatchResult(readyDelete());
    const confirmationToken = preview.confirmationToken!;
    expect((await dispatchResult(readyDelete(), { confirmationToken })).status).toBe('dispatched');
    expect(await dispatchResult(readyDelete(), { confirmationToken })).toMatchObject({
      status: 'rejected',
      error: { code: 'TOKEN_ALREADY_USED' },
    });
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
    expect(activeSpentNonceStoreForTests().kind).toBe('memory');
  });
});
