/**
 * GitHub issue #403. `replaceDraft` is the ID-MS `PUT /intentSpecification/draft/{draftId}` on a DRAFT IntentSpecification: its
 * request body is a specification-draft body, not an Intent body. This file protects one invariant:
 *
 *   the handler treats the body of a `replaceDraft` result as a specification-draft body, as it does for `createSpecification`,
 *   and so (1) the specification-draft allowlist (stripUnknownSpecFields) filters it, never the Intent allowlist, and (2) the
 *   checks that compare an Intent body's identity copies (`intentSpecification.id`, `expression.iri`, the context `serviceType`)
 *   do not run on it: it gets no `reasoning`, no `verification`, no REQUEST_BODY_INCONSISTENT, no SPEC_NOT_IN_CATALOGUE and no
 *   VERIFICATION_CONTRADICTED. An Intent write (`replaceIntent`, `createIntent`) is as before.
 *
 * Issue #430 adds SPEC_SERVICE_TYPE_DOMAIN_MISMATCH to that list: it compares the top-level service type with the domain of the
 * catalogue row the result names, and shares the eligibility of the other identity holds, so the authoring of a specification
 * (`replaceDraft` and `createSpecification`) is not checked by it either. IDENTITY_HOLDS names it, and the describe after the first
 * block gives an answer that WOULD be held as a createIntent (the load balancer's complete row with the surgical slice's service
 * type) to each authoring operation, beside the same answer as a createIntent that is held: the control that makes the absence mean something.
 *
 * Removing the identity holds must not loosen the dispatch decision (review CR-001 of PR #494). On main an AI-chosen `replaceDraft`
 * was held without override, but only because those holds fired on its body. So the rule is its own now, from the catalogue and the
 * request text and never from an AI-written label: a `replaceDraft` result whose draft id the request does not type is held by
 * AI_ONLY_UNCORROBORATED, which refuses `override: true` at dispatchIntent (HOLD_NOT_OVERRIDABLE), whatever the deterministic
 * classifier reads (`unknown`, a concrete operation, a create, a domain ambiguity). A draft id the request types after the word `draft`
 * is not held by it (typing `draft <id>` makes the classifier read a concrete operation, which holds the result by OPERATION_DIVERGENCE
 * with no override, as on main). An id typed after `intent` or `spec` is not a draft id here, unlike the noun-agnostic rule of issue
 * #471 for the other conditional operations (review CR-003 of PR #494): the classifier reads `unknown` for it, so it is held by this
 * rule. A `replaceIntent` and a `createSpecification` are as before: their overridable results were never held by these holds, and this rule does not reach them.
 *
 * Issue #493 adds the last block: the AI's answer for the authoring of a specification (`replaceDraft`, `createSpecification`,
 * `authorSpecDraft`) may leave out the top-level `specification` and `constraints`, which nothing reads for these operations, and still
 * pass validateAIResolvedResult; an object it does write is checked as before, and every other operation still needs both.
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion: a specification-draft body may again be filtered by the
 * Intent allowlist (its keys lost), or compared as an Intent body (held for an identity it never carries).
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined), auditDispatch: vi.fn().mockResolvedValue(undefined) }));

import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import { RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA, resendInstructionOf, validateAIResolvedResult, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import {
  AI_SERVICE_TYPE,
  AI_SPEC_ID,
  aiRequestBody,
  aiRequestBodyWith,
  aiResolved,
  BODY_COPY_PATHS,
  installKb,
  LB_EXPRESSION_IRI,
  LB_SPEC_ID,
  LB_SPEC_KEY,
  silentLogger,
  type KbScript,
} from './helpers/reasoning-summary-harness.js';
import { expectHeldWithNoToken, expectHoldRefused, reasonsOf, resolveCase, resolveWithoutAnAiReading, signedHolds, withReason } from './helpers/hold-assertions.js';
import { useInMemorySpentNonceStore } from './helpers/spent-nonce-store.js';

useInMemorySpentNonceStore();

/** A locationless request: the deterministic path classifies a create and fails, so the AI's answer is the only reading. */
const LOCATIONLESS_REQUEST = 'create surgical slice';
const DRAFT_ID = 'draft-403';
const OTHER_SPEC_ID = 'ispec-lb-001';

