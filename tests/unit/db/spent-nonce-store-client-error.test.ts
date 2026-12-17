/**
 * GitHub issue #429: a connection lost while a spent-nonce store operation runs fails that one operation closed, and never
 * ends the process.
 *
 * pg-pool removes its own idle `error` listener from a client it hands out, so while the store holds a checked-out client an
 * `error` event on it has no listener. When a connection drops mid-statement pg rejects the statement and then emits `error`
 * on the client; an `error` event with no listener is thrown, and the server's `uncaughtException` handler exits the process.
 * The store now keeps a no-op `error` listener on the client from checkout to release (the audit write got the same fix in
 * issue #414, cross-agent review CR-002): the statement's rejection is what fails the operation, and the listener only keeps
 * the event from being thrown. It is removed before the client goes back, so listeners do not pile up on a reused client.
 *
 * With a fake pool and client (no database). The client is an EventEmitter, as pg's Client is, so an `error` event with no
 * listener throws here as it does in production. A real dropped connection is in
 * spent-nonce-store-connection-lost-postgres.test.ts.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  createPostgresSpentNonceStore,
  SpentNonceStoreDeadlineError,
  type StoreClient,
  type StorePool,
  type StoreQueryResult,
} from '../../../src/db/spent-nonce-store';
import { SPENT_NONCE_RETENTION_MS } from '../../../src/tools/confirmation-tokens';

const DEADLINE_MS = 80;

const inserted: StoreQueryResult = { rows: [{ nonce_key: 'x' }], rowCount: 1 };
const conflict: StoreQueryResult = { rows: [], rowCount: 0 };
const empty: StoreQueryResult = { rows: [], rowCount: null };
const never = <T>() => new Promise<T>(() => undefined);
const spendable = (nonce: string) => ({ nonce, expiresAt: Date.now() + 900_000 });

function silentLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
}

/** One release of a fake client: what it was released with, and how many `error` listeners it still had at that moment. */
interface Release {
  with: unknown;
  errorListeners: number;
}

/**
 * A client that is an EventEmitter and answers each statement through `answer`. It records the statements it ran and each
 * release, counting its `error` listeners at the moment of release, which is what the pool would put its own listener beside.
 */
function fakeClient(answer: (text: string) => Promise<StoreQueryResult>) {
  const emitter = new EventEmitter();
  const statements: string[] = [];
  const releases: Release[] = [];
  const client: StoreClient = {
    query: async (text: string) => {
      statements.push(text.trim().split(/\s+/)[0]);
      return answer(text);
    },
    release: (err?: Error | boolean) => {
      releases.push({ with: err, errorListeners: emitter.listenerCount('error') });
    },
    on: (event, listener) => emitter.on(event, listener),
    removeListener: (event, listener) => emitter.removeListener(event, listener),
  };
  return { client, emitter, statements, releases };
}

function storeOver(pool: StorePool, logger = silentLogger()) {
  return createPostgresSpentNonceStore({ pool, retentionMs: SPENT_NONCE_RETENTION_MS, logger, deadlineMs: DEADLINE_MS });
}

/** What pg does when the connection drops mid-statement: reject the pending statement, then emit `error` on the client. */
function loseConnectionMidStatement(stuckOn: (text: string) => boolean) {
  const lost = new Error('Connection terminated unexpectedly');
  let rejectStatement: (error: Error) => void = () => undefined;
  const fake = fakeClient((text) => {
    if (stuckOn(text)) return new Promise<StoreQueryResult>((_resolve, reject) => (rejectStatement = reject));
    return Promise.resolve(text.startsWith('INSERT') ? inserted : empty);
  });
  return {
    ...fake,
    lost,
    pool: { connect: async () => fake.client } satisfies StorePool,
    drop: () => {
      rejectStatement(lost);
      fake.emitter.emit('error', lost);
    },
  };
}

