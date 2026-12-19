/**
 * Unit Tests: Request-scoped identity context (CR-009 group 5.3)
 *
 * The whole value of this module is that identity survives `await` boundaries
 * and stays isolated between concurrent in-flight requests without any handler
 * signature carrying it — so those are the cases that matter here, not the
 * trivial getter.
 */

import { describe, test, expect } from 'vitest';
import {
  requestContext,
  getCurrentIdentity,
  type UserIdentity,
} from '../../../src/interfaces/request-context';

const IDENTITY: UserIdentity = { userId: 'anonymous', groups: [], source: 'token' };

describe('getCurrentIdentity — outside a request', () => {
  test('returns undefined when there is no active context at all', () => {
    expect(getCurrentIdentity()).toBeUndefined();
  });

  test('returns undefined inside a context that carries no identity', () => {
    requestContext.run({}, () => {
      expect(getCurrentIdentity()).toBeUndefined();
    });
  });

  test('returns undefined again after the context exits', () => {
    requestContext.run({ identity: IDENTITY }, () => {
      expect(getCurrentIdentity()).toEqual(IDENTITY);
    });

    expect(getCurrentIdentity()).toBeUndefined();
  });
});

describe('getCurrentIdentity — inside a request', () => {
  test('returns the exact identity object the context was entered with', () => {
    requestContext.run({ identity: IDENTITY }, () => {
      expect(getCurrentIdentity()).toBe(IDENTITY);
    });
  });

  test('reads through a nested helper call with no identity parameter', () => {
    function deeplyNestedHandler(): UserIdentity | undefined {
      return getCurrentIdentity();
    }
    function middleLayer(): UserIdentity | undefined {
      return deeplyNestedHandler();
    }

    requestContext.run({ identity: IDENTITY }, () => {
      expect(middleLayer()).toEqual(IDENTITY);
    });
  });

  test('an inner run() shadows the outer identity, which is restored on exit', () => {
    const inner: UserIdentity = { userId: 'inner', groups: ['ops'], source: 'token' };

    requestContext.run({ identity: IDENTITY }, () => {
      expect(getCurrentIdentity()?.userId).toBe('anonymous');

      requestContext.run({ identity: inner }, () => {
        expect(getCurrentIdentity()?.userId).toBe('inner');
      });

      expect(getCurrentIdentity()?.userId).toBe('anonymous');
    });
  });

  test('an inner run() with an empty store hides the outer identity', () => {
    requestContext.run({ identity: IDENTITY }, () => {
      requestContext.run({}, () => {
        expect(getCurrentIdentity()).toBeUndefined();
      });
      expect(getCurrentIdentity()).toEqual(IDENTITY);
    });
  });

  test('mutating the store mid-request is visible to later reads (same object)', () => {
    const store: { identity?: UserIdentity } = {};

    requestContext.run(store, () => {
      expect(getCurrentIdentity()).toBeUndefined();
      store.identity = IDENTITY;
      expect(getCurrentIdentity()).toEqual(IDENTITY);
    });
  });
});

describe('getCurrentIdentity — async propagation', () => {
  test('survives an await boundary', async () => {
    await requestContext.run({ identity: IDENTITY }, async () => {
      await Promise.resolve();
      expect(getCurrentIdentity()).toEqual(IDENTITY);
    });
  });

  test('survives a macrotask (setTimeout) boundary', async () => {
    await requestContext.run({ identity: IDENTITY }, async () => {
      const seen = await new Promise<UserIdentity | undefined>((resolve) => {
        setTimeout(() => resolve(getCurrentIdentity()), 0);
      });
      expect(seen).toEqual(IDENTITY);
    });
  });

  test('does not leak into work started outside the context', async () => {
    const started = new Promise<UserIdentity | undefined>((resolve) => {
      setTimeout(() => resolve(getCurrentIdentity()), 0);
    });

    await requestContext.run({ identity: IDENTITY }, async () => {
      await Promise.resolve();
    });

    expect(await started).toBeUndefined();
  });

  test('keeps two concurrent requests isolated from each other', async () => {
    const a: UserIdentity = { userId: 'req-a', groups: ['a'], source: 'token' };
    const b: UserIdentity = { userId: 'req-b', groups: ['b'], source: 'token' };

    async function handler(delayMs: number): Promise<string | undefined> {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return getCurrentIdentity()?.userId;
    }

    // Interleave deliberately: the request entered first finishes last.
    const [first, second] = await Promise.all([
      requestContext.run({ identity: a }, () => handler(20)),
      requestContext.run({ identity: b }, () => handler(0)),
    ]);

    expect(first).toBe('req-a');
    expect(second).toBe('req-b');
  });

  test('propagates through a rejected promise handler', async () => {
    await requestContext.run({ identity: IDENTITY }, async () => {
      try {
        await Promise.reject(new Error('downstream failed'));
      } catch {
        expect(getCurrentIdentity()).toEqual(IDENTITY);
      }
    });
  });

  test('the context is torn down even when the callback throws synchronously', () => {
    expect(() =>
      requestContext.run({ identity: IDENTITY }, () => {
        throw new Error('handler exploded');
      })
    ).toThrow('handler exploded');

    expect(getCurrentIdentity()).toBeUndefined();
  });
});

describe('requestContext store access', () => {
  test('getStore() returns the same object identity that was passed to run()', () => {
    const store = { identity: IDENTITY };

    requestContext.run(store, () => {
      expect(requestContext.getStore()).toBe(store);
    });
  });

  test('getStore() is undefined outside a run, which is what makes the optional chain necessary', () => {
    expect(requestContext.getStore()).toBeUndefined();
    expect(() => getCurrentIdentity()).not.toThrow();
  });
});