const operationOf = (service: string, operation: string, key: string) => ({
  service,
  operation,
  operationClass: 'conditional',
  inScope: true,
  confidence: 1,
  reason: 'defined',
  target: { [key]: DRAFT_ID },
});
const REPLACE_DRAFT = operationOf('id-ms', 'replaceDraft', 'draftId');
const REPLACE_INTENT = operationOf('ic-ms', 'replaceIntent', 'intentId');

/** A specification-draft body in the consumer-submitted profile: no Intent identity copy anywhere in it. */
function specDraftBody(): Record<string, unknown> {
  return {
    specKey: 'edited-draft-spec',
    name: 'Edited draft specification',
    description: 'The replacement text of the draft.',
    isBundle: false,
    expressionSpecification: { '@type': 'ExpressionSpecification', expressionLanguage: 'JSON-LD', iri: 'https://example.com/edited-draft/v2' },
    specCharacteristic: [{ '@type': 'CharacteristicSpecification', id: 'context', name: 'context', valueType: 'object', configurable: true }],
    intentLayer: 'SERVICE',
    '@type': 'IntentSpecification',
    '@baseType': 'EntitySpecification',
  };
}

/** The AI's answer naming `operation`, with `requestBody` as its body; its own top level is the canned domain's. */
const answering = (operation: Record<string, unknown>, requestBody: Record<string, unknown>) => ({ intent: LOCATIONLESS_REQUEST, answer: aiResolved({ operation, requestBody }) });

const DOMAIN_HOLD = 'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH';
const IDENTITY_HOLDS = ['REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE', 'VERIFICATION_CONTRADICTED', DOMAIN_HOLD];

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('replaceDraft: its body is a specification-draft body (issue #403)', () => {
  describe('Positive Cases', () => {
    test('a valid specification-draft body keeps every key', async () => {
      const result = await resolveCase(answering(REPLACE_DRAFT, specDraftBody()));

      expect(result.requestBody).toEqual(specDraftBody());
    });

    test('a key with no slot in the specification-draft profile is stripped, at the top and below it', async () => {
      const body = {
        ...specDraftBody(),
        lifecycleStatus: 'ACTIVE',
        expressionSpecification: { ...(specDraftBody().expressionSpecification as object), invented: true },
        specCharacteristic: [{ ...(specDraftBody().specCharacteristic as object[])[0], invented: true }],
      };

      const result = await resolveCase(answering(REPLACE_DRAFT, body));

      expect(result.requestBody).toEqual(specDraftBody());
    });

    test('the profile is the create profile (review CR-002, issue #504): the NaaS keys and TMF relationship keys ID-MS also accepts on a draft PUT are dropped today', async () => {
      const dropped = { naasId: 'n-1', naasMajorVersion: 1, naasLifecycleStatus: 'In Study', attachment: [], constraint: [], entitySpecRelationship: [], intentSpecRelationship: [] };

      const result = await resolveCase(answering(REPLACE_DRAFT, { ...specDraftBody(), ...dropped }));

      expect(result.requestBody).toEqual(specDraftBody());
    });

    test('an Intent body is filtered by the specification-draft profile: the keys only an Intent has are removed', async () => {
      const result = await resolveCase(answering(REPLACE_DRAFT, aiRequestBodyWith(BODY_COPY_PATHS.specId, AI_SPEC_ID)));

      for (const key of ['humanExpression', 'submit', 'intentSpecification', 'expression', 'priority']) expect(result.requestBody).not.toHaveProperty(key);
    });

    test('no reasoning, no verification and none of the identity holds, though its body carries no Intent identity', async () => {
      const result = await resolveCase(answering(REPLACE_DRAFT, specDraftBody()));

      expect(result.reasoning).toBeUndefined();
      expect(result.verification).toBeUndefined();
      for (const reason of IDENTITY_HOLDS) expect(withReason(result, reason)).toEqual([]);
    });

    test('a body that names another specification than the top level is not held for it either: the body is a draft, not an Intent', async () => {
      const result = await resolveCase(answering(REPLACE_DRAFT, { ...specDraftBody(), intentSpecification: { id: OTHER_SPEC_ID } }));

      for (const reason of IDENTITY_HOLDS) expect(reasonsOf(result)).not.toContain(reason);
    });

    test('a request the classifier reads as a concrete create: held without override by OPERATION_DIVERGENCE, as before', async () => {
      const result = await resolveCase(answering(REPLACE_DRAFT, specDraftBody()));

      expectHeldWithNoToken(result);
      expect(signedHolds(result).noOverride).toEqual(expect.arrayContaining(['OPERATION_DIVERGENCE']));
      expect(await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true })).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE' });
    });
  });

  describe('Negative Cases: what is unchanged', () => {
    test('a replaceIntent keeps its Intent body and the Intent allowlist: a specification-draft key is stripped', async () => {
      const result = await resolveCase(answering(REPLACE_INTENT, { ...aiRequestBodyWith(BODY_COPY_PATHS.specId, AI_SPEC_ID), description: 'not an Intent key' }));

      expect(result.requestBody).toMatchObject({ intentSpecification: { id: AI_SPEC_ID }, expression: { iri: expect.any(String) } });
      expect(result.requestBody).not.toHaveProperty('description');
    });

    test('a replaceIntent whose body names another specification than its top level is still REQUEST_BODY_INCONSISTENT', async () => {
      const result = await resolveCase(answering(REPLACE_INTENT, aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID)));

      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')).toHaveLength(1);
      expect(signedHolds(result).noOverride).toContain('REQUEST_BODY_INCONSISTENT');
    });

    test('a replaceIntent still gets reasoning', async () => {
      const result = await resolveCase(answering(REPLACE_INTENT, aiRequestBodyWith(BODY_COPY_PATHS.specId, AI_SPEC_ID)));

      expect(result.reasoning).toBeDefined();
    });
  });
});