describe('a connection lost while a statement runs fails the operation closed and never throws the client error (issue #429)', () => {
  it('spend: the client has an error listener while the INSERT runs; the loss after the rejection is not thrown; the spend rejects and the client is destroyed', async () => {
    const lossy = loseConnectionMidStatement((text) => text.startsWith('INSERT'));
    const store = storeOver(lossy.pool);

    const call = store.spend(spendable('lost-mid-spend')).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(lossy.statements).toContain('INSERT'));
    expect(lossy.emitter.listenerCount('error')).toBeGreaterThan(0);

    expect(lossy.drop).not.toThrow();

    const error = await call;
    expect(error).toBe(lossy.lost);
    expect(error).not.toBeInstanceOf(SpentNonceStoreDeadlineError);
    expect(lossy.releases).toEqual([{ with: lossy.lost, errorListeners: 0 }]);
  });

  it('spend with a verdict: a loss while the second INSERT runs is the same', async () => {
    let inserts = 0;
    const lost = new Error('Connection terminated unexpectedly');
    let rejectSecond: (error: Error) => void = () => undefined;
    const fake = fakeClient((text) => {
      if (!text.startsWith('INSERT')) return Promise.resolve(empty);
      inserts += 1;
      if (inserts === 1) return Promise.resolve(inserted);
      return new Promise<StoreQueryResult>((_resolve, reject) => (rejectSecond = reject));
    });
    const store = storeOver({ connect: async () => fake.client });

    const call = store.spend(spendable('lost-token'), spendable('lost-verdict')).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(inserts).toBe(2));

    expect(() => {
      rejectSecond(lost);
      fake.emitter.emit('error', lost);
    }).not.toThrow();

    expect(await call).toBe(lost);
    expect(fake.releases).toEqual([{ with: lost, errorListeners: 0 }]);
  });

  it('check: a loss while the SELECT runs rejects the check, which the caller treats as unavailable', async () => {
    const lossy = loseConnectionMidStatement((text) => text.startsWith('SELECT'));
    const store = storeOver(lossy.pool);

    const call = store.isVerdictSpent({ nonce: 'lost-mid-check' }).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(lossy.statements).toContain('SELECT'));
    expect(lossy.emitter.listenerCount('error')).toBeGreaterThan(0);

    expect(lossy.drop).not.toThrow();

    expect(await call).toBe(lossy.lost);
    expect(lossy.releases).toEqual([{ with: lossy.lost, errorListeners: 0 }]);
  });

  it('prune: a loss while a DELETE batch runs ends the run with stoppedBy error, and the run flag is cleared', async () => {
    const lossy = loseConnectionMidStatement((text) => text.startsWith('DELETE'));
    const store = storeOver(lossy.pool);

    const run = store.pruneNow();
    await vi.waitFor(() => expect(lossy.statements).toContain('DELETE'));
    expect(lossy.emitter.listenerCount('error')).toBeGreaterThan(0);

    expect(lossy.drop).not.toThrow();

    await expect(run).resolves.toMatchObject({ started: true, stoppedBy: 'error' });
    expect(store.isPruning()).toBe(false);
    expect(lossy.releases).toEqual([{ with: lossy.lost, errorListeners: 0 }]);
  });

  it('an error event that arrives before the statement rejects is not thrown either', async () => {
    // pg emits first in some paths (a connection error event while the query is queued): the listener is there from checkout.
    const lost = new Error('Connection terminated unexpectedly');
    let rejectStatement: (error: Error) => void = () => undefined;
    const fake = fakeClient(() => new Promise<StoreQueryResult>((_resolve, reject) => (rejectStatement = reject)));
    const store = storeOver({ connect: async () => fake.client });

    const call = store.isVerdictSpent({ nonce: 'event-first' }).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(fake.statements).toContain('SELECT'));

    expect(() => fake.emitter.emit('error', lost)).not.toThrow();
    rejectStatement(lost);

    expect(await call).toBe(lost);
  });
});

