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
  INVALID_CONTENT_DETAIL_KEYS,
  KnowledgeIngestionConflictError,
  classifyIngestFailure,
  isIngestConflictCode,
  narrowIngestConflict,
  narrowIngestConflictResult,
} from '../../../src/core/knowledge-ingest-conflict.js';
import {
  annotationTooLargeMessage,
  contentTooLargeMessage,
  metadataTooLargeMessage,
  uriTooLargeMessage,
} from '../../../src/core/knowledge-ingestion-limits.js';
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
      status: 409,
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
      status: 500,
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
      status: 500,
      code: 'INGEST_ERROR',
      message: 'Failed to parse tool response',
      details: 'Failed to parse tool response',
    });
  });

  test('a failure with no error at all falls back to "Ingest failed"', () => {
    expect(classifyIngestFailure({ success: false })).toEqual({
      conflict: false,
      status: 500,
      code: 'INGEST_ERROR',
      message: 'Ingest failed',
      details: undefined,
    });
  });
});

/**
 * GitHub issue #617 (OpenSpec change ingest-job-content-byte-limit, design D3): a refusal of the request's size that the Job
 * runner makes reaches REST as a failed ingest result whose error code is INVALID_CONTENT. It keeps its code and answers
 * 400, not 500 INGEST_ERROR, and passes on its message and the allow-listed numbers only (the rule of #480 stands: nothing
 * else of the result is echoed).
 */