// ── Issue #430: the authoring of a specification is not checked by SPEC_SERVICE_TYPE_DOMAIN_MISMATCH ────────────────────────────

/** Both catalogue files served: the load balancer's complete row sits beside the surgical slice's, each in its own domain. */
const TWO_ROWS: KbScript = { loadBalancerSpec: true };
const CREATE_SPECIFICATION = { service: 'id-ms', operation: 'createSpecification', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' };
const CREATE_INTENT = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' };

/** The top-level specification of an answer that names the load balancer's complete catalogue row; its service type stays the surgical slice's (aiResolved's). */
const LOAD_BALANCER_ROW = { specId: LB_SPEC_ID, specKey: LB_SPEC_KEY, expressionIri: LB_EXPRESSION_IRI };

/** An Intent body whose three copies agree with that top level, so the domain rule is the only identity rule that can hold the createIntent. */
function intentBodyNamingTheLoadBalancer(): Record<string, unknown> {
  return {
    ...aiRequestBody(),
    intentSpecification: { id: LB_SPEC_ID, specKey: LB_SPEC_KEY },
    expression: { iri: LB_EXPRESSION_IRI, expressionValue: { context: { constraints: { serviceType: AI_SERVICE_TYPE } } } },
  };
}

/** The AI's answer naming `operation` and `requestBody` beside the load balancer's complete row and the surgical slice's service type. */
const answeringWithTheMismatchingTopLevel = (operation: Record<string, unknown>, requestBody: Record<string, unknown>) => ({
  intent: LOCATIONLESS_REQUEST,
  kb: TWO_ROWS,
  answer: aiResolved({ operation, specification: { ...LOAD_BALANCER_ROW }, requestBody }),
});

const SPECIFICATION_AUTHORING: Array<[string, Record<string, unknown>]> = [
  ['replaceDraft', REPLACE_DRAFT],
  ['createSpecification', CREATE_SPECIFICATION],
];

describe('the authoring of a specification is not checked by SPEC_SERVICE_TYPE_DOMAIN_MISMATCH (issue #430)', () => {
  describe('Positive Cases: the same top level through a createIntent, the control that makes the absence below mean something', () => {
    test('the load balancer\'s complete row with the surgical slice\'s service type, through an eligible createIntent: held, once, with no override', async () => {
      const result = await resolveCase(answeringWithTheMismatchingTopLevel(CREATE_INTENT, intentBodyNamingTheLoadBalancer()));

      expect(result).toMatchObject({ resolved: true, operation: { operation: 'createIntent' }, specification: LOAD_BALANCER_ROW, constraints: { serviceType: AI_SERVICE_TYPE } });
      expect(withReason(result, DOMAIN_HOLD)).toHaveLength(1);
      expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([]);
      expect(signedHolds(result).noOverride).toContain(DOMAIN_HOLD);
    });
  });

  describe('Negative Cases: the authoring operations carry no reasoning block and send no Intent body, so the rule does not run', () => {
    test.each(SPECIFICATION_AUTHORING)('%s with that same top level is not held by it, and nothing else of the identity holds either', async (name, operation) => {
      const result = await resolveCase(answeringWithTheMismatchingTopLevel(operation, specDraftBody()));

      // The premise: the answer survived whole, with the top level the control above is held for, and the operation it was given.
      expect(result).toMatchObject({ resolved: true, operation: { operation: name }, specification: LOAD_BALANCER_ROW, constraints: { serviceType: AI_SERVICE_TYPE } });
      expect(result.reasoning).toBeUndefined();
      expect(result.verification).toBeUndefined();
      expect(result.requestBody).toEqual(specDraftBody());
      for (const reason of IDENTITY_HOLDS) expect(withReason(result, reason)).toEqual([]);
      expect(signedHolds(result).withheld).not.toContain(DOMAIN_HOLD);
      expect(signedHolds(result).noOverride).not.toContain(DOMAIN_HOLD);
    });

    test.each(SPECIFICATION_AUTHORING)('%s with the surgical slice\'s row and a service type no domain declares is not held by it either', async (name, operation) => {
      const answer = aiResolved({ operation, constraints: { ...(aiResolved().constraints as object), serviceType: 'quantum-teleport' }, requestBody: specDraftBody() });
      const result = await resolveCase({ intent: LOCATIONLESS_REQUEST, kb: TWO_ROWS, answer });

      expect(result).toMatchObject({ resolved: true, operation: { operation: name }, constraints: { serviceType: 'quantum-teleport' } });
      for (const reason of IDENTITY_HOLDS) expect(reasonsOf(result)).not.toContain(reason);
    });
  });
});

/** Requests the classifier reads as no operation (`unknown`): the merge's OPERATION_DIVERGENCE then offers an override. */
const UNKNOWN_CLASSIFIER_REQUESTS: Array<[string, string, KbScript | undefined]> = [
  ['the deterministic path resolved', 'surgical slice in sydney', undefined],
  ['only the AI resolved, with a location', 'surgical slice', undefined],
  ['only the AI resolved, a request about nothing', 'hello there', undefined],
];
const INVENTED_ID = 'd-ai-999';
/** Requests that type the id after `intent` or `spec`, not `draft`: the classifier reads `unknown` for each (review CR-003 of PR #494). */
const ID_AFTER_ANOTHER_NOUN: Array<[string, string, string, KbScript | undefined]> = [
  ['intent <id>, the deterministic path resolved', 'intent int-5 surgical slice in sydney', 'int-5', undefined],
  ['spec <id>, the deterministic path resolved', 'surgical slice in sydney spec ispec-9', 'ispec-9', undefined],
  ['intent <id>, only the AI resolved', 'surgical slice, intent int-5', 'int-5', undefined],
  ['spec <id>, only the AI resolved, a request about nothing', 'hello there spec ispec-9', 'ispec-9', undefined],
];
const replaceDraftWithId = (id: string) => ({ ...REPLACE_DRAFT, target: { draftId: id } });

describe('an AI-chosen replaceDraft is held without override whatever the classifier reads (review CR-001 of PR #494)', () => {
  describe('Positive Cases: a draft id the request does not type after the word draft', () => {
    test.each(UNKNOWN_CLASSIFIER_REQUESTS)('%s: AI_ONLY_UNCORROBORATED, signed with no override, naming the draft id as the AI\'s', async (_label, intent, kb) => {
      const result = await resolveCase({ intent, kb, answer: aiResolved({ operation: replaceDraftWithId(INVENTED_ID), requestBody: specDraftBody() }) });

      expectHeldWithNoToken(result);
      const [hold, ...rest] = withReason(result, 'AI_ONLY_UNCORROBORATED');
      expect(rest).toEqual([]);
      expect(hold.message).toContain(`The target ${INVENTED_ID} was chosen by the AI and does not appear in your request as an id.`);
      expect(hold.message).toContain('Name the draft you mean and send it again.');
      expect(signedHolds(result).noOverride).toContain('AI_ONLY_UNCORROBORATED');
    });

    test.each(UNKNOWN_CLASSIFIER_REQUESTS)('%s: dispatchIntent refuses the plain call (HOLDS) and the override (HOLD_NOT_OVERRIDABLE)', async (_label, intent, kb) => {
      const result = await resolveCase({ intent, kb, answer: aiResolved({ operation: replaceDraftWithId(INVENTED_ID), requestBody: specDraftBody() }) });

      await expectHoldRefused(result, 'AI_ONLY_UNCORROBORATED', resendInstructionOf('AI_ONLY_UNCORROBORATED'));
    });

    // Review CR-003 of PR #494: the id sits after `intent` or `spec`, a noun the classifier reads an id after for other operations. It is
    // not a draft id the user typed, so it holds the replaceDraft without override as it did on main (the classifier reads `unknown`).
    test.each(ID_AFTER_ANOTHER_NOUN)('%s: the id typed after another noun than `draft` is the AI\'s here: AI_ONLY_UNCORROBORATED, no override', async (_label, intent, id, kb) => {
      const result = await resolveCase({ intent, kb, answer: aiResolved({ operation: replaceDraftWithId(id), requestBody: specDraftBody() }) });

      expectHeldWithNoToken(result);
      const [hold, ...rest] = withReason(result, 'AI_ONLY_UNCORROBORATED');
      expect(rest).toEqual([]);
      expect(hold.message).toContain(`The target ${id} was chosen by the AI and does not appear in your request as an id.`);
      expect(signedHolds(result).noOverride).toContain('AI_ONLY_UNCORROBORATED');
    });

    test.each(ID_AFTER_ANOTHER_NOUN)('%s: dispatchIntent refuses the plain call (HOLDS) and the override (HOLD_NOT_OVERRIDABLE)', async (_label, intent, id, kb) => {
      const result = await resolveCase({ intent, kb, answer: aiResolved({ operation: replaceDraftWithId(id), requestBody: specDraftBody() }) });

      await expectHoldRefused(result, 'AI_ONLY_UNCORROBORATED', resendInstructionOf('AI_ONLY_UNCORROBORATED'));
    });

    test('the id is bounded and masked like every AI text in a hold: a long id is cut', async () => {
      const longId = `d-${'x'.repeat(60)}`;
      const result = await resolveCase({ intent: 'surgical slice in sydney', answer: aiResolved({ operation: replaceDraftWithId(longId), requestBody: specDraftBody() }) });

      expect(withReason(result, 'AI_ONLY_UNCORROBORATED')).toHaveLength(1);
      expect(JSON.stringify(withReason(result, 'AI_ONLY_UNCORROBORATED'))).not.toContain('x'.repeat(61));
    });

    test('the catalogue class decides, not the label: a replaceDraft the AI labelled a read is held the same', async () => {
      const operation = { ...replaceDraftWithId(INVENTED_ID), operationClass: 'read' };
      const result = await resolveCase({ intent: 'surgical slice in sydney', answer: aiResolved({ operation, requestBody: specDraftBody() }) });

      expect(signedHolds(result).noOverride).toContain('AI_ONLY_UNCORROBORATED');
    });
  });

  describe('Negative Cases: what is unchanged', () => {
    test('a draft id the request types after the word draft: the classifier then reads a concrete operation, so it is held without override by OPERATION_DIVERGENCE as on main, and by no hold of this rule', async () => {
      const result = await resolveCase({ intent: `surgical slice in sydney, draft ${INVENTED_ID}`, answer: aiResolved({ operation: replaceDraftWithId(INVENTED_ID), requestBody: specDraftBody() }) });

      expect(reasonsOf(result)).not.toContain('AI_ONLY_UNCORROBORATED');
      expect(signedHolds(result).noOverride).toEqual(['OPERATION_DIVERGENCE']);
    });

    test('a draft id typed after `draft` together with another noun is the user\'s: only the id after `draft` is exempt from the hold', async () => {
      const result = await resolveCase({ intent: `intent int-5 surgical slice in sydney, draft ${INVENTED_ID}`, answer: aiResolved({ operation: replaceDraftWithId(INVENTED_ID), requestBody: specDraftBody() }) });

      expect(reasonsOf(result)).not.toContain('AI_ONLY_UNCORROBORATED');
      expect(signedHolds(result).noOverride).toContain('OPERATION_DIVERGENCE');
    });

    test('a draft id typed after `draft` and refused: the override is HOLD_NOT_OVERRIDABLE as on main', async () => {
      const result = await resolveCase({ intent: `surgical slice in sydney, draft ${INVENTED_ID}`, answer: aiResolved({ operation: replaceDraftWithId(INVENTED_ID), requestBody: specDraftBody() }) });

      expect(await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true })).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE' });
    });

    test.each(ID_AFTER_ANOTHER_NOUN)('%s: a replaceIntent with that id is not held by this rule', async (_label, intent, id) => {
      const operation = { ...REPLACE_INTENT, target: { intentId: id } };
      const result = await resolveCase({ intent, answer: aiResolved({ operation, requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, AI_SPEC_ID) }) });

      expect(reasonsOf(result)).not.toContain('AI_ONLY_UNCORROBORATED');
    });

    test('a replaceIntent with an id the request does not type, on the same texts, is as before: not held by this rule', async () => {
      const operation = { ...REPLACE_INTENT, target: { intentId: INVENTED_ID } };
      const result = await resolveCase({ intent: 'surgical slice in sydney', answer: aiResolved({ operation, requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, AI_SPEC_ID) }) });

      expect(reasonsOf(result)).not.toContain('AI_ONLY_UNCORROBORATED');
    });

    test('no AI provider, or an AI path that failed: no replaceDraft, so no hold of this rule', async () => {
      for (const result of await resolveWithoutAnAiReading('surgical slice in sydney')) expect(reasonsOf(result)).not.toContain('AI_ONLY_UNCORROBORATED');
    });
  });
});

