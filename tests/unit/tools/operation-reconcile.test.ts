import { describe, expect, test } from 'vitest';
import {
  classifyOperation,
  normalizeAIOperation,
  reconcileOperation,
  OperationClassification,
} from '../../../src/tools/operation-classifier.js';

describe('normalizeAIOperation', () => {
  test('rejects an operation outside the closed set', () => {
    expect(normalizeAIOperation({ operation: 'rmRF', confidence: 0.9 })).toBeNull();
    expect(normalizeAIOperation({ confidence: 0.9 })).toBeNull();
    expect(normalizeAIOperation('not an object')).toBeNull();
  });

  test('derives scope/class from the operation, not from the model claim', () => {
    // Model lies: says a read is OUT of scope and a "create" class. We ignore both.
    const r = normalizeAIOperation({ operation: 'getIntent', inScope: false, operationClass: 'create', confidence: 0.8 })!;
    expect(r.operation).toBe('getIntent');
    expect(r.inScope).toBe(true);           // derived from the catalogue, not the model's claim
    expect(r.operationClass).toBe('read');  // derived
  });

  test('forces id-ms for spec operations and keeps a valid target', () => {
    const r = normalizeAIOperation({ operation: 'authorSpecDraft', service: 'ic-ms', target: { draftId: 'ispec-1', bogus: 1 }, confidence: 0.7 })!;
    expect(r.service).toBe('id-ms');
    expect(r.target).toEqual({ draftId: 'ispec-1' });
  });

  // OperationTarget declares `id`, the dispatcher's first key and getIntentReport's report id (issue #328, cross-agent review
  // CR-001): the classifier's parse of an AI answer keeps it as it keeps the other three keys.
  test.each([
    ['an id under `id`', 'getIntent', { id: 'int-777' }, { id: 'int-777' }],
    ['a report read\'s two ids', 'getIntentReport', { intentId: 'int-1', id: 'rep-2', bogus: 1 }, { intentId: 'int-1', id: 'rep-2' }],
  ])('keeps %s, and drops unknown keys', (_label, operation, target, kept) => {
    expect(normalizeAIOperation({ operation, target, confidence: 0.7 })!.target).toEqual(kept);
  });

  test.each([
    ['an empty `id`', { id: '' }],
    ['a non-string `id`', { id: 7 }],
    ['only unknown keys', { reportId: 'rep-2' }],
  ])('negative: %s is not a target', (_label, target) => {
    expect(normalizeAIOperation({ operation: 'getIntent', target, confidence: 0.7 })!.target).toBeUndefined();
  });

  test('keeps only valid candidates', () => {
    const r = normalizeAIOperation({
      operation: 'submitExistingDraft',
      confidence: 0.5,
      candidates: [{ operation: 'createIntent', confidence: 0.5 }, { operation: 'nonsense' }, { confidence: 0.1 }],
    })!;
    expect(r.candidates).toEqual([{ operation: 'createIntent', confidence: 0.5 }]);
  });
});

describe('reconcileOperation — conservative merge', () => {
  const det = (nl: string) => classifyOperation(nl);

  test('null AI → deterministic result', () => {
    const d = det('provision a surgical slice in Sydney');
    expect(reconcileOperation(null, d).operation).toBe('createIntent');
  });

  test('agreement → deterministic confidence wins, target merged from whichever has the id', () => {
    const ai = normalizeAIOperation({ operation: 'submitExistingDraft', confidence: 0.9 })!;
    const d = det('admit draft int-4821'); // deterministic extracts the id
    const r = reconcileOperation(ai, d);
    expect(r.operation).toBe('submitExistingDraft');
    expect(r.target?.draftId).toBe('int-4821');
    expect(r.confidence).toBe(0.95); // deterministic's confidence wins on agreement (explicit id boosts to 0.95)
  });

  test('typo recovery: deterministic unknown defers to a confident AI', () => {
    const ai = normalizeAIOperation({ operation: 'createIntent', confidence: 0.85 })!;
    const d = det('provsion surgcal slise in Sydny'); // deterministic → unknown
    expect(d.operation).toBe('unknown');
    expect(reconcileOperation(ai, d).operation).toBe('createIntent');
  });

  test('DUPLICATE-HAZARD VETO: AI says create but safety net saw an existing draft → never a create', () => {
    const ai = normalizeAIOperation({ operation: 'createIntent', confidence: 0.95 })!;
    const d = det('submit my surgical-slice draft in Sydney'); // deterministic → submitExistingDraft
    expect(d.operation).toBe('submitExistingDraft');
    const r = reconcileOperation(ai, d);
    expect(r.operation).toBe('submitExistingDraft');     // create vetoed
    expect(r.reason).toBe('inferred');
    expect(r.candidates?.map((c) => c.operation).sort()).toEqual(['createIntent', 'submitExistingDraft']);
  });

  test('safety-class conflict: AI says create but safety net saw a delete → the destructive read wins, not a silent create', () => {
    // Both operations are inScope now (policy: NLP may dispatch every non-/hub
    // op), so this no longer differentiates on inScope like it used to -- the
    // real safety property is that chooseConservative's fallback still prefers
    // the deterministic safety net over trusting the AI's create guess, so a
    // destructive-sounding phrase never gets silently reinterpreted as a create.
    const ai = normalizeAIOperation({ operation: 'createIntent', confidence: 0.9 })!;
    const d = det('remove draft int-9001'); // deterministic → deleteIntent
    const r = reconcileOperation(ai, d);
    expect(r.operation).toBe('deleteIntent');
    expect(r.operationClass).toBe('destructive'); // still requires confirmation to dispatch
  });

  test('disagreement between two writes never picks create over submit-existing', () => {
    const ai = normalizeAIOperation({ operation: 'submitExistingDraft', confidence: 0.8 })!;
    const d: OperationClassification = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.9 };
    const r = reconcileOperation(ai, d);
    expect(r.operation).toBe('submitExistingDraft');
    expect(r.reason).toBe('inferred');
  });
});
