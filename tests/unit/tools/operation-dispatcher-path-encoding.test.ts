/**
 * Operation Dispatcher — a target id fills its request path as one encoded segment (GitHub issue #276).
 *
 * OpenSpec change: encode-target-ids-in-dispatch-path
 * Capability:      dispatch-confirmation-gate
 *
 * fillPath is the one place a catalogue path template becomes a concrete path: buildConfirmationBody (the path a token signs)
 * and every dispatchOperation handler go through it. It used to put the id in as written, so `/`, `..`, `?`, `#`, a tab, a
 * `$` pattern or a `{draftId}` in an id changed which resource the request named. These tests pin, for every catalogue
 * operation whose path takes an id:
 *
 *  - an id is encoded with encodeURIComponent and fills exactly one segment, in the signed path and in every request built;
 *  - an honest id (one the deterministic extractor or #273's AI shape check can write) gives a byte-identical path, body and token;
 *  - an id no encoding makes one segment (a non-string, `.`, `..`, an unpaired surrogate) is refused, never built into a path;
 *  - an empty id is still "no id", and a target the path does not use is not checked.
 *
 * "encoded" and "refused" rows fail on the pre-change code; "honest", "no id" and "not used" rows pass before and after it.
 */

import { describe, test, expect } from 'vitest';
import {
  buildConfirmationBody,
  dispatchOperation,
  targetIdPathProblem,
  TargetIdPathError,
  INVALID_TARGET_ID_MESSAGE,
  UNSUPPORTED_OPERATION_MESSAGE,
  type DispatchOutcome,
} from '../../../src/tools/operation-dispatcher';
import { getOperationCatalogue } from '../../../src/tools/operation-catalogue';
import { signConfirmation, verifyConfirmation } from '../../../src/tools/confirmation-tokens';
import { classifyOperation, checkAiOperationObject, type OperationClassification } from '../../../src/tools/operation-classifier';

const SECRET = 'test-secret-123';
const BASE = '/intentManagement/v5';

/**
 * The report reads name the intent as `{intentId}`, and each of their placeholders takes the target key of its own name (issue #328,
 * OpenSpec change dispatch-fail-closed-and-report-reads; dispatch-report-reads.test.ts pins them). The sections below fill one id
 * from targetIdOf, so they leave the report reads out.
 */
const REPORT_PATH = /\{intentId\}/;

/** A placeholder the dispatcher does not fill: none in the catalogue since #328 (the last section pins that). */
const UNFILLED_PLACEHOLDER = /\{(?!(?:id|draftId|intentId)\})[^{}]+\}/;

const entries = [...getOperationCatalogue().entries()].map(([operation, meta]) => ({ operation: operation as string, meta }));

/** Every catalogue operation whose path takes one id the dispatcher fills from targetIdOf ({id} or {draftId}). */
const ID_OPERATIONS = entries.filter(({ meta }) => /\{(?:id|draftId)\}/.test(meta.path) && !REPORT_PATH.test(meta.path));

/** Catalogue operations whose path takes no placeholder at all. */
const NO_ID_OPERATIONS = entries.filter(({ meta }) => !/\{[^{}]+\}/.test(meta.path));


function classificationFor(operation: string, target?: unknown): OperationClassification {
  const meta = getOperationCatalogue().get(operation as never)!;
  return {
    service: meta.service,
    operation: operation as OperationClassification['operation'],
    operationClass: meta.safetyClass,
    inScope: true,
    confidence: 1,
    ...(target !== undefined ? { target: target as OperationClassification['target'] } : {}),
  };
}

/** The path the pre-change builder wrote, with its own `replace` calls: the id as written. */
function rawPath(template: string, id: string): string {
  return `${BASE}${template}`.replace('{id}', id).replace('{draftId}', id);
}

/** The path this change must write: the id's encodeURIComponent form, in the one placeholder the template has. */
function encodedPath(template: string, segment: string): string {
  return `${BASE}${template}`.replace('{id}', () => segment).replace('{draftId}', () => segment);
}

/** Every request a handler builds for one operation and target: dry run, preview (no token) and ready (token). */
async function builtPaths(operation: string, target: unknown): Promise<DispatchOutcome[]> {
  const classification = classificationFor(operation, target);
  const params = { target: target as never, body: { name: 'x' } };
  return Promise.all([
    dispatchOperation(classification, params, { dryRun: true }),
    dispatchOperation(classification, params, {}),
    dispatchOperation(classification, { ...params, confirmationToken: 'token' }, {}),
  ]);
}

// ── Encoded: one id, one segment ─────────────────────────────────────────────