describe('classifyIngestFailure: INVALID_CONTENT (GitHub issue #617)', () => {
  const NUMBERS = { contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 };
  const invalidContent = (extra: Record<string, unknown> = {}) => ({
    success: false,
    error: { message: 'Content must not exceed 131,043 bytes when knowledge ingestion runs as a Job.', code: 'INVALID_CONTENT', operation: 'ingest', ...NUMBERS, ...extra },
  });

  test('keeps the code, answers 400, and passes on a message built from the numbers, and the numbers', () => {
    expect(classifyIngestFailure(invalidContent())).toEqual({
      conflict: false,
      status: 400,
      code: 'INVALID_CONTENT',
      message: 'Content must not exceed 131,043 bytes (UTF-8, counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job',
      details: NUMBERS,
    });
  });

  test('passes on each allow-listed number: contentLength, contentBytes, metadataBytes, uriBytes, maxBytes, annotationBytes, maxAnnotationBytes', () => {
    const numbers = { contentLength: 1, contentBytes: 2, metadataBytes: 3, uriBytes: 4, maxBytes: 5, annotationBytes: 6, maxAnnotationBytes: 7 };

    expect(classifyIngestFailure(invalidContent(numbers)).details).toEqual(numbers);
  });

  test('the allow-list is exactly those nine names', () => {
    expect([...INVALID_CONTENT_DETAIL_KEYS].sort()).toEqual(
      [
        'annotationBytes',
        'contentBytes',
        'contentLength',
        'contentNulIndex',
        'maxAnnotationBytes',
        'maxBytes',
        'metadataBytes',
        'uriBytes',
        'uriNulIndex',
      ]
    );
  });

  test.each([
    ['contentNulIndex', /^Content must not contain the character U\+0000 \(NUL\)/],
    ['uriNulIndex', /^The uri must not contain the character U\+0000 \(NUL\)/],
  ])('a U+0000 refusal (%s) keeps its cause through the rebuild, at position 0 too (#629)', (key, message) => {
    const error = { message: 'HOSTILEMESSAGE', code: 'INVALID_CONTENT', operation: 'ingest', contentLength: 100, [key]: 0 };

    expect(classifyIngestFailure({ success: false, error })).toEqual({
      conflict: false,
      status: 400,
      code: 'INVALID_CONTENT',
      message: expect.stringMatching(message),
      details: { contentLength: 100, [key]: 0 },
    });
  });

  test('a metadata refusal passes on its own size and limit, and a uri refusal on its own, as they come', () => {
    const metadata = { message: 'The metadata is too large.', code: 'INVALID_CONTENT', operation: 'ingest', contentLength: 100, metadataBytes: 131_043, maxBytes: 131_042 };
    const uri = { message: 'The uri is too large.', code: 'INVALID_CONTENT', operation: 'ingest', contentLength: 100, uriBytes: 131_048, maxBytes: 131_047 };

    expect(classifyIngestFailure({ success: false, error: metadata })).toEqual({
      conflict: false,
      status: 400,
      code: 'INVALID_CONTENT',
      message: 'The metadata must not exceed 131,042 bytes of JSON text (counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job',
      details: { contentLength: 100, metadataBytes: 131_043, maxBytes: 131_042 },
    });
    expect(classifyIngestFailure({ success: false, error: uri })).toEqual({
      conflict: false,
      status: 400,
      code: 'INVALID_CONTENT',
      message: 'The uri must not exceed 131,047 bytes (UTF-8, counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job',
      details: { contentLength: 100, uriBytes: 131_048, maxBytes: 131_047 },
    });
  });

  test('nothing else of the result is echoed: not the operation, the uri, a hint, an error text or any field a worker adds', () => {
    const failure = classifyIngestFailure(
      invalidContent({ uri: 'https://example.test/x', hint: 'HOSTILEHINT', error: 'HOSTILEERROR', stack: 'HOSTILESTACK', operation: 'ingest', nested: { a: 1 } })
    );

    expect(failure.details).toEqual(NUMBERS);
    expect(JSON.stringify(failure)).not.toMatch(/HOSTILE|example\.test/);
  });

  test.each([
    ['a string', '131043'],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['Infinity', Infinity],
    ['NaN', NaN],
    ['null', null],
    ['an object', { a: 1 }],
  ])('a listed field that is %s is left out', (_label, value) => {
    const failure = classifyIngestFailure(invalidContent({ maxBytes: value }));

    expect(failure.details).toEqual({ contentLength: 131_044, contentBytes: 131_044 });
  });

  test.each([
    ['a string', '131048'],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['NaN', NaN],
    ['null', null],
    ['an object', { a: 1 }],
  ])('metadataBytes and uriBytes that are %s are left out', (_label, value) => {
    const failure = classifyIngestFailure(invalidContent({ metadataBytes: value, uriBytes: value }));

    expect(failure.details).toEqual(NUMBERS);
  });

  test('a name that is not in the allow-list is dropped, even as a number', () => {
    const failure = classifyIngestFailure(invalidContent({ metadataByte: 1, uriBytesTotal: 2, bytes: 3, minLength: 4, maxLength: 5 }));

    expect(failure.details).toEqual(NUMBERS);
  });

  test('a result with no number at all has no details, and the fixed text "Ingest failed", whatever its message is', () => {
    for (const message of [42, undefined, 'a message', '']) {
      const failure = classifyIngestFailure({ success: false, error: { code: 'INVALID_CONTENT', message } });

      expect(failure).toEqual({ conflict: false, status: 400, code: 'INVALID_CONTENT', message: 'Ingest failed', details: undefined });
    }
  });

  test('the code must be exactly INVALID_CONTENT: another case, a padded code and a non-string answer 500 INGEST_ERROR', () => {
    for (const code of ['invalid_content', ' INVALID_CONTENT', 'INVALID_CONTENT ', 'INVALID_URI_FORMAT', 400, null, undefined, ['INVALID_CONTENT']]) {
      expect(classifyIngestFailure({ success: false, error: { message: 'm', code, ...NUMBERS } })).toMatchObject({
        conflict: false,
        status: 500,
        code: 'INGEST_ERROR',
      });
    }
  });

  test('a conflict is still 409 and every other failure is still 500 INGEST_ERROR', () => {
    expect(classifyIngestFailure({ success: false, error: { message: 'm', code: INGEST_SUPERSEDED } })).toMatchObject({ conflict: true, status: 409, code: INGEST_SUPERSEDED });
    expect(classifyIngestFailure({ success: false, error: { message: 'm', code: INGEST_VERSION_CONFLICT } })).toMatchObject({ conflict: true, status: 409 });
    expect(classifyIngestFailure({ success: false, error: { message: 'm', code: 'SOMETHING_ELSE' } })).toMatchObject({ conflict: false, status: 500, code: 'INGEST_ERROR' });
  });

  test('narrowIngestConflictResult leaves an INVALID_CONTENT result as it is, the same object', () => {
    const result = invalidContent();

    expect(narrowIngestConflictResult(result)).toBe(result);
  });
});