// ── Issue #493: the answer for the authoring of a specification needs no top-level specification or service type ────────────────

const AUTHOR_SPEC_DRAFT = { ...operationOf('id-ms', 'authorSpecDraft', 'draftId') };
const SUBMIT_EXISTING_DRAFT = { ...operationOf('ic-ms', 'submitExistingDraft', 'draftId') };
/** What each authoring operation sends: a specification-draft body, and for authorSpecDraft the activation body the service replaces it with. */
const AUTHORING_WITH_BODY: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
  ['replaceDraft', REPLACE_DRAFT, specDraftBody()],
  ['createSpecification', CREATE_SPECIFICATION, specDraftBody()],
  ['authorSpecDraft', AUTHOR_SPEC_DRAFT, { lifecycleStatus: 'ACTIVE' }],
];
/** The answers that leave out what the check used to require: both objects, and each alone. */
const LEAVING_OUT: Array<[string, Record<string, unknown>]> = [
  ['neither object', { specification: undefined, constraints: undefined }],
  ['no specification', { specification: undefined }],
  ['no constraints', { constraints: undefined }],
];
/** The answers that write an object the check used to refuse, and the field it names: the output schema needs every field of an object that is there. */
const WRITING_INCOMPLETE: Array<[string, Record<string, unknown>, string]> = [
  ['a constraints object with no service type', { constraints: { ...(aiResolved().constraints as object), serviceType: undefined } }, 'serviceType'],
  ['an empty constraints object', { constraints: {} }, 'serviceType'],
  ['a null constraints', { constraints: null }, 'serviceType'],
  ['a specification object with no specId', { specification: { ...(aiResolved().specification as object), specId: undefined } }, 'specId'],
  ['an empty specification object', { specification: {} }, 'specId'],
];
const validate = (overrides: Record<string, unknown>) => validateAIResolvedResult(aiResolved(overrides) as unknown as IntentResolutionResult, silentLogger, 'req-493');
const incompleteFor = (missing: string) => ({
  resolved: false,
  errors: [{ code: 'INTERNAL_ERROR', reason: 'INCOMPLETE_AI_RESPONSE', message: `AI response claimed success but was missing "${missing}".`, httpStatus: 500 }],
});
const outputSchema = z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA);