/** [label, id, the segment it must fill]. Each would change the request's resource if it were put in as written. */
const ENCODED: Array<[string, string, string]> = [
  ['a slash', 'a/b', 'a%2Fb'],
  ['the traversal from #273', '../../admin/x?y=1', '..%2F..%2Fadmin%2Fx%3Fy%3D1'],
  ['a query', 'a?y=1', 'a%3Fy%3D1'],
  ['a fragment', 'a#b', 'a%23b'],
  ['a percent sequence', 'a%2Fb', 'a%252Fb'],
  ['a space', 'a b', 'a%20b'],
  ['non-ASCII', 'ü-1', '%C3%BC-1'],
  ['a trailing newline', 'int-1\n', 'int-1%0A'],
  ['a tab', 'int\t-1', 'int%09-1'],
  ['a backslash', 'a\\b', 'a%5Cb'],
  ['a $` replacement pattern', '$`', '%24%60'],
  ["a $' replacement pattern", "$'x", "%24'x"],
  ['a $& replacement pattern', '$&', '%24%26'],
  ['the other placeholder', 'x{draftId}', 'x%7BdraftId%7D'],
  ['a percent-encoded dot segment', '%2e%2e', '%252e%252e'],
];

describe('an id fills exactly one path segment, encoded (spec: a target id fills its request path as one encoded segment)', () => {
  describe.each(ID_OPERATIONS)('$operation ($meta.path)', ({ operation, meta }) => {
    test.each(ENCODED)('%s: the signed path and every built request carry the encoded id', async (_label, id, segment) => {
      const expected = encodedPath(meta.path, segment);

      expect(buildConfirmationBody(classificationFor(operation, { intentId: id }), {}).path).toBe(expected);
      for (const outcome of await builtPaths(operation, { intentId: id })) {
        expect(outcome.request?.path).toBe(expected);
      }
      // The URL parser keeps it as the path's last segment: no query, no fragment, no segment resolved, added or dropped.
      const url = new URL(`http://ic-ms:3000${expected}`);
      expect(url.pathname.split('/').at(-1)).toBe(segment);
      expect(url.pathname.split('/')).toHaveLength(expected.split('/').length);
      expect(url.search).toBe('');
      expect(url.hash).toBe('');
    });
  });

  test.each([
    ['id', { id: 'a/b' }],
    ['draftId', { draftId: 'a/b' }],
    ['intentId', { intentId: 'a/b' }],
    ['specId', { specId: 'a/b' }],
  ])('the id is encoded whichever key carries it (%s)', async (_key, target) => {
    expect(buildConfirmationBody(classificationFor('deleteIntent', target), {}).path).toBe(`${BASE}/intent/a%2Fb`);
    for (const outcome of await builtPaths('deleteIntent', target)) expect(outcome.request?.path).toBe(`${BASE}/intent/a%2Fb`);
  });

  test('ids that look like dot segments but are not one stay as they are', async () => {
    for (const id of ['...', '.a', '..a', 'a..', 'int-1..x']) {
      expect(buildConfirmationBody(classificationFor('getIntent', { intentId: id }), {}).path).toBe(`${BASE}/intent/${id}`);
      expect(new URL(`http://ic-ms:3000${BASE}/intent/${id}`).pathname).toBe(`${BASE}/intent/${id}`);
    }
  });
});

// ── Honest: byte-identical ───────────────────────────────────────────────────

/** Ids the two sources resolveIntent signs can write: the deterministic extractor and #273's AI shape check. */
const HONEST: string[] = [
  'int-1234',
  'draft-77',
  'draft_77',
  'ispec.v1',
  'int-1.2.3',
  '0b1e6f3c-1234-4abc-9def-0123456789ab',
  'ABC.def_1-2',
  `int-${'a'.repeat(66)}`,
  `Z${'9'.repeat(63)}`,
];

/**
 * An id both sources wrote until they stopped keeping a sentence's full stop (the extractor in #284, the AI shape check in #295).
 * A token issued for it before that deploy must still give the same path, confirmation body and token.
 */
const WRITTEN_BEFORE: string[] = ['int-123.'];

