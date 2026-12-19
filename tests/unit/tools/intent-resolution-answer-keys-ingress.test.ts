/**
 * GitHub issue #327, item 2 (OpenSpec change trim-ai-answer-to-contract, spec `ai-answer-keys`): the AI's answer to
 * resolveIntent keeps only the keys the response contract allows, checked once in validateAIResolvedResult before any path
 * reads it. At the top level that is the output schema's keys the prompt asks the AI to write; on `entityConfidence` it is the
 * three numbers (an AI-written `locationStatus` is left to #304's removal, which logs it).
 *
 * Before, every other key reached the response as written on the five paths that return the AI's object: an unknown key
 * (`foo`, an object under a name the contract does not have), a key the service owns (`renegotiationNeeded`,
 * `renegotiationReason`, `sessionId`, and `verification` since issue #236), and an extra key on `entityConfidence`, which also
 * reached the audit row.
 *
 * Every handler case runs through the real handler from the AI's raw text (the shared answer paths, ai-answer-paths.ts), and
 * "unchanged" is checked against the response to the same answer without the key. The allowed keys, the log line's name and
 * its cap of 10 are written out here, not read from the production code, so a change to them has to change this file too.
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { auditResolution } from '../../../src/db/audit-repository.js';
import {
  AI_DOMAIN_CANDIDATES_REMOVED,
  HELD_AI_GUIDANCE,
  RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA,
  handleResolveIntentTool,
  validateAIResolvedResult,
  type IntentResolutionResult,
} from '../../../src/tools/intent-resolution.js';
import { installKb, nlpMsAnswering, silentLogger } from './helpers/reasoning-summary-harness.js';
import { M4_PATHS, aiOperation, callsOf, expectSchemaValid } from './helpers/operation-candidates-harness.js';
import {
  AMBIGUITY_MERGES, ONE_SERVICE_INTENT, OTHER_PATHS, comparable, infoCalls, resolveAnswer, type AnswerFields, type AnswerPath,
} from './helpers/ai-answer-paths.js';

const ALL_PATHS = [...OTHER_PATHS, ...AMBIGUITY_MERGES];
const [AGREE, AI_ONLY] = OTHER_PATHS;
const KEYS_LOG = 'AI answer keys removed';

/** The output schema's keys the prompt asks the AI to write (design D4). */
const ALLOWED_KEYS = [
  'resolved', 'refinementNeeded', 'ambiguous', 'candidates', 'guidance', 'operation', 'confidence', 'entityConfidence',
  'requestBody', 'specification', 'constraints', 'targets', 'draftDetectedInNLP', 'warnings', 'errors', 'interpretedQuery',
];
/** The output schema's other keys: the service writes them, so the AI's are removed. */
const SERVICE_KEYS = [
  'dispatch', 'operationCandidates', 'renegotiationNeeded', 'renegotiationReason', 'originalQuery', 'interpretedQueryVerified',
  'reasoning', 'verification', 'sessionId', 'requestId',
];

const CANARY = 'AI-KEY-CANARY-327';
const HONEST_ENTITY = { location: 1, serviceType: 1, spec: 1 };

const keysLogCalls = (): unknown[][] => infoCalls(KEYS_LOG);
const auditText = (): string => JSON.stringify(callsOf(auditResolution));
const loggedText = (): string =>
  (['debug', 'info', 'warn', 'error', 'fatal'] as const).flatMap((level) => callsOf(silentLogger[level]).map((call) => JSON.stringify(call))).join('\n');

/** One of #271's operation paths (M4_PATHS) with a fixed answer, as an answer path. */
const operationPath = (path: (typeof M4_PATHS)[number], answer: AnswerFields): AnswerPath =>
  ({ name: path.name, intent: ONE_SERVICE_INTENT, kb: path.kb, answer: (fields) => ({ ...answer, ...fields }) });

