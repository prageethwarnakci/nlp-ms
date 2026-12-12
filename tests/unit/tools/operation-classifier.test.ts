import { describe, expect, test } from 'vitest';
import { classifyOperation } from '../../../src/tools/operation-classifier.js';

describe('classifyOperation — create (Phase 1, in scope)', () => {
  test('plain provisioning is createIntent', () => {
    const r = classifyOperation('provision a surgical slice in Sydney with 99.99% availability');
    expect(r.operation).toBe('createIntent');
    expect(r.service).toBe('ic-ms');
    expect(r.inScope).toBe(true);
  });

  test('"draft a new X" is a create verb, NOT submit-existing', () => {
    const r = classifyOperation('draft a new surgical slice at Brisbane Hospital');
    expect(r.operation).toBe('createIntent');
  });

  test('"save … as a draft" is create', () => {
    const r = classifyOperation('save a surgical slice in Perth as a draft');
    expect(r.operation).toBe('createIntent');
  });
});

describe('classifyOperation — submit-existing (the duplicate-hazard cell)', () => {
  test('"submit my … draft" is submitExistingDraft, never a create', () => {
    const r = classifyOperation('submit my surgical-slice draft in Sydney');
    expect(r.operation).toBe('submitExistingDraft');
    expect(r.operationClass).toBe('conditional');
    expect(r.inScope).toBe(true);
  });

  test('explicit draft id is extracted as target and boosts confidence', () => {
    const r = classifyOperation('admit draft int-4821');
    expect(r.operation).toBe('submitExistingDraft');
    expect(r.target?.draftId).toBe('int-4821');
    expect(r.confidence).toBeGreaterThanOrEqual(0.9);
  });

  test('"submit a NEW surgical slice" leans create-acknowledged, not submit-existing', () => {
    const r = classifyOperation('submit a new surgical slice in Sydney and acknowledge it');
    expect(r.operation).toBe('createIntent');
  });

  test('genuinely ambiguous "submit the X" surfaces candidates rather than guessing', () => {
    const r = classifyOperation('submit the surgical slice in Sydney');
    expect(r.reason).toBe('inferred');
    expect(r.candidates?.map((c) => c.operation).sort()).toEqual(['createIntent', 'submitExistingDraft']);
  });
});

describe('classifyOperation — specification (id-ms)', () => {
  test('create intent specification routes to id-ms createSpecification', () => {
    const r = classifyOperation('create an intent specification for surgical slices');
    expect(r.service).toBe('id-ms');
    expect(r.operation).toBe('createSpecification');
    expect(r.inScope).toBe(true);
  });

  // Regression test for the dispatch-gate bug found 2026-07-10: the spec
  // branch built its classification without `reason: 'defined'`, so
  // handleResolveIntentTool's dispatch gate (which requires
  // `operation.reason === 'defined'` before setting `dispatch.ready = true`)
  // could never open for createSpecification — even a perfectly-classified
  // spec-creation intent was permanently stuck at "not ready to dispatch".
  test('explicit createSpecification classification is "defined", not "inferred" — required for the dispatch gate to open', () => {
    const r = classifyOperation('create an intent specification for surgical slices');
    expect(r.reason).toBe('defined');
  });

  test('submitting a spec draft with id is authorSpecDraft', () => {
    const r = classifyOperation('submit the draft intent specification ispec-edge-001');
    expect(r.operation).toBe('authorSpecDraft');
    expect(r.target?.draftId).toBe('ispec-edge-001');
    expect(r.inScope).toBe(true);
  });

  // Regression test for the spec-draft-activation PRD (2026-07-10): the
  // activation body builder now exists (buildSpecActivationBody), so
  // authorSpecDraft CAN open the dispatch gate — but only when a draftId
  // was actually extracted. Without one there's no valid PATCH path to
  // build, so `reason` must stay unset and the renegotiation guard (not
  // the dispatch gate) has to catch it instead.
  test('authorSpecDraft with an explicit draft id opens the dispatch gate (reason: "defined")', () => {
    const r = classifyOperation('submit the draft intent specification ispec-edge-001');
    expect(r.reason).toBe('defined');
  });

  test('authorSpecDraft without an extractable draft id does NOT open the dispatch gate — no target to build a PATCH path from', () => {
    const r = classifyOperation('submit my intent specification draft');
    expect(r.operation).toBe('authorSpecDraft');
    expect(r.target?.draftId).toBeUndefined();
    expect(r.reason).not.toBe('defined');
  });
});

