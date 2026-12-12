/**
 * Unit Tests: the two controlled outcomes of a concurrent ingest, and how a failed ingest is classified
 *
 * GitHub issue #246, OpenSpec change guard-concurrent-kb-ingest-versions (design D3, D4; spec
 * knowledge-ingest-concurrency, "Conflict outcomes are reported as HTTP 409 by the REST API").
 * The REST handler has no unit harness in this repo, so its 409 decision lives in a pure helper
 * (`classifyIngestFailure`) that is tested here, in the same way `evaluateExactUriMatch` is.
 */

import { describe, test, expect } from 'vitest';
import {
  INGEST_SUPERSEDED,
  INGEST_VERSION_CONFLICT,
  KnowledgeIngestionConflictError,
  classifyIngestFailure,
  isIngestConflictCode,
  narrowIngestConflict,
  narrowIngestConflictResult,
} from '../../../src/core/knowledge-ingest-conflict.js';
import {
  CONFLICT_CODES,
  expectAllowListedKeys,
  expectNoHostileContent,
  hostileConflictError,
  narrowedOf,
} from './_helpers/ingest-conflict-payload';

// The fixed message of each code, pinned as literals (OpenSpec change bound-kb-ingest-conflict-409-payload, D3).
const FIXED_MESSAGE = {
  INGEST_VERSION_CONFLICT:
    'Could not claim a version for this document: other ingests of the same uri claimed the version it derived on every attempt. Nothing was stored; retry the ingest.',
  INGEST_SUPERSEDED:
    'This document was stored, but a concurrent ingest or a rollback of the same uri made another version current. Submit the document again if it should replace the current version; the details give its version and the current one.',
} as const;

describe('the conflict codes', () => {
  test('are the public contract: these exact strings', () => {
    expect(INGEST_SUPERSEDED).toBe('INGEST_SUPERSEDED');
    expect(INGEST_VERSION_CONFLICT).toBe('INGEST_VERSION_CONFLICT');
  });
});

describe('isIngestConflictCode', () => {
  test.each(['INGEST_SUPERSEDED', 'INGEST_VERSION_CONFLICT'])('accepts %s', (code) => {
    expect(isIngestConflictCode(code)).toBe(true);
  });

  test.each([
    ['another error code', 'INGEST_ERROR'],
    ['a different case', 'ingest_superseded'],
    ['a padded code', ' INGEST_SUPERSEDED'],
    ['an empty string', ''],
    ['undefined', undefined],
    ['null', null],
    ['a number', 409],
    ['an object', { code: 'INGEST_SUPERSEDED' }],
  ])('rejects %s', (_label, value) => {
    expect(isIngestConflictCode(value)).toBe(false);
  });
});

