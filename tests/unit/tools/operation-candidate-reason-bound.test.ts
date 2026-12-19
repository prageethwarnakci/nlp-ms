/**
 * OpenSpec change bound-ai-candidate-reasons-in-resolve-intent (GitHub issue #257): the helper that bounds the `reason` of an
 * operation's competing candidates, and the pins that answer the issue's open question ("does the deterministic classifier
 * write service-owned reasons into the same field?": yes, so the bound must leave them unchanged).
 *
 * The handler-level behaviour is in intent-resolution-candidate-reason-bound.test.ts; this file is the helper's own contract,
 * and `normalizeAIOperation`, the classifier's parse of an AI answer, which uses the same helper.
 *
 * The numbers (500 characters, 8 candidates) are written out on purpose, so changing a constant has to change this file.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  boundOperationCandidates,
  classifyOperation,
  normalizeAIOperation,
  type OperationCandidate,
} from '../../../src/tools/operation-classifier.js';

const MARKER = '...(truncated)';
const candidate = (reason: unknown, operation = 'createIntent'): OperationCandidate =>
  ({ operation, confidence: 0.5, reason }) as unknown as OperationCandidate;

describe('boundOperationCandidates', () => {
  describe('a reason that needs no change (positive)', () => {
    test('a short, one-line reason comes back as the same entry in the same array, with nothing counted', () => {
      const list = [candidate('create verb detected'), candidate('delete verb also detected', 'deleteIntent')];

      const bounded = boundOperationCandidates(list);

      expect(bounded.candidates).toBe(list);
      expect(bounded.candidates[0]).toBe(list[0]);
      expect(bounded).toMatchObject({ entriesDropped: 0, reasonsChanged: 0 });
    });

    test('an entry without a reason, and a reason of exactly 500 characters, are not changed', () => {
      const exact = 'e'.repeat(500);
      const list = [{ operation: 'createIntent', confidence: 0.5 } as OperationCandidate, candidate(exact, 'deleteIntent')];

      const bounded = boundOperationCandidates(list);

      expect(bounded.candidates).toBe(list);
      expect(bounded.candidates[1].reason).toBe(exact);
      expect(bounded.reasonsChanged).toBe(0);
    });

    test('exactly 8 candidates are all kept', () => {
      const list = Array.from({ length: 8 }, (_, index) => candidate(`reason ${index}`));

      expect(boundOperationCandidates(list)).toMatchObject({ candidates: list, entriesDropped: 0 });
    });
  });

  describe('a reason that is bounded (negative)', () => {
    test('a reason of 501 characters is cut to 500 in total, ending in the marker', () => {
      const bounded = boundOperationCandidates([candidate(`${'a'.repeat(501)}`)]);

      const reason = bounded.candidates[0].reason as string;
      expect(reason).toHaveLength(500);
      expect(reason).toBe(`${'a'.repeat(500 - MARKER.length)}${MARKER}`);
      expect(bounded.reasonsChanged).toBe(1);
    });

    test('a reason of many megabytes is cut and masked without throwing (text over 1 MiB always ends in the marker)', () => {
      const bounded = boundOperationCandidates([candidate(`token=${'a'.repeat(10 * 1024 * 1024)}`)]);

      expect(bounded.candidates[0].reason).toBe(`token=***${MARKER}`);
    });

    test('credential-shaped text is masked and whitespace becomes one line', () => {
      const bounded = boundOperationCandidates([
        candidate('Authorization: Bearer sk-live-CREDCANARY123 password=hunter2CREDCANARY'),
        candidate('first\n\n  second\tline', 'deleteIntent'),
      ]);

      expect(JSON.stringify(bounded.candidates)).not.toContain('CREDCANARY');
      expect(bounded.candidates[0].reason).toContain('***');
      expect(bounded.candidates[1].reason).toBe('first second line');
      expect(bounded.reasonsChanged).toBe(2);
    });

    test.each([
      ['a number', 7],
      ['an object', { nested: 'x'.repeat(50) }],
      ['an array', ['a', 'b']],
      ['a boolean', true],
      ['null', null],
      ['an empty string', ''],
      ['blank text', ' \n\t '],
    ])('%s as a reason is removed, and the rest of the entry is kept', (_name, reason) => {
      const entry = { ...candidate(reason), extra: 'kept' } as OperationCandidate;

      const bounded = boundOperationCandidates([entry]);

      expect(bounded.candidates[0]).toEqual({ operation: 'createIntent', confidence: 0.5, extra: 'kept' });
      expect('reason' in bounded.candidates[0]).toBe(false);
      expect(bounded.reasonsChanged).toBe(1);
    });

    test('more than 8 candidates are cut to the first 8, in order, and the cut is counted', () => {
      const list = Array.from({ length: 12 }, (_, index) => candidate(`reason ${index}`));
      list[11] = candidate('x'.repeat(5000));

      const bounded = boundOperationCandidates(list);

      expect(bounded.candidates.map((entry) => entry.reason)).toEqual(list.slice(0, 8).map((entry) => entry.reason));
      // Only the kept entries are looked at, so the long one that was cut off is not counted as rewritten.
      expect(bounded).toMatchObject({ entriesDropped: 4, reasonsChanged: 0 });
    });

    test('operation, confidence and order are kept while reasons change', () => {
      const bounded = boundOperationCandidates([
        { operation: 'submitExistingDraft', confidence: 0.3, reason: 'y'.repeat(900) } as OperationCandidate,
        { operation: 'createIntent', confidence: 0.9, reason: 'ok' } as OperationCandidate,
      ]);

      expect(bounded.candidates.map(({ operation, confidence }) => ({ operation, confidence }))).toEqual([
        { operation: 'submitExistingDraft', confidence: 0.3 },
        { operation: 'createIntent', confidence: 0.9 },
      ]);
    });

    test('bounding the result again changes nothing', () => {
      const once = boundOperationCandidates([
        candidate(`LONGCANARY-${'x'.repeat(5000)}`),
        candidate('Authorization: Bearer sk-live-CREDCANARY123 password=hunter2CREDCANARY', 'deleteIntent'),
        candidate('a\nb'),
        candidate(42),
      ]);

      const twice = boundOperationCandidates(once.candidates);

      expect(twice.candidates).toEqual(once.candidates);
      expect(twice).toMatchObject({ entriesDropped: 0, reasonsChanged: 0 });
    });

    test('an entry that is not an object is left alone and does not throw', () => {
      const list = [null, 'createIntent', 5, ['createIntent'], candidate('ok')] as unknown as OperationCandidate[];

      const bounded = boundOperationCandidates(list);

      expect(bounded.candidates).toEqual(list);
      expect(bounded.reasonsChanged).toBe(0);
    });
  });
});

describe('the reasons the deterministic classifier writes (positive; the issue\'s open question)', () => {
  test.each([
    ['a create verb and a delete verb', 'create and delete the surgical slice', ['create verb detected', 'delete verb also detected']],
    ['a submit verb and a definite reference', 'submit the surgical slice', ['definite reference to a service, no explicit draft', 'could be create-then-acknowledge']],
  ])('classifyOperation writes service-owned reasons into candidates, and the bound leaves them unchanged: %s', (_name, intent, reasons) => {
    const classified = classifyOperation(intent);

    expect(classified.candidates?.map((entry) => entry.reason)).toEqual(reasons);
    const bounded = boundOperationCandidates(classified.candidates ?? []);
    expect(bounded.candidates).toBe(classified.candidates);
    expect(bounded).toMatchObject({ entriesDropped: 0, reasonsChanged: 0 });
  });

  test('every reason literal in operation-classifier.ts passes the bound unchanged (a reason added later that does not fails here)', () => {
    const source = readFileSync(join(__dirname, '../../../src/tools/operation-classifier.ts'), 'utf8');
    const literals = [...source.matchAll(/reason:\s*'([^'\\]*)'/g)].map((match) => match[1]);

    // Not vacuous: the four candidate reasons, the two reconcile reasons and the machine reasons are all among them.
    expect(literals).toEqual(expect.arrayContaining([
      'create verb detected',
      'delete verb also detected',
      'definite reference to a service, no explicit draft',
      'could be create-then-acknowledge',
      'AI classification',
      'deterministic classification',
    ]));
    for (const literal of literals) {
      expect(boundOperationCandidates([candidate(literal)]).candidates[0].reason, `reason literal "${literal}"`).toBe(literal);
    }
  });
});

describe('normalizeAIOperation uses the same bound (the classifier\'s own parse of an AI answer)', () => {
  const answer = (candidates: unknown) => ({ operation: 'createIntent', confidence: 0.5, candidates });

  test('a long and a credential-shaped reason are bounded, an honest one is kept as written', () => {
    const normalized = normalizeAIOperation(
      answer([
        { operation: 'createIntent', confidence: 0.5, reason: 'z'.repeat(5000) },
        { operation: 'deleteIntent', confidence: 0.5, reason: 'password=hunter2CREDCANARY' },
        { operation: 'submitExistingDraft', confidence: 0.5, reason: 'could be an existing draft' },
      ])
    )!;

    expect((normalized.candidates![0].reason as string).length).toBe(500);
    expect(JSON.stringify(normalized.candidates)).not.toContain('CREDCANARY');
    expect(normalized.candidates![2].reason).toBe('could be an existing draft');
  });

  test('more than 8 candidates are cut to 8, and an operation outside the catalogue is still dropped', () => {
    const many = Array.from({ length: 20 }, (_, index) => ({ operation: 'createIntent', confidence: 0.5, reason: `reason ${index}` }));

    const normalized = normalizeAIOperation(answer([{ operation: 'rmRF', confidence: 1, reason: 'no' }, ...many]))!;

    expect(normalized.candidates).toHaveLength(8);
    expect(normalized.candidates![0].reason).toBe('reason 0');
  });
});