describe('classifyOperation — reads and destructive (now in scope: policy is "NLP can do everything IC-MS/ID-MS supports, fine-grained authz deferred")', () => {
  test('read phrasing → listIntents, in scope, no target (list has none to extract)', () => {
    const r = classifyOperation('show me my surgical slice intents');
    expect(r.operationClass).toBe('read');
    expect(r.inScope).toBe(true);
    expect(r.target).toBeUndefined();
  });

  test('status query with explicit id → getIntent, in scope, target carried through', () => {
    const r = classifyOperation('what is the status of intent int-2231');
    expect(r.operation).toBe('getIntent');
    expect(r.inScope).toBe(true);
    expect(r.target?.intentId).toBe('int-2231');
  });

  test('status query WITHOUT an explicit id → getIntent classified but no target extracted', () => {
    // Distinct from the "with id" case above -- the resolve-side gate must
    // refuse to build a request when a required target is genuinely absent
    // (see intent-resolution.test.ts: renegotiation, not a malformed request).
    const r = classifyOperation('what is the status of intent');
    expect(r.operation).toBe('getIntent');
    expect(r.target).toBeUndefined();
  });

  test('delete with a draft noun does NOT leak through as a write (no false-proceed), and the target is extracted', () => {
    const r = classifyOperation('remove draft int-9001');
    expect(r.operation).toBe('deleteIntent');
    expect(r.operationClass).toBe('destructive');
    expect(r.inScope).toBe(true);
    expect(r.target?.intentId).toBe('int-9001');
  });

  test('delete WITHOUT an explicit id → deleteIntent classified but no target extracted', () => {
    const r = classifyOperation('delete my draft');
    expect(r.operation).toBe('deleteIntent');
    expect(r.target).toBeUndefined();
  });
});

describe('classifyOperation — contradictory verbs (create AND delete both present)', () => {
  test('"create delete X" surfaces candidates rather than silently preferring create', () => {
    // Regression: the destructive branch's `!hasCreateVerb` guard exists to
    // stop the noun "draft" (as in "remove draft 77") from masquerading as
    // a create — but it was also silently swallowing a *genuine* delete verb
    // whenever a create verb co-occurred, discarding it with no ambiguity
    // signal at all (confidence 1.0, reason 'defined', straight to createIntent).
    const r = classifyOperation('create delete lb in sydney');
    expect(r.reason).toBe('inferred');
    expect(r.candidates?.map((c) => c.operation).sort()).toEqual(['createIntent', 'deleteIntent']);
    expect(r.confidence).toBeLessThan(1.0);
  });

  test('pure delete (no create verb) is unaffected — still confidence 1.0, no candidates', () => {
    const r = classifyOperation('delete intent int-42');
    expect(r.operation).toBe('deleteIntent');
    expect(r.confidence).toBe(1.0);
    expect(r.candidates).toBeUndefined();
  });

  test('pure create (no delete verb) is unaffected — still confidence 1.0, no candidates', () => {
    const r = classifyOperation('create a load balancer in Sydney');
    expect(r.operation).toBe('createIntent');
    expect(r.confidence).toBe(1.0);
    expect(r.candidates).toBeUndefined();
  });

  test('"remove draft 77" still resolves cleanly to deleteIntent — "draft" alone is not a create verb', () => {
    const r = classifyOperation('remove draft 77');
    expect(r.operation).toBe('deleteIntent');
    expect(r.confidence).toBe(1.0);
    expect(r.candidates).toBeUndefined();
  });
});