describe('the answer for the authoring of a specification needs no top-level specification or service type (issue #493)', () => {
  describe('Positive Cases', () => {
    test.each(AUTHORING_WITH_BODY.flatMap(([name, operation, body]) => LEAVING_OUT.map(([leaving, overrides]) => [name, leaving, operation, body, overrides] as const)))(
      '%s with %s: the answer stays resolved and keeps its operation',
      (name, _leaving, operation, body, overrides) => {
        const result = validate({ operation, requestBody: body, ...overrides });

        expect(result).toMatchObject({ resolved: true, operation: { operation: name }, requestBody: body });
        expect(result.errors).toBeUndefined();
      }
    );

    test.each(AUTHORING_WITH_BODY)('%s: through the handler, the answer without a specification gets the decision the same answer with one gets', async (name, operation, body) => {
      for (const intent of [LOCATIONLESS_REQUEST, 'surgical slice in sydney']) {
        // The AI's rewrite of the request is in both answers: compareForVerification reads the final result's specification, so the
        // verdict on the rewrite (interpretedQueryVerified) is one more thing that must not move when the answer leaves it out.
        const interpretedQuery = 'author a specification for a surgical slice';
        const withSpecification = await resolveCase({ intent, answer: aiResolved({ operation, requestBody: body, interpretedQuery }) });
        const without = await resolveCase({ intent, answer: aiResolved({ operation, requestBody: body, interpretedQuery, specification: undefined }) });

        // The premise: the answer was not dropped, and what it leaves out is not in the response.
        expect(without).toMatchObject({ resolved: true, operation: { operation: name } });
        expect(without).not.toHaveProperty('specification');
        expect(without.warnings?.map((warning) => warning.reason)).not.toContain('AI_PATH_FAILED');
        expect(without.requestBody).toEqual(withSpecification.requestBody);
        expect(without.dispatch?.ready).toBe(withSpecification.dispatch?.ready);
        expect(reasonsOf(without)).toEqual(reasonsOf(withSpecification));
        expect(signedHolds(without)).toEqual(signedHolds(withSpecification));
        expect(without.interpretedQuery).toEqual(withSpecification.interpretedQuery);
        expect(without.interpretedQueryVerified).toBe(false);
        expect(without.interpretedQueryVerified).toEqual(withSpecification.interpretedQueryVerified);
      }
    });

    test.each(AUTHORING_WITH_BODY)('%s with neither object: held with no token, and the response still matches the output schema', async (name, operation, body) => {
      const result = await resolveCase({ intent: LOCATIONLESS_REQUEST, answer: aiResolved({ operation, requestBody: body, specification: undefined, constraints: undefined }) });

      expect(result).toMatchObject({ resolved: true, operation: { operation: name } });
      expect(result).not.toHaveProperty('specification');
      expect(result).not.toHaveProperty('constraints');
      expectHeldWithNoToken(result);
      expect(outputSchema.safeParse(result).success).toBe(true);
      // The classifier reads a concrete createIntent here, so the AI's operation diverges from it: no override lifts that hold, and
      // dispatchIntent refuses the override (the same signed holds the ai-stub integration case asserts for this answer).
      expect(signedHolds(result).noOverride).toContain('OPERATION_DIVERGENCE');
      expect(await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true })).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE' });
    });

    test('a replaceDraft with a draft id and neither object is held without override as the same answer with them is (AI_ONLY_UNCORROBORATED), and dispatchIntent refuses the override', async () => {
      const result = await resolveCase({ intent: 'surgical slice in sydney', answer: aiResolved({ operation: replaceDraftWithId(INVENTED_ID), requestBody: specDraftBody(), specification: undefined, constraints: undefined }) });

      expectHeldWithNoToken(result);
      expect(signedHolds(result).noOverride).toContain('AI_ONLY_UNCORROBORATED');
      expect(await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true })).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE' });
    });
  });

  describe('Negative Cases: every other operation still needs both, an object that is written is still checked, and the rest of the check still runs', () => {
    test.each([
      ['createIntent', CREATE_INTENT],
      ['replaceIntent', REPLACE_INTENT],
      ['submitExistingDraft', SUBMIT_EXISTING_DRAFT],
      ['an operation the catalogue does not contain', { ...REPLACE_DRAFT, operation: 'purgeEverything' }],
    ])('%s with neither object is dropped as INCOMPLETE_AI_RESPONSE', (_name, operation) => {
      expect(validate({ operation, specification: undefined, constraints: undefined })).toEqual(incompleteFor('serviceType'));
    });

    test.each([
      ['createIntent', CREATE_INTENT],
      ['replaceIntent', REPLACE_INTENT],
    ])('%s with a service type and no specification is dropped, naming specId', (_name, operation) => {
      expect(validate({ operation, specification: undefined })).toEqual(incompleteFor('specId'));
    });

    test('the operation decides, not the label: a createIntent labelled as the authoring of a specification is still dropped', () => {
      const operation = { ...CREATE_INTENT, operationClass: 'conditional' };

      expect(validate({ operation, specification: undefined, constraints: undefined })).toEqual(incompleteFor('serviceType'));
    });

    test.each(AUTHORING_WITH_BODY.flatMap(([name, operation]) => WRITING_INCOMPLETE.map(([writing, overrides, missing]) => [name, writing, operation, overrides, missing] as const)))(
      '%s with %s is still dropped, naming %s',
      (_name, _writing, operation, overrides, missing) => {
        expect(validate({ operation, ...overrides })).toEqual(incompleteFor(missing));
      }
    );

    test.each(AUTHORING_WITH_BODY)('%s with neither object and a request body level that is not an object is still dropped, naming the level', (_name, operation) => {
      const result = validate({ operation, specification: undefined, constraints: undefined, requestBody: { expression: { expressionValue: 'x' } } });

      expect(result).toEqual({
        resolved: false,
        errors: [{ code: 'INTERNAL_ERROR', reason: 'INCOMPLETE_AI_RESPONSE', message: 'AI response claimed success but "requestBody.expression.expressionValue" was not an object.', httpStatus: 500 }],
      });
    });

    test.each(AUTHORING_WITH_BODY)('%s: an unresolved answer is returned as it was, with or without the two objects', (_name, operation) => {
      const unresolved = validate({ operation, resolved: false, specification: undefined, constraints: undefined });

      expect(unresolved).toMatchObject({ resolved: false });
      expect(unresolved.errors).toBeUndefined();
    });
  });
});
