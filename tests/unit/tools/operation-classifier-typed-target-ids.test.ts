/**
 * THE IDS A REQUEST TYPED (GitHub issue #471; OpenSpec change hold-ai-invented-id-on-domain-ambiguity, design D2). This file protects
 * one invariant: `extractTypedTargetIds` returns every id the classifier's own id rules read from the request text, at every occurrence,
 * exactly as typed, and nothing else. resolveIntent compares an id the AI chose with this set to decide whether the user named it, so a
 * wider reading (a substring, a report id, a word that does not look like an id) would let an invented id pass as typed, and a narrower
 * one would hold an id the user did write.
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion: an AI-chosen conditional operation on a domain ambiguity may
 * be held for an id the user typed, or dispatchable by override for one the user did not.
 */
import { describe, test, expect } from 'vitest';
import { extractTypedDraftIds, extractTypedTargetIds } from '../../../src/tools/operation-classifier.js';

const idsOf = (text: string): string[] => [...extractTypedTargetIds(text)];

describe('extractTypedTargetIds: the ids the text names', () => {
  test.each([
    ['an intent id', 'replace intent int-5001 for surgical slice in Sydney', ['int-5001']],
    ['a draft id', 'submit draft draft-77 now', ['draft-77']],
    ['a specification id after "spec"', 'activate spec ispec-edge-001', ['ispec-edge-001']],
    ['a specification id after "specification", with a dot inside it', 'retire specification ispec.v1', ['ispec.v1']],
    ['a quoted id', 'replace intent "int-9" please', ['int-9']],
    ['an id that follows the word "id"', 'replace intent id int-12 please', ['int-12']],
    ['an id after the noun in any case of the noun', 'Replace INTENT int-5001', ['int-5001']],
  ])('%s', (_what, text, expected) => {
    expect(idsOf(text)).toEqual(expected);
  });

  test('every occurrence is read, not only the first: two typed ids are both typed', () => {
    expect(idsOf('compare intent int-1 with intent int-2')).toEqual(['int-1', 'int-2']);
    expect(idsOf('replace draft draft-1 using spec ispec-9')).toEqual(['draft-1', 'ispec-9']);
  });

  test('an id comes back as typed: its case is kept, and a sentence full stop is not part of it', () => {
    expect(idsOf('replace intent INT-ABC123.')).toEqual(['INT-ABC123']);
    expect(idsOf('replace intent Int-5')).toEqual(['Int-5']);
  });

  test('the same id typed twice is one id', () => {
    expect(idsOf('intent int-1 and again intent int-1')).toEqual(['int-1']);
  });
});

describe('extractTypedTargetIds: what is not an id the text names', () => {
  test.each([
    ['an id that follows no id noun', 'surgical slice int-5001 in Sydney'],
    ['a service phrase after the noun, which does not look like an id', 'draft surgical-slice in Sydney'],
    ['a word that is too short to be an id', 'replace intent ab for me'],
    ['no id at all', 'surgical slice with load balancing in Sydney'],
    ['an empty text', ''],
  ])('%s', (_what, text) => {
    expect(idsOf(text)).toEqual([]);
  });

  // CR-004 of PR #490: a repeated noun, or a word between the noun and the id, is read as the token after the noun, which is not an id.
  // Such a request is held (the id counts as not typed) and the user re-sends it; the classifier's own first-occurrence rule reads it the same way.
  test.each([
    ['a repeated noun', 'replace intent intent int-5001'],
    ['a word between the noun and the id', 'replace intent the int-5001'],
  ])('%s hides the id: no id is read, so a result with that id is held (fails closed)', (_what, text) => {
    expect(idsOf(text)).toEqual([]);
  });

  test('an id is read again after another word has ended the noun: only the noun directly before the id counts', () => {
    expect(idsOf('replace intent for intent int-5001')).toEqual(['int-5001']);
  });

  test('a report id is not an id of a conditional operation: only the nouns the classifier reads a target from count', () => {
    expect(idsOf('report rep-2 of intent int-1')).toEqual(['int-1']);
  });

  test('a value that is not a string yields no ids and does not throw', () => {
    expect(idsOf(undefined as unknown as string)).toEqual([]);
    expect(idsOf(42 as unknown as string)).toEqual([]);
  });

  test('an id is the whole token: a longer or shorter one the text does not contain is not in the set', () => {
    const typed = extractTypedTargetIds('replace intent int-55 please');

    expect(typed.has('int-55')).toBe(true);
    expect(typed.has('int-5')).toBe(false);
    expect(typed.has('INT-55')).toBe(false);
    expect(typed.has('int-555')).toBe(false);
  });

  test('emoji do not break the reading, as in the classifier', () => {
    expect(idsOf('replace intent 🚀 int-5001')).toEqual(['int-5001']);
  });
});

describe('extractTypedDraftIds: only the ids typed after the noun draft (review CR-003 of PR #494)', () => {
  const draftIdsOf = (text: string): string[] => [...extractTypedDraftIds(text)];

  test.each([
    ['a draft id', 'replace draft d-77 for surgical slice', ['d-77']],
    ['two draft ids, whole token and case kept', 'draft D-77 and draft id d-78', ['D-77', 'd-78']],
    ['an intent id is not a draft id', 'intent int-5 surgical slice in sydney', []],
    ['a spec id is not a draft id', 'surgical slice spec ispec-9', []],
    ['a specification id is not a draft id', 'specification ispec-9', []],
    ['only the draft id of a mixed request', 'intent int-5 and draft d-77', ['d-77']],
    ['a word that does not look like an id', 'draft the surgical slice', []],
  ])('%s', (_label, text, expected) => {
    expect(draftIdsOf(text)).toEqual(expected);
  });

  test('anything that is not a string reads as no ids, and extractTypedTargetIds still reads all four nouns', () => {
    expect(draftIdsOf(undefined as unknown as string)).toEqual([]);
    expect(idsOf('intent int-5 and spec ispec-9 and draft d-77').sort()).toEqual(['d-77', 'int-5', 'ispec-9']);
  });
});