describe('classifyIngestFailure: the message of an INVALID_CONTENT answer is built from the numbers, never taken from the result (GitHub issue #617, audit AU-002)', () => {
  // Text a dependency's error object could carry if a future producer forwarded it under this code: a stack trace, a URL with
  // a token-looking value, and a very long string. None of it may reach a 400.
  const HOSTILE = {
    stack: 'Error: connect ECONNREFUSED 10.0.0.7:6333\n    at TCPConnectWrap.afterConnect (node:net:1555:16)\n    at /app/node_modules/@qdrant/js-client-rest/dist/index.js:88:13',
    url: 'https://user:hunter2@vector-db.internal:6333/collections/knowledge?api-key=sk-live-AbCdEf0123456789&token=ghp_TOKENLOOKINGVALUE',
    long: `HOSTILELONG${'x'.repeat(200_000)}`,
  };
  const HOSTILE_TEXTS = Object.entries(HOSTILE);

  const withDetails = (message: unknown, details: Record<string, unknown>) => ({
    success: false,
    error: { message, code: 'INVALID_CONTENT', operation: 'ingest', ...details },
  });

  // The four size details a refusal carries, each with the message the refusal's own function builds for it.
  const CASES: Array<[string, Record<string, number>, string]> = [
    ['the metadata', { contentLength: 4_000, metadataBytes: 131_043, maxBytes: 131_042 }, metadataTooLargeMessage(131_042)],
    ['the uri', { contentLength: 4_000, uriBytes: 131_048, maxBytes: 131_047 }, uriTooLargeMessage(131_047)],
    [
      'the annotation',
      { contentLength: 131_000, contentBytes: 131_000, annotationBytes: 786_000, maxAnnotationBytes: 262_144 },
      annotationTooLargeMessage(262_144),
    ],
    ['the content', { contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 }, contentTooLargeMessage(131_043)],
  ];

  describe.each(CASES)('a result about %s', (_label, details, built) => {
    test.each(HOSTILE_TEXTS)('with a hostile message (%s) answers the built message, and the numbers', (_name, hostile) => {
      const failure = classifyIngestFailure(withDetails(hostile, details));

      expect(failure).toEqual({ conflict: false, status: 400, code: 'INVALID_CONTENT', message: built, details });
      expect(failure.message).not.toContain(hostile.slice(0, 20));
      expect(JSON.stringify(failure)).not.toMatch(/ECONNREFUSED|hunter2|api-key|ghp_|HOSTILELONG/);
    });

    test('with no message at all, and with one that is not a string, answers the same built message', () => {
      for (const message of [undefined, null, 42, { text: 'HOSTILEOBJECT' }, '']) {
        expect(classifyIngestFailure(withDetails(message, details)).message).toBe(built);
      }
    });

    test('the same words whatever the result says: the answer depends on the numbers only', () => {
      expect(classifyIngestFailure(withDetails('first text', details)).message).toBe(classifyIngestFailure(withDetails('another text', details)).message);
    });
  });

  test('the four messages name the limit in bytes and the input, and hold no text of the result', () => {
    expect(CASES.map(([, , built]) => built)).toEqual([
      'The metadata must not exceed 131,042 bytes of JSON text (counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job',
      'The uri must not exceed 131,047 bytes (UTF-8, counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job',
      expect.stringContaining('262,144 bytes'),
      'Content must not exceed 131,043 bytes (UTF-8, counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job',
    ]);
  });

  test.each(HOSTILE_TEXTS)('with no size detail at all (%s) answers the fixed text "Ingest failed" and no details', (_name, hostile) => {
    for (const details of [{}, { contentLength: 5 }, { maxBytes: 131_043 }, { maxAnnotationBytes: 262_144 }, { minLength: 50, maxLength: 100 }]) {
      const failure = classifyIngestFailure(withDetails(hostile, details));

      expect(failure).toMatchObject({ conflict: false, status: 400, code: 'INVALID_CONTENT', message: 'Ingest failed' });
      expect(JSON.stringify(failure)).not.toMatch(/ECONNREFUSED|hunter2|api-key|ghp_|HOSTILELONG/);
    }
  });

  test('a size without the limit it was measured against is not enough to build a message: the fixed text', () => {
    expect(classifyIngestFailure(withDetails('HOSTILE', { contentLength: 1, metadataBytes: 5 })).message).toBe('Ingest failed');
    expect(classifyIngestFailure(withDetails('HOSTILE', { contentLength: 1, uriBytes: 5 })).message).toBe('Ingest failed');
    expect(classifyIngestFailure(withDetails('HOSTILE', { contentLength: 1, contentBytes: 5 })).message).toBe('Ingest failed');
    expect(classifyIngestFailure(withDetails('HOSTILE', { contentLength: 1, annotationBytes: 5 })).message).toBe('Ingest failed');
  });

  test('a size detail that is not a whole number is not used to build a message', () => {
    const failure = classifyIngestFailure(withDetails('HOSTILE', { contentLength: 1, metadataBytes: '131043', maxBytes: 131_042 }));

    expect(failure.message).toBe('Ingest failed');
    expect(failure.details).toEqual({ contentLength: 1, maxBytes: 131_042 });
  });

  test('the size detail picks the message: the metadata, the uri, the annotation, then the content', () => {
    const all = { contentLength: 1, contentBytes: 2, metadataBytes: 3, uriBytes: 4, maxBytes: 5, annotationBytes: 6, maxAnnotationBytes: 7 };

    expect(classifyIngestFailure(withDetails('m', all)).message).toBe(metadataTooLargeMessage(5));
    expect(classifyIngestFailure(withDetails('m', { ...all, metadataBytes: undefined })).message).toBe(uriTooLargeMessage(5));
    expect(classifyIngestFailure(withDetails('m', { ...all, metadataBytes: undefined, uriBytes: undefined })).message).toBe(annotationTooLargeMessage(7));
    expect(classifyIngestFailure(withDetails('m', { ...all, metadataBytes: undefined, uriBytes: undefined, annotationBytes: undefined })).message).toBe(
      contentTooLargeMessage(5)
    );
  });

  test('the message is built from the numbers of the result, not from this server\'s own limits', () => {
    expect(classifyIngestFailure(withDetails('m', { contentLength: 1, contentBytes: 2_000_000, maxBytes: 1_000_000 })).message).toContain('1,000,000 bytes');
  });

  describe('the integration tests of the Job-mode byte limit still describe it (tests/integration/tools/manage-knowledge.test.ts, "Job Mode Content Byte Limit (#617)")', () => {
    // The helper of that file, written out: every pattern must occur in the string, in any order, ignoring case.
    const mentioning = (...patterns: string[]) => new RegExp(`^${patterns.map((pattern) => `(?=[\\s\\S]*(?:${pattern}))`).join('')}`, 'i');

    test('the content: 131,043 and bytes', () => {
      const failure = classifyIngestFailure(withDetails('HOSTILE', { contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 }));

      expect(failure.message).toMatch(mentioning('131,?043', 'bytes'));
    });

    test('the annotation: 262,144 and bytes', () => {
      const failure = classifyIngestFailure(
        withDetails('HOSTILE', { contentLength: 131_000, contentBytes: 131_000, annotationBytes: 786_000, maxAnnotationBytes: 262_144 })
      );

      expect(failure.message).toMatch(mentioning('262,?144', 'bytes'));
    });

    test('the metadata: metadata, 131,042 and bytes', () => {
      const failure = classifyIngestFailure(withDetails('HOSTILE', { contentLength: 4_000, metadataBytes: 131_043, maxBytes: 131_042 }));

      expect(failure.message).toMatch(mentioning('metadata', '131,?042', 'bytes'));
    });

    test('the uri: uri, 131,047 and bytes', () => {
      const failure = classifyIngestFailure(withDetails('HOSTILE', { contentLength: 4_000, uriBytes: 131_048, maxBytes: 131_047 }));

      expect(failure.message).toMatch(mentioning('uri', '131,?047', 'bytes'));
    });
  });

  test('a conflict and every other failure are unchanged: a conflict still answers its fixed message, any other code its own text', () => {
    expect(classifyIngestFailure({ success: false, error: { message: 'HOSTILE', code: INGEST_SUPERSEDED, version: 2 } })).toMatchObject({
      conflict: true,
      status: 409,
      code: INGEST_SUPERSEDED,
      message: expect.stringContaining('This document was stored'),
    });
    expect(classifyIngestFailure({ success: false, error: { message: 'Qdrant unreachable', code: 'SOMETHING_ELSE' } })).toEqual({
      conflict: false,
      status: 500,
      code: 'INGEST_ERROR',
      message: 'Qdrant unreachable',
      details: { message: 'Qdrant unreachable', code: 'SOMETHING_ELSE' },
    });
    expect(classifyIngestFailure({ success: false, error: 'plain text' })).toMatchObject({ status: 500, message: 'plain text' });
    expect(classifyIngestFailure({ success: false })).toMatchObject({ status: 500, code: 'INGEST_ERROR', message: 'Ingest failed' });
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