describe('KnowledgeIngestionConflictError', () => {
  test('is an Error that carries the code, the message and the details of the worker result', () => {
    const error = new KnowledgeIngestionConflictError('Superseded.', INGEST_SUPERSEDED, {
      operation: 'ingest',
      uri: 'u',
      version: 2,
      currentVersion: 3,
      retired: true,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(KnowledgeIngestionConflictError);
    expect(error.name).toBe('KnowledgeIngestionConflictError');
    expect(error.message).toBe('Superseded.');
    expect(error.code).toBe('INGEST_SUPERSEDED');
    expect(error.details).toEqual({ operation: 'ingest', uri: 'u', version: 2, currentVersion: 3, retired: true });
  });
});

describe('classifyIngestFailure (what the REST layer answers for a failed ingest)', () => {
  test.each(CONFLICT_CODES)('a %s failure is a conflict, with that code and only the narrowed payload (GitHub issue #480)', (code) => {
    const failure = classifyIngestFailure({ success: false, error: hostileConflictError(code) });

    expect(failure).toEqual({
      conflict: true,
      code,
      message: FIXED_MESSAGE[code],
      details: narrowedOf(code, FIXED_MESSAGE[code]),
    });
    expectNoHostileContent(failure);
  });

  test('an ordinary failure is not a conflict and keeps the code INGEST_ERROR, exactly as before', () => {
    const error = { message: 'Failed to store chunk', operation: 'ingest', chunkId: 'c1' };

    expect(classifyIngestFailure({ success: false, error })).toEqual({
      conflict: false,
      code: 'INGEST_ERROR',
      message: 'Failed to store chunk',
      details: error,
    });
  });

  test('a failure with some other code is not a conflict and the code is not echoed into the response code', () => {
    const error = { message: 'Document ingestion failed', code: 'SOMETHING_ELSE' };

    expect(classifyIngestFailure({ success: false, error })).toMatchObject({ conflict: false, code: 'INGEST_ERROR' });
  });

  test('a failure whose error is a bare string uses it as the message', () => {
    expect(classifyIngestFailure({ success: false, error: 'Failed to parse tool response' })).toEqual({
      conflict: false,
      code: 'INGEST_ERROR',
      message: 'Failed to parse tool response',
      details: 'Failed to parse tool response',
    });
  });

  test('a failure with no error at all falls back to "Ingest failed"', () => {
    expect(classifyIngestFailure({ success: false })).toEqual({
      conflict: false,
      code: 'INGEST_ERROR',
      message: 'Ingest failed',
      details: undefined,
    });
  });
});

describe('narrowIngestConflict (the payload a caller gets for a conflict, GitHub issue #480)', () => {
  test.each(CONFLICT_CODES)('%s: the fixed message and the listed fields, nothing else of the worker error object', (code) => {
    const payload = narrowIngestConflict(code, hostileConflictError(code));

    expect(payload).toEqual({ message: FIXED_MESSAGE[code], details: narrowedOf(code, FIXED_MESSAGE[code]) });
    expectNoHostileContent(payload);
    expectAllowListedKeys(payload.details);
  });

  test.each([
    ['a string version', { version: '2' }, 'version'],
    ['a fractional currentVersion', { currentVersion: 1.5 }, 'currentVersion'],
    ['a negative attempts', { attempts: -1 }, 'attempts'],
    ['an infinite version', { version: Infinity }, 'version'],
    ['a string retired', { retired: 'yes' }, 'retired'],
    ['a null currentVersion', { currentVersion: null }, 'currentVersion'],
  ])('leaves out a listed field of the wrong type: %s', (_label, field, key) => {
    const payload = narrowIngestConflict(INGEST_SUPERSEDED, { message: 'm', ...field });

    expect(payload.details).not.toHaveProperty(key);
    expect(payload.details).toEqual({ message: FIXED_MESSAGE.INGEST_SUPERSEDED, operation: 'ingest', code: INGEST_SUPERSEDED });
  });

  test.each([['null', null], ['a string', 'boom'], ['a number', 5], ['an array', ['a']], ['undefined', undefined]])(
    'a worker error that is %s gives the fixed message, the operation and the code only',
    (_label, error) => {
      expect(narrowIngestConflict(INGEST_VERSION_CONFLICT, error)).toEqual({
        message: FIXED_MESSAGE.INGEST_VERSION_CONFLICT,
        details: { message: FIXED_MESSAGE.INGEST_VERSION_CONFLICT, operation: 'ingest', code: INGEST_VERSION_CONFLICT },
      });
    }
  );

  test('keeps `error` as a copy of the fixed message only when the result had a string one, never its text', () => {
    const withError = narrowIngestConflict(INGEST_SUPERSEDED, { error: 'the worker text', message: 'm' });
    const notAString = narrowIngestConflict(INGEST_SUPERSEDED, { error: { a: 1 } });

    expect(withError.details).toMatchObject({ error: FIXED_MESSAGE.INGEST_SUPERSEDED });
    expect(JSON.stringify(withError)).not.toContain('the worker text');
    expect(notAString.details).not.toHaveProperty('error');
  });

  test('is idempotent: its own output narrowed again is the same', () => {
    const once = narrowIngestConflict(INGEST_SUPERSEDED, { ...hostileConflictError(INGEST_SUPERSEDED), error: 'x' });

    expect(narrowIngestConflict(INGEST_SUPERSEDED, once.details)).toEqual(once);
  });
});

describe('narrowIngestConflictResult (direct mode, before the result leaves manageKnowledge)', () => {
  test.each(CONFLICT_CODES)('a %s result becomes a failure with the narrowed payload as its error', (code) => {
    const result = narrowIngestConflictResult({ success: false, error: hostileConflictError(code) });

    expect(result).toEqual({ success: false, error: narrowedOf(code, FIXED_MESSAGE[code]) });
  });

  test.each([
    ['a success', { success: true, chunksCreated: 2 }],
    ['an ordinary failure', { success: false, error: { message: 'Failed to store chunk', operation: 'ingest', uri: 'u' } }],
    ['a failure with another code', { success: false, error: { message: 'x', code: 'SOMETHING_ELSE' } }],
  ])('%s is returned as it is, the same object', (_label, result) => {
    expect(narrowIngestConflictResult(result)).toBe(result);
  });
});