describe('classifyOperation — safe degradation', () => {
  test('gibberish is unknown/refine, not a guessed write', () => {
    const r = classifyOperation('do the thing with the stuff');
    expect(r.operation).toBe('unknown');
    expect(r.inScope).toBe(false);
  });

  test('service phrase "surgical-slice" is not mistaken for a draft id', () => {
    const r = classifyOperation('draft a surgical-slice in Sydney');
    expect(r.operation).toBe('createIntent');
    expect(r.target?.draftId).toBeUndefined();
  });
});

// PRD #51: a bare service-type noun with no explicit verb ("surgical slice
// in Sydney") used to silently default to createIntent at 0.6 confidence,
// reason: 'inferred' — a guess presented as a specific answer, with no
// ambiguous/candidates signal the way the genuinely-multi-way-ambiguous
// "submit the X" case above has. classifyOperation() takes only the intent
// string, never `submit` — these tests prove that stays true.
describe('classifyOperation — bare noun-phrase, no explicit verb: operation undetermined (PRD #51)', () => {
  test('bare service description with no verb is unknown, not a guessed create', () => {
    const r = classifyOperation('surgical slice in Sydney with 99.99% availability');
    expect(r.operation).toBe('unknown');
    expect(r.operationClass).toBe('unknown');
    expect(r.inScope).toBe(false);
    expect(r.confidence).toBe(0.0);
    expect(r.reason).toBe('unresolvable');
  });

  test.each([
    ['load balancer in Melbourne'],
    ['ran energy optimisation in Perth'],
    ['network service in Brisbane'],
  ])('other bare-noun phrasings are also unknown: "%s"', (intent) => {
    const r = classifyOperation(intent);
    expect(r.operation).toBe('unknown');
    expect(r.confidence).toBe(0.0);
    expect(r.reason).toBe('unresolvable');
  });

  test('confidenceReason guides the caller toward an explicit verb', () => {
    const r = classifyOperation('surgical slice in Sydney');
    expect(r.confidenceReason).toMatch(/create|delete|show/i);
  });
});

// OpenSpec change close-dispatch-target-id-gaps (issue #284 item 5): a sentence's full stop after an id is not part of the id.
// The extractor allowed `.` anywhere in the token, so "cancel intent int-123." extracted `int-123.` and the later lookup failed.
describe('classifyOperation — a trailing "." after an id is the sentence, not the id', () => {
  test.each([
    ['cancel intent int-123.', 'deleteIntent', { intentId: 'int-123' }],
    ['delete intent int-123...', 'deleteIntent', { intentId: 'int-123' }],
    ['what is the status of intent int-2231.', 'getIntent', { intentId: 'int-2231' }],
    ['submit draft draft_77.', 'submitExistingDraft', { draftId: 'draft_77' }],
    ['activate specification draft ispec.v1.', 'authorSpecDraft', { draftId: 'ispec.v1' }],
    ['delete intent "int-5".', 'deleteIntent', { intentId: 'int-5' }],
  ])('%s → %s %j', (query, operation, target) => {
    const r = classifyOperation(query);
    expect(r.operation).toBe(operation);
    expect(r.target).toEqual(target);
  });

  test.each([
    ['a dot inside the id is kept', 'delete intent ispec.v1', 'ispec.v1'],
    ['several dots inside the id are kept', 'delete intent int-1.2.3', 'int-1.2.3'],
    ['a trailing "-" is not a "." and is kept', 'delete intent int-123-', 'int-123-'],
    ['a trailing "_" is not a "." and is kept', 'delete intent int-123_', 'int-123_'],
  ])('%s', (_label, query, intentId) => {
    expect(classifyOperation(query).target).toEqual({ intentId });
  });

  test('the three-character minimum applies to the id without its full stop', () => {
    expect(classifyOperation('delete intent a1.').target).toBeUndefined();
  });
});
