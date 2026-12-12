/**
 * Unit tests for the per-key write guard (GitHub issue #263, OpenSpec change
 * make-kb-lifecycle-flips-conditional, design D2): tokens, the per-key lock and the key bound.
 * `qdrant-operations.test.ts` covers the guarded read and write built on it.
 */

import { describe, it, expect } from 'vitest';
import { WriteGuard, MAX_GUARD_KEYS, getWriteGuard, resetWriteGuard } from '../../src/qdrant/write-guard';

const tokenOf = (guard: WriteGuard, key: string, scope = 'kb') => guard.run(scope, key, async (handle) => handle.current());
const replace = (guard: WriteGuard, key: string, scope = 'kb') => guard.run(scope, key, async (handle) => handle.replace());

describe('WriteGuard', () => {
  it('gives a key one token until it is replaced, and a different one after', async () => {
    const guard = new WriteGuard();

    const first = await tokenOf(guard, 'a');
    expect(first.length).toBeGreaterThan(0);
    expect(await tokenOf(guard, 'a')).toBe(first);

    const next = await replace(guard, 'a');
    expect(next).not.toBe(first);
    expect(await tokenOf(guard, 'a')).toBe(next);
  });

  it('gives different keys, and the same key in different scopes, different tokens', async () => {
    const guard = new WriteGuard();

    const a = await tokenOf(guard, 'a');
    expect(await tokenOf(guard, 'b')).not.toBe(a);
    expect(await tokenOf(guard, 'a', 'other-collection')).not.toBe(a);
  });

  it('never issues a token another guard (another plugin process) issued', async () => {
    const before = await tokenOf(new WriteGuard(), 'a');

    expect(await tokenOf(new WriteGuard(), 'a')).not.toBe(before);
  });

  it('runs the calls of one key one after another, in order', async () => {
    const guard = new WriteGuard();
    const events: string[] = [];
    let open!: () => void;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });

    const first = guard.run('kb', 'a', async () => {
      events.push('first:start');
      await held;
      events.push('first:end');
    });
    const second = guard.run('kb', 'a', async () => {
      events.push('second');
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(['first:start']);

    open();
    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'first:end', 'second']);
  });

  it('does not make another key wait', async () => {
    const guard = new WriteGuard();
    let open!: () => void;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });

    const slow = guard.run('kb', 'a', async () => held);
    await expect(guard.run('kb', 'b', async () => 'done')).resolves.toBe('done');

    open();
    await slow;
  });

  it('runs the next call of a key after a call that failed', async () => {
    const guard = new WriteGuard();

    const results = await Promise.allSettled([
      guard.run('kb', 'a', async () => {
        throw new Error('boom');
      }),
      guard.run('kb', 'a', async () => 'after'),
    ]);

    expect(results[0].status).toBe('rejected');
    expect(results[1]).toEqual({ status: 'fulfilled', value: 'after' });
  });

  it('keeps at most maxKeys keys, dropping the least recently used one; a dropped key gets a new token', async () => {
    const guard = new WriteGuard({ maxKeys: 2 });
    const a = await tokenOf(guard, 'a');
    const b = await tokenOf(guard, 'b');
    await tokenOf(guard, 'a'); // 'a' is now used more recently than 'b'

    await tokenOf(guard, 'c');

    expect(guard.size).toBe(2);
    expect(await tokenOf(guard, 'a')).toBe(a);
    expect(await tokenOf(guard, 'b')).not.toBe(b);
  });

  it('does not drop a key that has a call in progress', async () => {
    const guard = new WriteGuard({ maxKeys: 2 });
    let open!: () => void;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    let aToken = '';
    const inProgress = guard.run('kb', 'a', async (handle) => {
      aToken = handle.current();
      await held;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    await tokenOf(guard, 'b');
    await tokenOf(guard, 'c');

    open();
    await inProgress;
    expect(await tokenOf(guard, 'a')).toBe(aToken);
  });

  it('bounds the default guard at 10000 keys', () => {
    expect(MAX_GUARD_KEYS).toBe(10000);
  });

  it('resetWriteGuard starts a guard whose tokens differ from the previous one', async () => {
    const before = await tokenOf(getWriteGuard(), 'a');

    resetWriteGuard();

    expect(await tokenOf(getWriteGuard(), 'a')).not.toBe(before);
  });
});
