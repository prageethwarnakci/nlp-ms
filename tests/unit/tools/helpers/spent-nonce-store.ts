/**
 * Test isolation for the spent-nonce store (OpenSpec change share-dispatch-spent-nonce-store, GitHub issue #350, design D3,
 * cross-agent review CR-003).
 *
 * dispatchIntent spends confirmation tokens and verdicts in a store chosen on first use: Postgres when POSTGRES_HOST is set
 * and not empty. A unit test that reaches the store without installing one would therefore reach a database whenever the
 * developer's shell has POSTGRES_HOST set, and share spends with the other tests of its file. Every unit test file that
 * reaches the store calls `useInMemorySpentNonceStore()` once at its top level (the dispatch harness does it for its users):
 * a fresh in-memory store is installed before each test, through the test seam, and cleared after it, which also drops any
 * cached selection.
 *
 * Not a global setup file on purpose: vitest does not mock a module that a setup file already imported, and several test
 * files mock confirmation-tokens or the modules it imports.
 */
import { afterEach, beforeEach } from 'vitest';
import {
  createInMemorySpentNonceStore,
  setSpentNonceStoreForTests,
  type InMemorySpentNonceStore,
} from '../../../../src/tools/confirmation-tokens';

/** Install a fresh in-memory store before each test of the file, and clear it after. Returns the running test's store. */
export function useInMemorySpentNonceStore(): () => InMemorySpentNonceStore {
  let store: InMemorySpentNonceStore | undefined;

  beforeEach(() => {
    store = createInMemorySpentNonceStore();
    setSpentNonceStoreForTests(store);
  });

  afterEach(() => {
    setSpentNonceStoreForTests(undefined);
    store = undefined;
  });

  return () => {
    if (!store) throw new Error('the in-memory spent-nonce store is only installed while a test runs');
    return store;
  };
}
