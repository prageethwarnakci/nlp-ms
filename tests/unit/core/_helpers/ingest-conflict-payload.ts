/**
 * Shared fixtures of the tests that pin what a knowledge-ingestion conflict result may carry to a caller
 * (GitHub issue #480, OpenSpec change bound-kb-ingest-conflict-409-payload).
 *
 * The credential-shaped value is built at run time, so no key-looking literal is in the source.
 */
import { expect } from 'vitest';
import { dummyValue } from '../../ci/_helpers/ai-key-provider-cases';

export const CONFLICT_CODES = ['INGEST_SUPERSEDED', 'INGEST_VERSION_CONFLICT'] as const;
export type ConflictCode = (typeof CONFLICT_CODES)[number];

/** The keys a conflict payload may have: the whole allow-list. */
export const ALLOWED_KEYS = ['attempts', 'code', 'currentVersion', 'error', 'message', 'operation', 'retired', 'version'];

export const CONFLICT_URI = 'https://example.com/docs/conflict.md';
export const CONFLICT_SECRET = dummyValue('conflict-worker');

/** A worker's conflict error object as a careless or compromised worker could print it. */
export function hostileConflictError(code: ConflictCode): Record<string, unknown> {
  return {
    message: `line one\nsee https://user:${CONFLICT_SECRET}@host/x ${'y'.repeat(800)}`,
    operation: 'ingest',
    code,
    uri: CONFLICT_URI,
    version: 2,
    currentVersion: 3,
    retired: true,
    attempts: 5,
    secretish: `token=${CONFLICT_SECRET}`,
    stack: 'Error: boom\n    at somewhere (file.js:1:1)',
    nested: { deeper: CONFLICT_SECRET },
  };
}

/** What `hostileConflictError` leaves after the narrowing: its listed fields, with the code's fixed message. */
export function narrowedOf(code: ConflictCode, message: string): Record<string, unknown> {
  return { message, operation: 'ingest', code, version: 2, currentVersion: 3, retired: true, attempts: 5 };
}

/** Nothing of `hostileConflictError` that the allow-list does not name is anywhere in `payload`. */
export function expectNoHostileContent(payload: unknown): void {
  const text = JSON.stringify(payload);
  for (const leaked of [CONFLICT_SECRET, 'line one', 'secretish', 'stack', 'nested', CONFLICT_URI, 'yyyy']) {
    expect(text).not.toContain(leaked);
  }
}

/** Every key of `details` is on the allow-list. */
export function expectAllowListedKeys(details: unknown): void {
  expect(Object.keys(details as object).every((key) => ALLOWED_KEYS.includes(key))).toBe(true);
}
