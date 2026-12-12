/**
 * The per-key write guard of `vector_query` / `vector_store` (GitHub issue #263, OpenSpec change
 * make-kb-lifecycle-flips-conditional, design D2).
 *
 * Each key (the server passes a knowledge-base uri) has a token. A guarded read returns the key's
 * current token; a guarded write is stored only while the token it carries is still current, and
 * then the key gets a new one. So a write planned from a read is refused once any other guarded
 * write of the key has happened since that read: optimistic concurrency per key, where reads never
 * invalidate anything.
 *
 * Every guarded call of a key runs inside `run`, one after another (a per-key promise queue, the
 * same shape as `storeIfAbsent`'s), so "the token is current" and "the point is written" are one
 * step against every other guarded call of that key. Calls of different keys never wait for each
 * other, and a call that fails does not stop the one queued behind it.
 *
 * Atomic within THIS process only: the tokens and the queues are in memory. Every writer reaches
 * Qdrant through the one plugin process (the chart runs a single replica), which makes it the
 * arbiter. A token carries the id of the process that issued it, so a token from an earlier process
 * (a restart, the other pod of a rolling update) is never current: such a write is refused, never
 * applied. Two plugin processes serving at once do not order each other's calls (design D6).
 *
 * At most `maxKeys` keys keep a token; when a new key needs room, the least recently used key with
 * no call in progress is dropped. Dropping is safe: the holder of a dropped key's token is refused
 * and reads again.
 */

import { randomUUID } from 'crypto';

/** What a guarded call sees of its key while it holds the key's lock. */
export interface GuardHandle {
  /** The key's current token (a key that has none gets one). */
  current(): string;
  /** Give the key a new token and return it: every token issued before for this key is no longer current. */
  replace(): string;
}

/** The most keys whose tokens are kept; the least recently used idle key is dropped first. */
export const MAX_GUARD_KEYS = 10000;

interface KeyState {
  token?: string;
  /** The tail of the key's queue: settles when the last queued call has finished. Never rejects. */
  tail: Promise<void>;
  /** Calls of this key queued or running: a key with any is never dropped. */
  inProgress: number;
}

export class WriteGuard {
  /** Part of every token, so no token issued by another guard (another plugin process) is ever current. */
  private readonly processId = randomUUID();
  private counter = 0;
  private readonly maxKeys: number;
  /** In order of last use, least recent first (a Map keeps insertion order; a used key is re-inserted). */
  private readonly keys = new Map<string, KeyState>();

  constructor(options: { maxKeys?: number } = {}) {
    this.maxKeys = options.maxKeys ?? MAX_GUARD_KEYS;
  }

  /** Run `fn` holding the lock of `key` within `scope` (the collection); calls of one key run one after another. */
  run<T>(scope: string, key: string, fn: (handle: GuardHandle) => Promise<T>): Promise<T> {
    const id = `${scope}\u0000${key}`;
    const state = this.keys.get(id) ?? { tail: Promise.resolve(), inProgress: 0 };
    this.keys.delete(id);
    this.keys.set(id, state);
    state.inProgress += 1;
    this.dropIdleKeys();

    const handle: GuardHandle = {
      current: () => (state.token ??= this.mint()),
      replace: () => (state.token = this.mint()),
    };
    const run = state.tail.then(async () => {
      try {
        return await fn(handle);
      } finally {
        state.inProgress -= 1;
      }
    });
    // Whatever `run` settles with, the next call of the key goes on.
    state.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** How many keys have a state (a token, or a call in progress). */
  get size(): number {
    return this.keys.size;
  }

  private mint(): string {
    this.counter += 1;
    return `${this.processId}:${this.counter}`;
  }

  /** Drop least recently used keys with no call in progress until at most `maxKeys` remain (or none is idle). */
  private dropIdleKeys(): void {
    if (this.keys.size <= this.maxKeys) return;
    for (const [id, state] of this.keys) {
      if (this.keys.size <= this.maxKeys) return;
      if (state.inProgress === 0) this.keys.delete(id);
    }
  }
}

let defaultGuard = new WriteGuard();

/** The guard of this plugin process. */
export function getWriteGuard(): WriteGuard {
  return defaultGuard;
}

/** Start over as a new plugin process would: every token issued before is no longer current. For tests. */
export function resetWriteGuard(): void {
  defaultGuard = new WriteGuard();
}
