/**
 * OpenSpec change validate-ai-operation-candidates-in-resolve-intent (GitHub issue #265): `sanitizeAiOperationCandidates`,
 * the one pass `validateAIResolvedResult` gives an AI-written `operation.candidates` value. It checks each entry's shape
 * (design D1, D2), puts one service-written entry in place of a non-empty list it emptied (D3), treats a non-array as
 * absent (D4), then bounds what is left with #259's `boundOperationCandidates`.
 *
 * The handler-level behaviour (every sink, every path, the output schema, dispatchIntent's override refusal) is in
 * intent-resolution-candidate-shape.test.ts; this file pins the helper's own contract, including the invariant the
 * no-dispatch-change goal rests on: a non-empty array stays a non-empty array, and anything that is not an array becomes no
 * list at all, so every reader that decides on "is it a non-empty array" decides the same way after the check.
 *
 * The stand-in entry is written out, not read from the production code, so changing it has to change this file too.
 */
import { describe, expect, test } from 'vitest';
import { classifyOperation, isValidOperation, sanitizeAiOperationCandidates } from '../../../src/tools/operation-classifier.js';

const STAND_IN = { operation: 'unknown', confidence: 0, reason: 'competing operation not recognised' };
const KEPT = { operation: 'deleteIntent', confidence: 0.4 };

/** Every kept entry names an operation the service knows, has a confidence from 0 to 1 and no key but the three. */
function expectWellShaped(candidates: unknown[]): void {
  for (const entry of candidates as Array<Record<string, unknown>>) {
    expect(isValidOperation(entry.operation as string)).toBe(true);
    expect(entry.confidence).toBeGreaterThanOrEqual(0);
    expect(entry.confidence).toBeLessThanOrEqual(1);
    expect(Object.keys(entry).every((key) => ['operation', 'confidence', 'reason'].includes(key))).toBe(true);
  }
}