describe('an honest id gives a byte-identical path, confirmation body and token', () => {
  test('every honest id here is one the extractor or the AI shape check keeps', () => {
    for (const id of HONEST) {
      const extracted = classifyOperation(`delete intent ${id.toLowerCase()}`).target?.intentId;
      const keptByAi = checkAiOperationObject(classificationFor('deleteIntent', { intentId: id })).operation.target?.intentId;
      expect(extracted === id.toLowerCase() || keptByAi === id).toBe(true);
    }
  });

  test('neither source writes an id with a trailing full stop any more', () => {
    for (const id of WRITTEN_BEFORE) {
      expect(classifyOperation(`delete intent ${id}`).target?.intentId).not.toBe(id);
      expect(checkAiOperationObject(classificationFor('deleteIntent', { intentId: id })).operation.target).toBeUndefined();
    }
  });

  describe.each(ID_OPERATIONS)('$operation', ({ operation, meta }) => {
    test.each([...HONEST, ...WRITTEN_BEFORE])('%s', async (id) => {
      const target = { intentId: id };
      const body = buildConfirmationBody(classificationFor(operation, target), { name: 'x' });
      // Written out the way the pre-change builder wrote it, so this does not depend on the builder under test.
      const before = { method: meta.method.toUpperCase(), path: rawPath(meta.path, id), operation, requestBody: { name: 'x' }, target };

      expect(JSON.stringify(body)).toBe(JSON.stringify(before));
      // The same signed text: a token for the body verifies for the body written the pre-change way (tokens carry a nonce, so
      // two signatures of one body differ; issue #237 Phase 2).
      expect(verifyConfirmation(signConfirmation(body, SECRET), before, SECRET)).toBe(true);
      for (const outcome of await builtPaths(operation, target)) expect(outcome.request?.path).toBe(rawPath(meta.path, id));
    });
  });

  test('ids the deterministic extractor writes from a query keep their pre-change path', () => {
    for (const query of ['delete intent int-9', 'submit draft draft_77', 'delete draft ispec.v1', 'delete intent int-123.']) {
      const classification = classifyOperation(query);
      const id = classification.target?.draftId ?? classification.target?.intentId;
      expect(id).toBeTruthy();
      const meta = getOperationCatalogue().get(classification.operation)!;
      expect(buildConfirmationBody(classification, {}).path).toBe(rawPath(meta.path, id!));
    }
  });
});

// ── Refused: no encoding makes these one segment ─────────────────────────────

/** [label, id, the problem class]. */
const REFUSED: Array<[string, unknown, string]> = [
  ['the dot segment ..', '..', 'dot_segment'],
  ['the dot segment .', '.', 'dot_segment'],
  ['a number (REST only)', 1234, 'not_a_string'],
  ['an object (REST only)', { canary: 'zz-canary-object' }, 'not_a_string'],
  ['an array (REST only)', ['a', 'b'], 'not_a_string'],
  ['true (REST only)', true, 'not_a_string'],
  ['a lone high surrogate', 'int-\ud800', 'unpaired_surrogate'],
  ['a lone low surrogate', '\udc00zz-canary', 'unpaired_surrogate'],
];

function expectInvalidTargetId(outcome: DispatchOutcome): void {
  expect(outcome).toMatchObject({
    status: 'needs_renegotiation',
    reason: 'INVALID_TARGET_ID',
    error: { code: 'INVALID_TARGET_ID', message: INVALID_TARGET_ID_MESSAGE },
  });
  expect(outcome.request).toBeUndefined();
}

describe('an id that cannot be one segment is refused, never built into a path', () => {
  describe.each(ID_OPERATIONS)('$operation', ({ operation }) => {
    test.each(REFUSED)('%s', async (_label, id, problem) => {
      const target = { intentId: id };

      expect(targetIdPathProblem(operation, target)).toBe(problem);
      for (const outcome of await builtPaths(operation, target)) {
        expectInvalidTargetId(outcome);
        expect(outcome.operation).toBe(operation);
      }
      expect(() => buildConfirmationBody(classificationFor(operation, target), {})).toThrow(TargetIdPathError);
    });
  });

  test('the id targetIdOf reads first decides (id, then draftId, intentId, specId)', async () => {
    expect(targetIdPathProblem('deleteIntent', { id: '..', intentId: 'int-1' })).toBe('dot_segment');
    expect(targetIdPathProblem('deleteIntent', { draftId: '.', intentId: 'int-1' })).toBe('dot_segment');
    expect(targetIdPathProblem('deleteIntent', { intentId: 'int-1', specId: '..' })).toBeUndefined();
    expectInvalidTargetId(await dispatchOperation(classificationFor('deleteIntent'), { target: { id: '..', intentId: 'int-1' } }, { dryRun: true }));
  });

  test('the error and its message name the problem class, never the id', () => {
    for (const [, id, problem] of REFUSED) {
      let thrown: unknown;
      try {
        buildConfirmationBody(classificationFor('getIntent', { intentId: id }), {});
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TargetIdPathError);
      expect((thrown as TargetIdPathError).problem).toBe(problem);
      expect((thrown as Error).message).toContain(problem);
      expect((thrown as Error).message).not.toContain('zz-canary');
      expect((thrown as Error).message).not.toContain('1234');
      expect((thrown as Error).message).not.toMatch(/\.\./);
    }
    expect(INVALID_TARGET_ID_MESSAGE).not.toContain('zz-canary');
  });
});