describe('no error listener is left on the client the store returns (issue #429)', () => {
  const scripted = (answer: (text: string) => Promise<StoreQueryResult>) => {
    const fake = fakeClient(answer);
    return { fake, store: storeOver({ connect: async () => fake.client }) };
  };

  it('after a spend that committed', async () => {
    const { fake, store } = scripted(async (text) => (text.startsWith('INSERT') ? inserted : empty));

    expect(await store.spend(spendable('hygiene-spent'), spendable('hygiene-spent-verdict'))).toBe('spent');
    // A successful spend starts a prune run, which takes the client in its turn: the spend's release is the first.
    expect(fake.releases[0]).toEqual({ with: undefined, errorListeners: 0 });
    await store.currentPrune();

    expect(fake.releases.every((release) => release.errorListeners === 0)).toBe(true);
    expect(fake.emitter.listenerCount('error')).toBe(0);
  });

  it('after a refused spend (the token was already spent)', async () => {
    const { fake, store } = scripted(async (text) => (text.startsWith('INSERT') ? conflict : empty));

    expect(await store.spend(spendable('hygiene-token-used'))).toBe('token-used');

    expect(fake.releases).toEqual([{ with: undefined, errorListeners: 0 }]);
  });

  it('after a refused spend (the verdict was already spent)', async () => {
    let inserts = 0;
    const { fake, store } = scripted(async (text) => {
      if (!text.startsWith('INSERT')) return empty;
      inserts += 1;
      return inserts === 1 ? inserted : conflict;
    });

    expect(await store.spend(spendable('hygiene-token'), spendable('hygiene-verdict-used'))).toBe('verdict-used');

    expect(fake.releases).toEqual([{ with: undefined, errorListeners: 0 }]);
  });

  it('after a statement that failed (the client is released with that error)', async () => {
    const failure = new Error('syntax error');
    const { fake, store } = scripted(async () => {
      throw failure;
    });

    await expect(store.spend(spendable('hygiene-failed'))).rejects.toBe(failure);

    expect(fake.releases).toEqual([{ with: failure, errorListeners: 0 }]);
  });

  it('after a check', async () => {
    const { fake, store } = scripted(async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 }));

    expect(await store.isVerdictSpent({ nonce: 'hygiene-check' })).toBe(true);

    expect(fake.releases).toEqual([{ with: undefined, errorListeners: 0 }]);
  });

  it('after a prune run, each batch included', async () => {
    const { fake, store } = scripted(async () => ({ rows: [], rowCount: 0 }));

    expect(await store.pruneNow()).toMatchObject({ stoppedBy: 'done' });

    expect(fake.releases).toEqual([{ with: undefined, errorListeners: 0 }]);
  });

  it('after the deadline passed while a statement was still running (the client is destroyed at the deadline)', async () => {
    const { fake, store } = scripted(() => never());

    const error = await store.spend(spendable('hygiene-deadline')).then(() => undefined, (e: unknown) => e);

    expect(error).toBeInstanceOf(SpentNonceStoreDeadlineError);
    expect(fake.releases).toHaveLength(1);
    expect(fake.releases[0].with).toBeInstanceOf(SpentNonceStoreDeadlineError);
    expect(fake.releases[0].errorListeners).toBe(0);
  });

  it('a client served after the deadline is released unused, with no listener', async () => {
    const fake = fakeClient(async () => inserted);
    const store = storeOver({ connect: () => new Promise<StoreClient>((resolve) => setTimeout(() => resolve(fake.client), DEADLINE_MS + 60)) });

    const error = await store.spend(spendable('hygiene-late-checkout')).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(SpentNonceStoreDeadlineError);

    await vi.waitFor(() => expect(fake.releases).toHaveLength(1));
    expect(fake.releases[0].with).toBeInstanceOf(SpentNonceStoreDeadlineError);
    expect(fake.releases[0].errorListeners).toBe(0);
    expect(fake.statements).toEqual([]);
  });

  it('a client reused by many operations never accumulates listeners', async () => {
    const { fake, store } = scripted(async (text) => (text.startsWith('INSERT') ? inserted : empty));

    for (let i = 0; i < 5; i++) {
      await store.spend(spendable(`reused-${i}`));
      // The first successful spend starts a prune run. A real pool never hands one client to two operations at once, so let
      // the run finish before the next operation takes the client.
      await store.currentPrune();
    }
    await store.isVerdictSpent({ nonce: 'reused-check' });

    // 5 spends and a check, and the prune batch: every one of them took and returned the client.
    expect(fake.releases.length).toBeGreaterThanOrEqual(6);
    expect(fake.releases.every((release) => release.errorListeners === 0)).toBe(true);
    expect(fake.emitter.listenerCount('error')).toBe(0);
  });
});