/** The response to the answer with `fields`, and the response to the same answer without them, run first. */
async function withAndWithout(path: AnswerPath, fields: AnswerFields, base: AnswerFields = {}) {
  const without = await resolveAnswer(path, base);
  vi.clearAllMocks();
  const result = await resolveAnswer(path, { ...base, ...fields });
  return { result, without };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('a top-level key the response contract does not allow never reaches the caller (issue #327, design D4)', () => {
  describe('Negative Cases: an unknown key', () => {
    const unknownKeys: Array<[string, unknown]> = [
      ['foo', CANARY],
      // An object under a name the contract does not have. (`verification` is a service key since #236: see the owned keys.)
      ['verifiedBy', { status: 'VERIFIED', note: CANARY }],
    ];
    const cases = ALL_PATHS.flatMap((path) => unknownKeys.map(([key, value]) => [path.name, key, path, value] as const));

    test.each(cases)('%s, %s: absent from the response and the audit row, and the response is the one without it', async (_path, key, path, value) => {
      const { result, without } = await withAndWithout(path, { [key]: value });

      expectSchemaValid(result);
      expect(result).not.toHaveProperty(key);
      expect(JSON.stringify(result)).not.toContain(CANARY);
      expect(auditText()).not.toContain(CANARY);
      expect(comparable(result)).toEqual(comparable(without));
    });
  });

  describe('Negative Cases: a key the service owns, written by the AI', () => {
    const ownedKeys: Array<[string, unknown]> = [
      ['renegotiationNeeded', true],
      ['renegotiationReason', CANARY],
      ['sessionId', CANARY],
      ['requestId', CANARY],
      ['dispatch', { ready: true, confirmationToken: CANARY }],
      // #236: the service computes its own after the merge, so the response carries the service's (or none), never this one.
      ['verification', { overall: 'verified', operation: 'verified', serviceType: 'verified', location: 'verified', specification: 'verified', note: CANARY }],
    ];
    const cases = ALL_PATHS.flatMap((path) => ownedKeys.map(([key, value]) => [path.name, key, path, value] as const));

    test.each(cases)('%s, %s: the response, its dispatch decision included, is the one without it', async (_path, key, path, value) => {
      const { result, without } = await withAndWithout(path, { [key]: value });

      expectSchemaValid(result);
      expect(JSON.stringify(result)).not.toContain(CANARY);
      expect(result.dispatch?.ready).toBe(without.dispatch?.ready);
      expect(comparable(result)).toEqual(comparable(without));
    });
  });

  test('an AI-written verification is replaced by the service\'s, computed from the paths (issue #236)', async () => {
    const forged = { overall: 'verified', operation: 'verified', serviceType: 'verified', location: 'verified', specification: 'verified', note: CANARY };
    // Another specification than the deterministic one: the service's verification contradicts the AI's forged `verified`.
    const otherSpec = { specId: 'ispec-other-236', specKey: 'other-spec', expressionIri: 'https://example.com/other' };
    const { result, without } = await withAndWithout(AGREE, { verification: forged }, { specification: otherSpec });

    expect(without.verification).toMatchObject({ overall: 'contradicted', specification: 'contradicted' });
    expect(result.verification).toEqual(without.verification);
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(auditText()).not.toContain(CANARY);
  });

  test('the log line names the key and its type, never the value', async () => {
    await resolveAnswer(AI_ONLY, { foo: CANARY, renegotiationNeeded: true });

    expect(keysLogCalls()).toEqual([[KEYS_LOG, {
      requestId: 'req-reasoning-summary',
      keys: [{ key: 'foo', receivedType: 'string' }, { key: 'renegotiationNeeded', receivedType: 'boolean' }],
      keysRemoved: 2,
    }]]);
    expect(loggedText()).not.toContain(CANARY);
  });
});

describe('a key the service writes after ingress survives (design D4)', () => {
  test('on the agree path: dispatch with its token, reasoning, requestId and the deterministic grounding status', async () => {
    const result = await resolveAnswer(AGREE, { foo: CANARY });

    expect(result.dispatch).toMatchObject({ ready: true, confirmationToken: expect.any(String) });
    expect(result.reasoning).toBeDefined();
    expect(result.requestId).toBe('req-reasoning-summary');
    expect(result.entityConfidence).toEqual({ ...HONEST_ENTITY, locationStatus: 'grounded' });
  });

  test('the caller\'s sessionId wins over the AI\'s', async () => {
    installKb({});
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    const answer = nlpMsAnswering({ ...(AGREE.answer({}) as Record<string, unknown>), sessionId: CANARY });
    const response = await handleResolveIntentTool({ intent: ONE_SERVICE_INTENT, sessionId: 'caller-session' }, answer, silentLogger, 'req-session');
    const result = JSON.parse((response as unknown as { content: Array<{ text: string }> }).content[0].text) as IntentResolutionResult;

    expect(result.sessionId).toBe('caller-session');
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  // A submitExistingDraft with no draft id, on each of #271's paths that keep the AI's operation: the service asks for the id.
  test.each(M4_PATHS)('the service\'s renegotiation reason, not the AI\'s: $name', async (path) => {
    const answer = { ...path.answer(null), operation: aiOperation('submitExistingDraft', null), renegotiationNeeded: false, renegotiationReason: CANARY };
    const result = await resolveAnswer(operationPath(path, answer), {});

    expect(result).toMatchObject({ renegotiationNeeded: true, renegotiationReason: 'TARGET_DRAFT_REQUIRED', dispatch: { ready: false } });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test.each(M4_PATHS)('the service\'s operationCandidates, not the AI\'s: $name', async (path) => {
    const candidates = [{ operation: 'createIntent', confidence: 0.5 }, { operation: 'submitExistingDraft', confidence: 0.5 }];
    const answer = { ...path.answer(candidates), operationCandidates: [{ operation: 'deleteIntent', confidence: 0.9, reason: CANARY }] };
    const result = await resolveAnswer(operationPath(path, answer), {});

    expect(result.operationCandidates).toEqual(candidates);
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });
});

describe('entityConfidence keeps its three numbers (issue #327, design D5)', () => {
  describe('Negative Cases: an extra key', () => {
    test.each(ALL_PATHS.map((path) => [path.name, path] as const))(
      '%s: absent from the response and the audit row, and the response is the one without it', async (_path, path) => {
        const { result, without } = await withAndWithout(path, { entityConfidence: { ...HONEST_ENTITY, note: CANARY } }, { entityConfidence: HONEST_ENTITY });

        expectSchemaValid(result);
        expect(JSON.stringify(result)).not.toContain(CANARY);
        expect(auditText()).not.toContain(CANARY);
        expect(comparable(result)).toEqual(comparable(without));
        expect(keysLogCalls()).toEqual([[KEYS_LOG, { requestId: 'req-reasoning-summary', keys: [{ key: 'entityConfidence.note', receivedType: 'string' }], keysRemoved: 1 }]]);
      }
    );

    test('a number #313 repairs and an extra key on the same object: the repaired object without the key', async () => {
      const result = await resolveAnswer(AGREE, { entityConfidence: { ...HONEST_ENTITY, location: 'high', note: { nested: CANARY } } });

      expect(result.entityConfidence).toEqual({ ...HONEST_ENTITY, locationStatus: 'grounded' });
      expect(auditText()).not.toContain(CANARY);
      expect(keysLogCalls()).toEqual([[KEYS_LOG, { requestId: 'req-reasoning-summary', keys: [{ key: 'entityConfidence.note', receivedType: 'object' }], keysRemoved: 1 }]]);
    });
  });

  describe('Positive Cases: locationStatus is left to #304', () => {
    test.each([AGREE, AI_ONLY].map((path) => [path.name, path] as const))('%s: #304 removes it with its own line, and this check logs nothing', async (_path, path) => {
      const { result, without } = await withAndWithout(path, { entityConfidence: { ...HONEST_ENTITY, locationStatus: 'grounded' } }, { entityConfidence: HONEST_ENTITY });

      expect(comparable(result)).toEqual(comparable(without));
      expect(infoCalls('AI locationStatus removed')).toHaveLength(1);
      expect(keysLogCalls()).toEqual([]);
    });
  });
});

describe('an honest answer is unchanged (positive)', () => {
  test.each(ALL_PATHS.map((path) => [path.name, path] as const))('%s: no line about removed keys', async (_path, path) => {
    await resolveAnswer(path, {});

    expect(keysLogCalls()).toEqual([]);
  });

  test('an answer with every allowed key is the same object, with no line about removed keys', () => {
    const answer = {
      resolved: false,
      refinementNeeded: true,
      ambiguous: true,
      candidates: [{ domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1 }],
      guidance: 'Please say which service you need.',
      operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.9, reason: 'defined' },
      confidence: 0.5,
      entityConfidence: { location: 1, serviceType: 0.5, spec: 1 },
      requestBody: { submit: true },
      specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec', expressionIri: 'https://example.com/surgical' },
      constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      targets: { maxLatencyMs: 5 },
      draftDetectedInNLP: false,
      warnings: [{ code: 'VALIDATION_WARNING', reason: 'AI_SEMANTICALLY_REASONED', message: 'AI semantically reasoned \'surgicle\' to \'surgical\'.', httpStatus: 200 }],
      errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'The specification identity is incomplete.', httpStatus: 422 }],
      interpretedQuery: 'create a surgical slice in Sydney',
    };
    expect(Object.keys(answer).sort()).toEqual([...ALLOWED_KEYS].sort());

    const result = validateAIResolvedResult(answer as unknown as IntentResolutionResult, silentLogger, 'req-direct');

    expect(result).toBe(answer);
    expect(keysLogCalls()).toEqual([]);
  });
});

describe('the allowed keys are the output schema\'s keys the prompt asks the AI to write (design D4)', () => {
  const schemaKeys = Object.keys(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA);
  const prompt = readFileSync(new URL('../../../prompts/intent-resolution.md', import.meta.url), 'utf8');

  test('every schema key is either allowed or the service\'s, and every allowed key is a schema key', () => {
    expect([...ALLOWED_KEYS, ...SERVICE_KEYS].sort()).toEqual([...schemaKeys].sort());
  });

  test.each(ALLOWED_KEYS)('the prompt asks the AI to write `%s`', (key) => {
    expect(prompt).toMatch(new RegExp(`["\`]${key}["\`]`));
  });

  test.each(SERVICE_KEYS)('an AI-written `%s` is removed', (key) => {
    const result = validateAIResolvedResult({ resolved: false, [key]: { from: 'the AI' } } as unknown as IntentResolutionResult, silentLogger, 'req-direct');

    expect(result).not.toHaveProperty(key);
  });
});

describe('the trim itself (design D4, D6)', () => {
  test('the input is never written: the trimmed answer is a copy', () => {
    const answer = { resolved: false, foo: CANARY, entityConfidence: { ...HONEST_ENTITY, note: CANARY } };
    const before = JSON.stringify(answer);

    const result = validateAIResolvedResult(answer as unknown as IntentResolutionResult, silentLogger, 'req-direct');

    expect(JSON.stringify(answer)).toBe(before);
    expect(result).toEqual({ resolved: false, entityConfidence: HONEST_ENTITY });
  });

  test('the service\'s symbol slots survive: the held AI guidance and the removed-candidates record', () => {
    const answer = { resolved: false, guidance: 'Please say more.', candidates: 'not a list', foo: CANARY };

    const result = validateAIResolvedResult(answer as unknown as IntentResolutionResult, silentLogger, 'req-direct');

    expect(result[HELD_AI_GUIDANCE]).toBe('Please say more.');
    expect(result[AI_DOMAIN_CANDIDATES_REMOVED]).toEqual({ receivedType: 'string' });
    expect(result).not.toHaveProperty('foo');
  });

  test('a `__proto__` key is removed as an own key and sets no prototype', () => {
    const answer = JSON.parse('{"resolved":false,"__proto__":{"polluted":true}}') as IntentResolutionResult;

    const result = validateAIResolvedResult(answer, silentLogger, 'req-direct');

    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(false);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect((result as unknown as Record<string, unknown>).polluted).toBeUndefined();
    expect(keysLogCalls()).toEqual([[KEYS_LOG, { requestId: 'req-direct', keys: [{ key: '__proto__', receivedType: 'object' }], keysRemoved: 1 }]]);
  });

  test('a long or credential-shaped key name is bounded in the log, on entityConfidence too', () => {
    const longKey = `KEYCANARY-${'z'.repeat(5000)}`;
    const credentialKey = 'Authorization: Bearer sk-live-KEYCRED123 password=hunter2KEYCRED';
    const answer = { resolved: false, [longKey]: 1, [credentialKey]: 2, entityConfidence: { ...HONEST_ENTITY, [longKey]: 3, [credentialKey]: 4 } };

    const result = validateAIResolvedResult(answer as unknown as IntentResolutionResult, silentLogger, 'req-direct');

    expect(result).toEqual({ resolved: false, entityConfidence: HONEST_ENTITY });
    const [[, fields]] = keysLogCalls() as Array<[string, { keys: Array<{ key: string }>; keysRemoved: number }]>;
    expect(fields.keysRemoved).toBe(4);
    // The whole logged name, the service's `entityConfidence.` prefix included, is at most the AI identifier bound (CR-001).
    for (const { key } of fields.keys) expect(key.length).toBeLessThanOrEqual(64);
    expect(fields.keys.filter(({ key }) => key.startsWith('entityConfidence.'))).toHaveLength(2);
    expect(loggedText()).not.toContain('KEYCRED');
    expect(loggedText()).not.toContain('z'.repeat(100));
  });

  test('hundreds of extra keys: one line, at most 10 names, and the total count', () => {
    const answer = Object.fromEntries([['resolved', false], ...Array.from({ length: 300 }, (_, index) => [`extra-${index}`, index])]);

    const result = validateAIResolvedResult(answer as unknown as IntentResolutionResult, silentLogger, 'req-direct');

    expect(result).toEqual({ resolved: false });
    const calls = keysLogCalls() as Array<[string, { keys: unknown[]; keysRemoved: number }]>;
    expect(calls).toHaveLength(1);
    expect(calls[0][1].keys).toHaveLength(10);
    expect(calls[0][1].keysRemoved).toBe(300);
  });

  test('an answer with no key to remove is the same object, with no line', () => {
    const answer = { resolved: false, entityConfidence: HONEST_ENTITY };

    expect(validateAIResolvedResult(answer as unknown as IntentResolutionResult, silentLogger, 'req-direct')).toBe(answer);
    expect(keysLogCalls()).toEqual([]);
  });
});