// ── No id, and an id the path does not use ──────────────────────────────────

describe('an empty id is still no id (unchanged)', () => {
  test('a write with an empty or a falsy id asks for the id', async () => {
    for (const target of [{ intentId: '' }, { intentId: 0 }, { intentId: null }, { intentId: false }, {}]) {
      expect(targetIdPathProblem('deleteIntent', target)).toBeUndefined();
      const outcome = await dispatchOperation(classificationFor('deleteIntent'), { target: target as never }, { dryRun: true });
      expect(outcome).toMatchObject({ status: 'needs_renegotiation', error: { code: 'MISSING_TARGET_ID' } });
    }
  });

  test('the signed path keeps its empty id segment', () => {
    expect(buildConfirmationBody(classificationFor('deleteIntent', { intentId: '' }), {}).path).toBe(`${BASE}/intent/`);
    expect(buildConfirmationBody(classificationFor('deleteDraft'), {}).path).toBe(`${BASE}/intentSpecification/draft/`);
  });

  test('an empty id falls through to the next key, as before', () => {
    expect(buildConfirmationBody(classificationFor('deleteIntent', { draftId: '', intentId: 'int-2' }), {}).path).toBe(`${BASE}/intent/int-2`);
  });
});

describe('a target the path does not use is not checked (unchanged)', () => {
  describe.each(NO_ID_OPERATIONS)('$operation ($meta.path)', ({ operation, meta }) => {
    test.each([
      ['..', '..'],
      ['a number', 1234],
      ['a slash', 'a/b'],
    ])('target id %s', async (_label, id) => {
      const target = { intentId: id };
      expect(targetIdPathProblem(operation, target)).toBeUndefined();
      expect(buildConfirmationBody(classificationFor(operation, target), {}).path).toBe(`${BASE}${meta.path}`);
      const outcome = await dispatchOperation(classificationFor(operation, target), { target: target as never, body: { name: 'x' } }, { dryRun: true });
      expect(outcome.error).toBeUndefined();
      expect(outcome.request?.path).toBe(`${BASE}${meta.path}`);
    });
  });

  test('an operation the catalogue does not hold is not checked', () => {
    expect(targetIdPathProblem('notAnOperation', { intentId: '..' })).toBeUndefined();
  });
});

// ── A path with a placeholder no target id fills, and a read with no id (OpenSpec change close-dispatch-target-id-gaps, #284) ──

describe('no catalogue path has a placeholder the dispatcher cannot fill (issue #328)', () => {
  test('every placeholder is {id}, {draftId} or {intentId}, and only the two report reads take {intentId}', () => {
    expect(entries.filter(({ meta }) => UNFILLED_PLACEHOLDER.test(meta.path))).toEqual([]);
    expect(entries.filter(({ meta }) => REPORT_PATH.test(meta.path)).map(({ operation }) => operation).sort()).toEqual(['getIntentReport', 'listIntentReports']);
  });

  test('UNSUPPORTED_OPERATION_MESSAGE is still the backstop for such a path', () => {
    expect(UNSUPPORTED_OPERATION_MESSAGE).toContain('cannot be dispatched through nlp-ms');
  });
});

describe('a read whose path takes an id, posted with none, asks for the id as a write does', () => {
  const ID_READS = ID_OPERATIONS.filter(({ meta }) => meta.safetyClass === 'read');

  test('the reads that take an id are getIntent, getSpecification and getDraft', () => {
    expect(ID_READS.map(({ operation }) => operation).sort()).toEqual(['getDraft', 'getIntent', 'getSpecification']);
  });

  describe.each(ID_READS)('$operation', ({ operation }) => {
    test.each([
      ['no target', undefined],
      ['an empty target', {}],
      ['an empty id', { intentId: '' }],
      ['a zero id', { intentId: 0 }],
      ['a null id', { intentId: null }],
      ['empty ids under every key', { id: '', draftId: '', intentId: '', specId: '' }],
    ])('%s: MISSING_TARGET_ID in every mode, no request', async (_label, target) => {
      for (const outcome of await builtPaths(operation, target)) {
        expect(outcome).toMatchObject({ status: 'needs_renegotiation', operation, reason: 'MISSING_TARGET_ID', error: { code: 'MISSING_TARGET_ID' } });
        expect(outcome.request).toBeUndefined();
      }
    });
  });

  test.each(['listIntents', 'listSpecifications'])('%s takes no id and is built without a target, as before', async (operation) => {
    const meta = getOperationCatalogue().get(operation as never)!;
    for (const outcome of await builtPaths(operation, undefined)) {
      expect(outcome.error).toBeUndefined();
      expect(outcome.request?.path).toBe(`${BASE}${meta.path}`);
    }
  });
});