describe('sanitizeAiOperationCandidates', () => {
  describe('a list that needs no change (positive)', () => {
    test('a list in the prompt\'s shape comes back as the same array, with nothing counted', () => {
      const candidates = [
        { operation: 'submitExistingDraft', confidence: 0.5 },
        { operation: 'createIntent', confidence: 0.5, reason: 'could be a new service' },
      ];
      const result = sanitizeAiOperationCandidates(candidates);

      expect(result.candidates).toBe(candidates);
      expect(result).toMatchObject({ entriesInvalid: 0, entriesTrimmed: 0, notAList: false, standIn: false, entriesDropped: 0, reasonsChanged: 0 });
    });

    test('an entry naming the classifier\'s own `unknown` sentinel is kept', () => {
      const candidates = [{ operation: 'unknown', confidence: 0.2 }];
      expect(sanitizeAiOperationCandidates(candidates).candidates).toBe(candidates);
    });

    test.each([
      ['a create verb and a delete verb', 'create and delete the surgical slice in Sydney'],
      ['a submit verb and a definite reference', 'submit the surgical slice in Sydney'],
    ])('the deterministic classifier\'s own candidates come back as the same array: %s', (_name, intent) => {
      const candidates = classifyOperation(intent).candidates;
      expect(candidates?.length).toBeGreaterThan(0);
      expect(sanitizeAiOperationCandidates(candidates).candidates).toBe(candidates);
    });
  });

  describe('entries the check removes (negative)', () => {
    test.each([
      ['not an object (null)', null],
      ['not an object (a number)', 7],
      ['not an object (a string)', 'createIntent'],
      ['an array', ['createIntent', 0.5]],
      ['an object with no operation', { confidence: 0.5 }],
      ['an operation that is not a string', { operation: 42, confidence: 0.5 }],
      ['an operation outside the catalogue', { operation: 'launchMissiles', confidence: 0.5 }],
      ['an operation that is text', { operation: 'Authorization: Bearer sk-live-x', confidence: 0.5 }],
      ['an operation named like an Object member', { operation: 'constructor', confidence: 0.5 }],
      ['an operation named __proto__', JSON.parse('{"__proto__": "x", "operation": "__proto__", "confidence": 0.5}')],
      ['no confidence', { operation: 'createIntent' }],
      ['a confidence that is a string', { operation: 'createIntent', confidence: '0.9' }],
      ['a confidence that is null', { operation: 'createIntent', confidence: null }],
      ['a confidence that is not finite', { operation: 'createIntent', confidence: Number.POSITIVE_INFINITY }],
      ['a confidence that is NaN', { operation: 'createIntent', confidence: Number.NaN }],
      // Issue #327 (OpenSpec trim-ai-answer-to-contract D3): a number outside 0 to 1 is removed, never clamped.
      ['a confidence above 1', { operation: 'createIntent', confidence: 1.5 }],
      ['a confidence below 0', { operation: 'createIntent', confidence: -0.2 }],
    ])('%s: removed and counted, the valid entry kept', (_name, bad) => {
      const result = sanitizeAiOperationCandidates([bad, KEPT]);

      expect(result.candidates).toEqual([KEPT]);
      expect(result).toMatchObject({ entriesInvalid: 1, standIn: false });
    });

    test('a key other than operation, confidence and reason is removed and counted; the rest of the entry is kept', () => {
      const result = sanitizeAiOperationCandidates([{ operation: 'createIntent', confidence: 0.5, reason: 'short', note: 'secret', serviceType: 'x' }, KEPT]);

      expect(result.candidates).toEqual([{ operation: 'createIntent', confidence: 0.5, reason: 'short' }, KEPT]);
      expect(result).toMatchObject({ entriesInvalid: 0, entriesTrimmed: 1 });
    });

    test('a kept entry that needs no trimming is the same object', () => {
      const result = sanitizeAiOperationCandidates([{ operation: 'launchMissiles', confidence: 0.5 }, KEPT]);
      expect(result.candidates?.[0]).toBe(KEPT);
    });

    test('a reason that is not text is left to the bound, which removes it', () => {
      const result = sanitizeAiOperationCandidates([{ operation: 'createIntent', confidence: 0.5, reason: { nested: 'x' } }]);

      expect(result.candidates).toEqual([{ operation: 'createIntent', confidence: 0.5 }]);
      expect(result).toMatchObject({ entriesInvalid: 0, reasonsChanged: 1 });
    });
  });

  describe('a non-empty list the check empties (negative)', () => {
    test('gets exactly one service-written entry in its place', () => {
      const result = sanitizeAiOperationCandidates([{ operation: 'launchMissiles', confidence: 0.5 }, null, { operation: 'createIntent' }]);

      expect(result.candidates).toEqual([STAND_IN]);
      expect(result).toMatchObject({ entriesInvalid: 3, standIn: true, entriesDropped: 0, reasonsChanged: 0 });
    });

    test('a list of 100,000 invalid entries gets one stand-in and does not throw', () => {
      const result = sanitizeAiOperationCandidates(Array.from({ length: 100_000 }, () => ({ operation: 'x'.repeat(100), confidence: 0.5 })));

      expect(result.candidates).toEqual([STAND_IN]);
      expect(result.entriesInvalid).toBe(100_000);
    });

    test('an empty list stays empty, with no stand-in', () => {
      const candidates: unknown[] = [];
      const result = sanitizeAiOperationCandidates(candidates);

      expect(result.candidates).toBe(candidates);
      expect(result.standIn).toBe(false);
    });
  });

  describe('a value that is not a list (negative)', () => {
    test.each([
      ['a string', 'createIntent or submitExistingDraft'],
      ['a number', 42],
      ['an object', { first: 'createIntent' }],
      ['an object with a numeric length', { length: 1, 0: { operation: 'createIntent', confidence: 0.5 } }],
      ['a boolean', true],
    ])('%s is no list at all', (_name, value) => {
      const result = sanitizeAiOperationCandidates(value);

      expect(result.candidates).toBeUndefined();
      expect(result).toMatchObject({ notAList: true, entriesInvalid: 0, standIn: false });
    });
  });

  describe('the check runs before the cap of 8 (negative)', () => {
    test('invalid entries in front do not push valid ones out, and the cap still applies to what is kept', () => {
      const invalid = Array.from({ length: 10 }, () => ({ operation: 'launchMissiles', confidence: 0.5 }));
      const valid = Array.from({ length: 9 }, (_, index) => ({ operation: 'createIntent', confidence: index / 10 }));
      const result = sanitizeAiOperationCandidates([...invalid, ...valid]);

      expect(result.candidates).toEqual(valid.slice(0, 8));
      expect(result).toMatchObject({ entriesInvalid: 10, entriesDropped: 1 });
    });
  });

  describe('the invariant behind "no dispatch decision changes"', () => {
    const hostile: unknown[][] = [
      [],
      [null],
      [undefined],
      [[]],
      [{}],
      [Object.create(null)],
      [{ operation: 'createIntent' }],
      [{ operation: 'createIntent', confidence: '1' }],
      [{ operation: 'toString', confidence: 1 }],
      [{ operation: 'hasOwnProperty', confidence: 1 }],
      [{ operation: 'createIntent', confidence: 0.5 }],
      [{ operation: 'createIntent', confidence: 0.5, extra: 1 }, 'x', 3],
      [{ operation: 'unknown', confidence: -5 }],
      Array.from({ length: 30 }, (_, index) => ({ operation: index % 3 === 0 ? 'getIntent' : 42, confidence: 0.5 })),
    ];

    test.each(hostile.map((list, index) => ({ index, list })))('list $index: non-empty stays non-empty, empty stays empty, every entry well shaped', ({ list }) => {
      const before = JSON.stringify(list);
      const result = sanitizeAiOperationCandidates(list);

      expect(Array.isArray(result.candidates)).toBe(true);
      expect((result.candidates ?? []).length > 0).toBe(list.length > 0);
      expect(result.candidates?.length).toBeLessThanOrEqual(8);
      expectWellShaped(result.candidates ?? []);
      // The input is not mutated.
      expect(JSON.stringify(list)).toBe(before);
    });

    test('a frozen input is not written to', () => {
      const entry = Object.freeze({ operation: 'createIntent', confidence: 0.5, note: 'x' });
      const list = Object.freeze([entry, Object.freeze({ operation: 'launchMissiles', confidence: 0.5 })]);

      expect(sanitizeAiOperationCandidates(list).candidates).toEqual([{ operation: 'createIntent', confidence: 0.5 }]);
    });
  });
});
