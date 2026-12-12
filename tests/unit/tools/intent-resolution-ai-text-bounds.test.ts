/**
 * OpenSpec change bound-ai-text-in-resolve-intent (issue #239, channels 1, 3, 4 and 5), specs `bounded-ai-text` and
 * `ai-error-entry-shape`.
 *
 * resolveIntent carried text written by the AI model or by the AI provider to the caller and to the logs with no
 * length bound and no content check. This file pins what each channel does with such text now, handler-level
 * (`handleResolveIntentTool` with a mocked tool loop, the setup of intent-resolution-ai-warning-sanitization.test.ts)
 * and, where the site is a pure function of its arguments, through the exported merge or sanitiser:
 *
 *   Channel 1  a kept AI warnings[] / errors[] entry: `message` bounded to 500 characters (one line, credential-shaped
 *              content redacted), `reason` and `code` capped at 64 characters by length alone (hazard A), and the
 *              same array and entry objects back when nothing changed (hazard B).
 *   Channel 3  the "malformed entries" log carries a field name, a count and a per-entry shape, never a value
 *              (hazard C: it must not hold both a `reason` and a `dropped` key).
 *   Channel 4  the AI_PATH_FAILED message keeps the provider's text, bounded (hazard D: CI's rerun check greps the
 *              log for `Error during investigation`, so the prefix must survive); the Error handed to the logger is
 *              rebuilt with a bounded message; the `aiReasons` log field names only reasons the service knows; and the
 *              retry wrapper's own warn lines (src/core/tool-loop-retry.ts, design D4d) carry the provider text bounded, so
 *              no logged value at all holds an over-long provider text.
 *   Channel 5  the DOMAIN_AMBIGUITY_DIVERGENCE message names at most five services, each bounded to 64 characters.
 *
 * Every scenario here has a positive test (the signal still reaches the caller or the log, bounded) and a negative
 * one (an over-long or hostile string cannot pass through unbounded). The numbers (500, 64, 10, 5) are written out in
 * this file on purpose: a test that read the production constant for its own expectation could not catch a change to
 * it. No integration test accompanies this change (design D8: there is no AI stub in the tree, issue #241).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { NlpMs } from '../../../src/core/index.js';
import type { AgenticResult, ToolLoopConfig } from '../../../src/core/ai-provider.interface.js';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';
import {
  mergeAIandRegexResults,
  validateAIResolvedResult,
  type IntentResolutionResult,
  type ResolutionError,
} from '../../../src/tools/intent-resolution.js';
import { aiResolved, installKb, nlpMsAnswering, nlpMsFailing, nlpMsRejecting, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';

const TEXT_BOUND = 500;
const IDENTIFIER_BOUND = 64;
const MAX_SHAPES = 10;
const MAX_NAMED_SERVICES = 5;
const MARKER = '...(truncated)';
const CANARY = 'CANARY-239';

const SYDNEY = 'create surgical slice in Sydney';
/**
 * An AI-only write with an empty location: with the deterministic path empty, only the provenance backstop gates it (an empty
 * location turns LOCATION_NOT_GROUNDED off). An AI claim of a grounded status did the same until issue #304, which removes it.
 */
const EMPTY_LOCATION = { constraints: { ...(aiResolved().constraints as object), locationId: '' } };

// ── Fixtures ──────────────────────────────────────────────────────────────────

const entry = (reason: string, message = 'a message', code = 'VALIDATION_WARNING', httpStatus = 200): ResolutionError => ({ code, reason, message, httpStatus });

/** Eight reasoned terms in one message, the realistic size the prompt asks for (prompts/intent-resolution.md:245): 267 characters. */
const EIGHT_PAIR_MESSAGE =
  "AI semantically reasoned 'laodbanse' to 'load balancer', 'survicel' to 'surgical', 'slcie' to 'slice', 'sydny' to 'Sydney', " +
  "'critcal' to 'critical', 'gold sevice' to 'gold service', 'redundnat' to 'redundant', 'fibre linc' to 'fibre link'. No other terms were edited.";

const TAIL = 'BEYOND-THE-BOUND-239';
/** `total` characters of multi-line text that end with a sentinel no bound can keep. */
const hostileText = (total = 5000): string => 'line of AI text\n'.repeat(Math.ceil(total / 16)).slice(0, total - TAIL.length) + TAIL;

const LOGGER_METHODS = ['debug', 'info', 'warn', 'error', 'fatal'] as const;
const loggedCalls = (): unknown[][] => LOGGER_METHODS.flatMap((method) => vi.mocked(silentLogger[method]).mock.calls as unknown[][]);
/** Every argument of one logged call as text. An Error's own properties are not enumerable, so its name, message and stack are written out. */
const serialise = (args: unknown[]): string =>
  JSON.stringify(args, (_key, value) => (value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value));
const allLogged = (calls: unknown[][] = loggedCalls()): string => calls.map(serialise).join('\n');
const metaOf = (call: unknown[] | undefined): Record<string, unknown> => ((call ?? []).find((arg) => typeof arg === 'object' && arg !== null && !(arg instanceof Error)) ?? {}) as Record<string, unknown>;
const callsStartingWith = (prefix: string): unknown[][] => loggedCalls().filter(([message]) => typeof message === 'string' && message.startsWith(prefix));
const malformedCalls = (field?: string): unknown[][] =>
  callsStartingWith('AI produced malformed').filter(([message]) => field === undefined || (message as string).includes(`malformed ${field} entries`));
/** The drop-log filter of intent-resolution-service-owned-warning-reasons.test.ts (dropLogs): metadata that holds both a `reason` and a `dropped`. */
const dropLogs = (): Array<Record<string, unknown>> =>
  loggedCalls().map(([, meta]) => meta as Record<string, unknown> | undefined).filter((meta): meta is Record<string, unknown> => !!meta && 'reason' in meta && 'dropped' in meta);

/** The text between the parentheses of an AI_PATH_FAILED message, and the fixed text around it. */
const AI_PATH_FAILED_FORMAT = /^AI resolution failed \(([\s\S]*)\); this result is from the deterministic path only\.$/;
const aiPathFailed = (result: IntentResolutionResult): ResolutionError | undefined => (result.warnings ?? []).find((warning) => warning.reason === 'AI_PATH_FAILED');
const providerTextOf = (result: IntentResolutionResult): string => {
  const warning = aiPathFailed(result);
  expect(warning, 'an AI_PATH_FAILED warning').toBeDefined();
  const match = AI_PATH_FAILED_FORMAT.exec(warning!.message);
  expect(match, `the AI_PATH_FAILED message has the fixed shape: ${warning!.message.slice(0, 120)}`).not.toBeNull();
  return match![1];
};

function nlpMsRejectingWith(rejection: unknown): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => {
    throw rejection;
  });
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

/** The same unchecked runtime shape the AI's JSON has (parseAIResponse never validates it), as in intent-resolution-ai-warning-sanitization.test.ts. */
function baseAiResult(overrides: Record<string, unknown> = {}): IntentResolutionResult {
  return {
    resolved: true,
    confidence: 0.95,
    // All three numbers: an empty entityConfidence fails the output schema and is removed at ingress (issue #313).
    entityConfidence: { location: 0.95, serviceType: 0.95, spec: 0.95 },
    operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 0.95, reason: 'inferred', target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } },
    ...overrides,
  } as unknown as IntentResolutionResult;
}

/** Both paths fail: the deterministic path finds the config but no spec (SPEC_NOT_FOUND), as in intent-resolution-ai-warning-sanitization.test.ts. */
function mockConfigOnlyKb(): void {
  const config = JSON.stringify({
    resolutionConfig: {
      defaults: { serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
      entityAliases: { locations: { 'Sydney DC': 'AU-NSW-SYD-DC-001' }, serviceTypes: { 'load balancer': 'load-balancing' } },
    },
  });
  const configChunk = { id: 'lb-0', content: config, score: 1, matchType: 'keyword' as const, uri: 'https://x/load-balancer/resolution-config.md', metadata: {}, chunkIndex: 0, totalChunks: 1 };
  const found = { success: true, chunks: [configChunk], totalMatches: 1 };
  const empty = { success: true, chunks: [], totalMatches: 0 };
  vi.mocked(searchKnowledgeBase).mockReset();
  vi.mocked(searchKnowledgeBase)
    .mockResolvedValueOnce(found as never)
    .mockResolvedValueOnce(empty as never)
    .mockResolvedValueOnce(empty as never)
    .mockResolvedValueOnce(found as never);
}
async function resolveBothFailing(aiErrors: unknown[]): Promise<IntentResolutionResult> {
  mockConfigOnlyKb();
  return resolve('create load balancer in Sydney DC', nlpMsAnswering({ resolved: false, errors: aiErrors }));
}

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

// ═══ Channel 1: kept AI warnings[] / errors[] entries ═════════════════════════

describe('channel 1: a kept AI warning or error has bounded text and keeps its signal', () => {
  describe('Positive Cases', () => {
    // bounded-ai-text: "A legitimate semantic-reasoning warning still reaches the caller".
    test('a 267-character eight-pair AI_SEMANTICALLY_REASONED warning reaches the caller whole', async () => {
      expect(EIGHT_PAIR_MESSAGE).toHaveLength(267);
      const warning = entry('AI_SEMANTICALLY_REASONED', EIGHT_PAIR_MESSAGE);

      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [warning] })));

      expect(result.warnings).toEqual([warning]);
      expect(result.dispatch?.ready).toBe(true);
    });

    test('the same warning handed to the sanitiser comes back as the same entry object (no copy when nothing is cut)', () => {
      const warning = entry('AI_SEMANTICALLY_REASONED', EIGHT_PAIR_MESSAGE);
      const warnings = [warning];

      const result = validateAIResolvedResult(baseAiResult({ warnings }), silentLogger, 'req-267');

      expect(result.warnings).toBe(warnings);
      expect(result.warnings?.[0]).toBe(warning);
    });

    // ai-error-entry-shape: "A canonical warning within the bounds is returned untouched".
    test('a canonical warning within the bounds is returned untouched', () => {
      const warning = entry('AI_SEMANTICALLY_REASONED', "AI semantically reasoned 'laodbanse' to 'load balancer'.");
      const input = baseAiResult({ warnings: [warning] });

      const result = validateAIResolvedResult(input, silentLogger, 'req-canonical');

      expect(result.warnings?.[0]).toBe(warning);
    });

    test('an AI warning of 80 characters and no provider failure leaves the rest of the result as it was (nothing else in the contract changes)', async () => {
      const strip = (result: IntentResolutionResult) => {
        const { dispatch, warnings, ...rest } = result;
        void warnings;
        return { rest, ready: dispatch?.ready };
      };
      const eighty = entry('AI_SEMANTICALLY_REASONED', "AI semantically reasoned 'laodbanse' to 'load balancer' as the closest term.".padEnd(80, '.'));
      expect(eighty.message).toHaveLength(80);

      const baseline = await resolve(SYDNEY, nlpMsAnswering(aiResolved()));
      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [eighty] })));

      expect(result.warnings).toEqual([eighty]);
      expect(strip(result)).toEqual(strip(baseline));
    });

    test('httpStatus, code and the set of kept entries do not change when a message is cut', async () => {
      const first = entry('AI_SEMANTICALLY_REASONED', hostileText(), 'VALIDATION_WARNING', 200);
      const second = entry('CUSTOM_AI_NOTE', 'short note', 'KB_HYGIENE', 207);

      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [first, second] })));

      expect(result.warnings).toHaveLength(2);
      expect(result.warnings?.[0]).toMatchObject({ code: 'VALIDATION_WARNING', reason: 'AI_SEMANTICALLY_REASONED', httpStatus: 200 });
      expect(result.warnings?.[1]).toEqual(second);
    });
  });

  describe('Negative Cases: over-long and hostile text cannot pass through unbounded', () => {
    // bounded-ai-text: "An over-long AI warning message is bounded".
    test('a 5000-character multi-line AI warning message comes back as one line of at most 500 characters ending with the marker', async () => {
      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [entry('AI_SEMANTICALLY_REASONED', hostileText())] })));

      expect(result.warnings).toHaveLength(1);
      const [warning] = result.warnings ?? [];
      expect(warning.reason).toBe('AI_SEMANTICALLY_REASONED');
      expect(warning.message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(warning.message).not.toMatch(/[\r\n\t]/);
      expect(warning.message.endsWith(MARKER)).toBe(true);
      expect(JSON.stringify(result)).not.toContain(TAIL);
    });

    // bounded-ai-text: "An over-long AI reason and code are capped".
    test('a 5000-character reason and code come back at most 64 characters, cut and not rewritten', async () => {
      const reason = `R${'r'.repeat(4999)}`;
      const code = `C${'c'.repeat(4999)}`;

      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [{ code, reason, message: 'short', httpStatus: 200 }] })));

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings?.[0].reason).toBe(reason.slice(0, IDENTIFIER_BOUND));
      expect(result.warnings?.[0].code).toBe(code.slice(0, IDENTIFIER_BOUND));
      expect(result.warnings?.[0].message).toBe('short');
      expect(JSON.stringify(result)).not.toContain('r'.repeat(IDENTIFIER_BOUND + 1));
    });

    // bounded-ai-text: "AI errors are bounded the same way".
    test('both paths fail: an AI errors[] entry with a 5000-character message comes back at most 500 characters, the rest of the entry as written', async () => {
      const result = await resolveBothFailing([entry('CONFIDENCE_TOO_LOW', hostileText(), 'VALIDATION_FAILED', 422)]);

      expect(result.resolved).toBe(false);
      const kept = (result.errors ?? []).filter((error) => error.reason === 'CONFIDENCE_TOO_LOW');
      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatchObject({ code: 'VALIDATION_FAILED', httpStatus: 422 });
      expect(kept[0].message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(kept[0].message.endsWith(MARKER)).toBe(true);
      expect(JSON.stringify(result)).not.toContain(TAIL);
    });

    test('both paths fail: a 5000-character AI error reason and code are capped at 64 as well', async () => {
      const result = await resolveBothFailing([{ code: 'C'.repeat(5000), reason: 'R'.repeat(5000), message: 'short', httpStatus: 422 }]);

      const kept = (result.errors ?? []).filter((error) => error.message === 'short');
      expect(kept).toHaveLength(1);
      expect(kept[0].reason).toBe('R'.repeat(IDENTIFIER_BOUND));
      expect(kept[0].code).toBe('C'.repeat(IDENTIFIER_BOUND));
    });

    // bounded-ai-text: "A credential-shaped value in text is redacted".
    test('an AI warning message that echoes a credential is redacted', async () => {
      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [entry('AI_SEMANTICALLY_REASONED', 'The tool result said Authorization: Bearer abc123 for the call.')] })));

      expect(JSON.stringify(result)).not.toContain('abc123');
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings?.[0].message).toContain('***');
    });

    test('a message within the bound that has a newline and a double space is returned as one line', () => {
      const result = validateAIResolvedResult(baseAiResult({ warnings: [entry('AI_SEMANTICALLY_REASONED', 'first line\n  second   line')] }), silentLogger, 'req-newline');

      expect(result.warnings?.[0].message).toBe('first line second line');
    });

    test('a message that is not a string is not an entry at all: it is dropped by the shape check, not bounded', () => {
      const result = validateAIResolvedResult(baseAiResult({ warnings: [{ code: 'VALIDATION_WARNING', reason: 'X', message: { nested: hostileText() }, httpStatus: 200 }] }), silentLogger, 'req-object-message');

      expect(result.warnings).toBeUndefined();
    });
  });

  // ── Hazard A: a bound never turns an AI reason into a reason the service owns ───
  describe('hazard A: a lookalike reason stays the AI\'s own text, whatever the bound does', () => {
    // bounded-ai-text: "A reason with surrounding whitespace stays inert" (and the existing pin at
    // intent-resolution-service-owned-warning-reasons.test.ts:548-555).
    test('"LOCATION_NOT_GROUNDED " (trailing space) reaches the result exactly, and the result is still dispatch-ready', async () => {
      const lookalike = entry('LOCATION_NOT_GROUNDED ', 'AI note');

      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [lookalike] })));

      expect(result.warnings).toEqual([lookalike]);
      expect(result.warnings?.[0].reason).toBe('LOCATION_NOT_GROUNDED ');
      expect(result.dispatch?.ready).toBe(true);
      expect(typeof result.dispatch?.confirmationToken).toBe('string');
    });

    test('a lookalike with a message that is cut keeps its exact reason and still gates nothing', async () => {
      const lookalike = entry('LOCATION_NOT_GROUNDED ', hostileText());

      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [lookalike] })));

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings?.[0].reason).toBe('LOCATION_NOT_GROUNDED ');
      expect(result.warnings?.[0].message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(result.dispatch?.ready).toBe(true);
    });

    // bounded-ai-text: "A lookalike does not suppress the service's own warning".
    test('" AI_ONLY_UNCORROBORATED" (leading space) on an AI-only write leaves the service\'s own AI_ONLY_UNCORROBORATED warning in place and withholds dispatch', async () => {
      installKb({ emptyPasses: 99 });
      const lookalike = entry(' AI_ONLY_UNCORROBORATED', 'AI note');

      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ ...EMPTY_LOCATION, warnings: [lookalike] })));

      const own = (result.warnings ?? []).filter((warning) => warning.reason === 'AI_ONLY_UNCORROBORATED');
      expect(own).toHaveLength(1);
      expect(own[0].message).toContain('resolved by the AI path alone');
      expect(result.warnings).toContainEqual(lookalike);
      expect(result.dispatch?.ready).toBe(false);
      expect(result.dispatch?.confirmationToken).toBeUndefined();
    });

    // bounded-ai-text: "A long reason that starts with a service-owned name is not equal to it".
    test('AI_ONLY_UNCORROBORATED followed by 200 spaces comes back as 64 characters, is not that reason, and the service still adds its own', async () => {
      installKb({ emptyPasses: 99 });
      const padded = `AI_ONLY_UNCORROBORATED${' '.repeat(200)}`;

      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ ...EMPTY_LOCATION, warnings: [entry(padded, 'AI note')] })));

      const aiEntry = (result.warnings ?? []).find((warning) => warning.message === 'AI note');
      expect(aiEntry?.reason).toHaveLength(IDENTIFIER_BOUND);
      expect(aiEntry?.reason).not.toBe('AI_ONLY_UNCORROBORATED');
      expect(aiEntry?.reason).toBe(padded.slice(0, IDENTIFIER_BOUND));
      const own = (result.warnings ?? []).filter((warning) => warning.reason === 'AI_ONLY_UNCORROBORATED');
      expect(own).toHaveLength(1);
      expect(own[0].message).toContain('resolved by the AI path alone');
    });

    test('the same padded reason on a result the service does not gate gates nothing', async () => {
      const padded = `AI_ONLY_UNCORROBORATED${' '.repeat(200)}`;

      const result = await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [entry(padded, 'AI note')] })));

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings?.[0].reason).toHaveLength(IDENTIFIER_BOUND);
      expect(result.dispatch?.ready).toBe(true);
    });

    test('a reason that is only whitespace around a service-owned name is never trimmed into it, at the sanitiser', () => {
      for (const reason of [' AI_ONLY_UNCORROBORATED', 'LOCATION_NOT_GROUNDED ', '\tDOMAIN_AMBIGUITY_DIVERGENCE\n', ' AI_PATH_FAILED ']) {
        const warnings = [entry(reason)];

        const result = validateAIResolvedResult(baseAiResult({ warnings }), silentLogger, 'req-lookalike');

        expect(result.warnings?.[0].reason).toBe(reason);
        expect(result.warnings).toBe(warnings);
      }
    });
  });

  // ── Hazard B: identity ───────────────────────────────────────────────────────
  describe('hazard B: a bound copies only what it changed', () => {
    // ai-error-entry-shape: "Nothing to cut leaves the same objects".
    test('every entry unchanged: the same warnings and errors arrays holding the same entry objects, and aiResult itself is returned', () => {
      const warnings = [entry('AI_SEMANTICALLY_REASONED', "AI semantically reasoned 'laodbanse' to 'load balancer'."), entry('CUSTOM_AI_NOTE', 'unverified')];
      const errors = [entry('CONFIDENCE_TOO_LOW', 'Specification identity incomplete.', 'VALIDATION_FAILED', 422)];
      const input = baseAiResult({ warnings, errors });

      const result = validateAIResolvedResult(input, silentLogger, 'req-identity');

      expect(result).toBe(input);
      expect(result.warnings).toBe(warnings);
      expect(result.errors).toBe(errors);
      expect(result.warnings?.[0]).toBe(warnings[0]);
      expect(result.warnings?.[1]).toBe(warnings[1]);
      expect(result.errors?.[0]).toBe(errors[0]);
      expect(silentLogger.warn).not.toHaveBeenCalled();
    });

    test('one entry cut: it is replaced by a copy with the same code, reason and httpStatus, the others stay the same objects, and the input entry is not mutated', () => {
      const before = entry('CUSTOM_AI_NOTE', 'first');
      const long = entry('AI_SEMANTICALLY_REASONED', hostileText());
      const after = entry('OTHER_AI_NOTE', 'last');
      const errors = [entry('CONFIDENCE_TOO_LOW', 'fine', 'VALIDATION_FAILED', 422)];
      const input = baseAiResult({ warnings: [before, long, after], errors });

      const result = validateAIResolvedResult(input, silentLogger, 'req-one-cut');

      expect(result.warnings).toHaveLength(3);
      expect(result.warnings?.[0]).toBe(before);
      expect(result.warnings?.[2]).toBe(after);
      expect(result.warnings?.[1]).not.toBe(long);
      expect(result.warnings?.[1]).toMatchObject({ code: long.code, reason: long.reason, httpStatus: long.httpStatus });
      expect(result.warnings?.[1].message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(long.message).toHaveLength(5000);
      expect(result.errors).toBe(errors);
      expect(result.errors?.[0]).toBe(errors[0]);
    });

    test('an entry whose only change is a cut reason or a cut code is copied, and the others are not', () => {
      const longReason = entry('R'.repeat(200), 'a');
      const longCode = entry('CUSTOM_AI_NOTE', 'b', 'C'.repeat(200));
      const untouched = entry('CUSTOM_AI_NOTE', 'c');

      const result = validateAIResolvedResult(baseAiResult({ warnings: [longReason, longCode, untouched] }), silentLogger, 'req-reason-code');

      expect(result.warnings?.[0].reason).toHaveLength(IDENTIFIER_BOUND);
      expect(result.warnings?.[1].code).toHaveLength(IDENTIFIER_BOUND);
      expect(result.warnings?.[2]).toBe(untouched);
    });

    test('a malformed entry dropped beside well-formed ones: the kept entries are the same objects', () => {
      const first = entry('CUSTOM_AI_NOTE', 'first');
      const last = entry('OTHER_AI_NOTE', 'last');

      const result = validateAIResolvedResult(baseAiResult({ warnings: [first, { code: 'VALIDATION_WARNING', message: 'no reason' }, last] }), silentLogger, 'req-dropped-beside');

      expect(result.warnings).toHaveLength(2);
      expect(result.warnings?.[0]).toBe(first);
      expect(result.warnings?.[1]).toBe(last);
    });

    test('with no warnings and no errors the result is untouched and the keys stay absent', () => {
      const input = baseAiResult();

      const result = validateAIResolvedResult(input, silentLogger, 'req-none');

      expect(result).toBe(input);
      expect(result).not.toHaveProperty('warnings');
      expect(result).not.toHaveProperty('errors');
    });
  });
});

// ═══ Channel 3: the malformed-entries log ═════════════════════════════════════

describe('channel 3: the malformed-entries log describes what was dropped and prints no value', () => {
  describe('Positive Cases: the signal is still logged', () => {
    // bounded-ai-text: "A dropped entry is described, not printed".
    test('a dropped warnings entry logs "malformed warnings", the field, a count of 1 and the names of what it lacked', () => {
      validateAIResolvedResult(baseAiResult({ warnings: [{ code: 'VALIDATION_WARNING', message: CANARY }] }), silentLogger, 'req-shape');

      expect(silentLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('malformed warnings'),
        expect.objectContaining({
          requestId: 'req-shape',
          field: 'warnings',
          droppedCount: 1,
          shapes: [{ kind: 'object', missing: ['reason', 'httpStatus'] }],
        })
      );
    });

    test('the log text still says "AI produced malformed errors entries — dropping them" for errors', () => {
      validateAIResolvedResult(baseAiResult({ resolved: false, errors: [{ code: 'CONFIDENCE_TOO_LOW', message: 'Confidence too low.' }] }), silentLogger, 'req-errors-text');

      expect(silentLogger.warn).toHaveBeenCalledWith(
        'AI produced malformed errors entries — dropping them',
        expect.objectContaining({ requestId: 'req-errors-text', field: 'errors', droppedCount: 1 })
      );
    });

    test('a field with the wrong type is named as missing: a numeric reason and a string httpStatus', () => {
      validateAIResolvedResult(baseAiResult({ warnings: [{ code: 'VALIDATION_WARNING', reason: 12345, message: 'm', httpStatus: '200' }] }), silentLogger, 'req-wrong-types');

      expect(metaOf(malformedCalls('warnings')[0])).toMatchObject({ shapes: [{ kind: 'object', missing: ['reason', 'httpStatus'] }] });
    });

    // bounded-ai-text: "A value that is not an array is described by kind only".
    test.each([
      ['a string', 'string', 'CANARY-239'],
      ['a number', 'number', 7],
      ['a boolean', 'boolean', true],
      ['null', 'null', null],
      ['a plain object', 'object', { code: 'VALIDATION_WARNING', reason: CANARY, message: CANARY, httpStatus: 200 }],
    ])('warnings that is %s logs receivedType %s and no part of it', (_label, receivedType, value) => {
      validateAIResolvedResult(baseAiResult({ warnings: value }), silentLogger, 'req-not-array');

      expect(silentLogger.warn).toHaveBeenCalledWith(
        'AI produced malformed warnings entries — dropping them',
        { requestId: 'req-not-array', field: 'warnings', receivedType }
      );
    });

    test('each dropped entry is described by its kind: a string, null, a number, an array, and an object with its missing names', () => {
      validateAIResolvedResult(baseAiResult({ warnings: ['CANARY-239', null, 7, [CANARY], { code: 'C', reason: 'R', message: 'M' }, { code: 'C', reason: 'R', message: 'M', httpStatus: 200 }] }), silentLogger, 'req-kinds');

      const meta = metaOf(malformedCalls('warnings')[0]);
      expect(meta.droppedCount).toBe(5);
      const shapes = meta.shapes as Array<{ kind: string; missing: string[] }>;
      expect(shapes.map((shape) => shape.kind)).toEqual(['string', 'null', 'number', 'array', 'object']);
      expect(shapes[0].missing).toEqual([]);
      expect(shapes[1].missing).toEqual([]);
      expect(shapes[2].missing).toEqual([]);
      expect(shapes[4].missing).toEqual(['httpStatus']);
    });

    test('a well-formed array logs nothing', () => {
      validateAIResolvedResult(baseAiResult({ warnings: [entry('CUSTOM_AI_NOTE')], errors: [entry('CONFIDENCE_TOO_LOW', 'm', 'VALIDATION_FAILED', 422)] }), silentLogger, 'req-clean');

      expect(malformedCalls()).toHaveLength(0);
    });
  });

  describe('Negative Cases: no value reaches a log', () => {
    // bounded-ai-text: "A dropped entry is described, not printed" (no logged call anywhere contains the canary).
    test('across every logger method no call contains the canary of a dropped entry, a non-array value or a malformed errors entry', async () => {
      await resolve(
        SYDNEY,
        nlpMsAnswering(
          aiResolved({
            warnings: [{ code: 'VALIDATION_WARNING', message: CANARY }, CANARY, null, [CANARY], { code: CANARY, reason: CANARY, message: CANARY, httpStatus: CANARY }],
            errors: CANARY,
          })
        )
      );

      expect(malformedCalls('warnings').length).toBeGreaterThan(0);
      expect(malformedCalls('errors').length).toBeGreaterThan(0);
      expect(allLogged()).not.toContain(CANARY);
    });

    test('no part of a dropped entry is logged: the metadata holds the fixed keys only, and none of them holds the entry', () => {
      validateAIResolvedResult(baseAiResult({ warnings: [{ code: CANARY, reason: 5, message: CANARY }] }), silentLogger, 'req-keys');

      const meta = metaOf(malformedCalls('warnings')[0]);
      expect(Object.keys(meta).sort()).toEqual(['droppedCount', 'field', 'requestId', 'shapes']);
      expect(meta).not.toHaveProperty('dropped');
      expect(serialise([meta])).not.toContain(CANARY);
    });

    // bounded-ai-text: "The number of descriptions is bounded".
    test('1000 malformed errors entries log droppedCount 1000 and at most 10 descriptions', () => {
      const malformed = Array.from({ length: 1000 }, (_unused, index) => ({ code: `${CANARY}-${index}`, message: CANARY }));

      validateAIResolvedResult(baseAiResult({ resolved: false, errors: malformed }), silentLogger, 'req-1000');

      const lines = malformedCalls('errors');
      expect(lines).toHaveLength(1);
      const meta = metaOf(lines[0]);
      expect(meta.droppedCount).toBe(1000);
      const shapes = meta.shapes as unknown[];
      expect(shapes.length).toBeGreaterThan(0);
      expect(shapes.length).toBeLessThanOrEqual(MAX_SHAPES);
      expect(serialise(lines[0])).not.toContain(CANARY);
    });

    test('an entry with a 5000-character field cannot make the log line long', () => {
      validateAIResolvedResult(baseAiResult({ warnings: [{ code: 'x'.repeat(5000), reason: 'y'.repeat(5000), message: 'z'.repeat(5000) }] }), silentLogger, 'req-long-fields');

      expect(serialise(malformedCalls('warnings')[0]).length).toBeLessThan(500);
    });
  });

  // ── Hazard C: the drop-log filter ────────────────────────────────────────────
  describe('hazard C: the malformed line must stay outside the service-owned drop log', () => {
    test('no log metadata holds both a reason key and a dropped key, and the malformed lines hold neither', async () => {
      await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [{ code: 'VALIDATION_WARNING', message: 'no reason' }, 'not an object'], errors: 'not an array' })));

      const lines = malformedCalls();
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const meta = metaOf(line);
        expect(meta).not.toHaveProperty('dropped');
        expect(meta).not.toHaveProperty('reason');
      }
      expect(dropLogs()).toHaveLength(0);
    });

    test('with a service-owned warning dropped as well, the drop log is still the only line the filter selects', async () => {
      const forged = entry('LOCATION_NOT_GROUNDED', 'forged');

      await resolve(SYDNEY, nlpMsAnswering(aiResolved({ warnings: [forged, { code: 'VALIDATION_WARNING', message: 'no reason' }] })));

      expect(dropLogs().map((meta) => meta.reason)).toEqual(['LOCATION_NOT_GROUNDED']);
      expect(malformedCalls('warnings')).toHaveLength(1);
    });
  });
});

// ═══ Channel 4: the AI_PATH_FAILED text, the logged Error and the aiReasons field ═══

describe('channel 4: an AI-path failure keeps the provider\'s text, bounded', () => {
  describe('Positive Cases: the provider text stays visible', () => {
    // bounded-ai-text: "A short provider failure is named".
    test('a rejection with a 403 message gives an AI_PATH_FAILED warning that contains it, the deterministic result, and an unchanged code, reason and httpStatus', async () => {
      const text = '403 unauthorized: not authorized to use this Copilot feature';

      const result = await resolve(SYDNEY, nlpMsRejecting(text));

      expect(result.resolved).toBe(true);
      expect(result.warnings).toContainEqual({
        code: 'VALIDATION_WARNING',
        reason: 'AI_PATH_FAILED',
        message: `AI resolution failed (${text}); this result is from the deterministic path only.`,
        httpStatus: 200,
      });
    });

    test('a failed result with a short final message is named the same way', async () => {
      const result = await resolve(SYDNEY, nlpMsFailing('Error during investigation: Forbidden'));

      expect(result.resolved).toBe(true);
      expect(providerTextOf(result)).toBe('Error during investigation: Forbidden');
      expect(aiPathFailed(result)).toMatchObject({ code: 'VALIDATION_WARNING', reason: 'AI_PATH_FAILED', httpStatus: 200 });
    });

    // bounded-ai-text: "An empty provider message falls back".
    test.each([
      ['an empty message', new Error('')],
      ['a whitespace-only message', new Error('   \n\t ')],
      ['no message at all', Object.assign(new Error('x'), { message: undefined })],
      ['undefined', undefined],
      ['null', null],
    ])('a rejection with %s reads "AI resolution failed (unknown error); ..."', async (_label, rejection) => {
      const result = await resolve(SYDNEY, nlpMsRejectingWith(rejection));

      expect(aiPathFailed(result)?.message).toBe('AI resolution failed (unknown error); this result is from the deterministic path only.');
    });

    test('a failed result with an empty final message falls back to "unknown error" too', async () => {
      const result = await resolve(SYDNEY, nlpMsFailing(''));

      expect(providerTextOf(result)).toBe('unknown error');
    });

    test('the Error handed to the logger for a rejection carries the provider text and the original name', async () => {
      const rejection = Object.assign(new Error('API error: 429 rate limited'), { name: 'APICallError' });

      await resolve(SYDNEY, nlpMsRejectingWith(rejection));

      const [call] = callsStartingWith('AI tool-loop failed');
      const logged = call[1] as Error;
      expect(logged).toBeInstanceOf(Error);
      expect(logged.message).toBe('API error: 429 rate limited');
      expect(logged.name).toBe('APICallError');
      expect(metaOf(call)).toMatchObject({ requestId: 'req-reasoning-summary' });
    });

    test('the Error handed to the logger for a failed result carries the final message', async () => {
      await resolve(SYDNEY, nlpMsFailing('Error during investigation: Forbidden'));

      const [call] = callsStartingWith('AI tool-loop returned a failure result');
      const logged = call[1] as Error;
      expect(logged).toBeInstanceOf(Error);
      expect(logged.message).toBe('Error during investigation: Forbidden');
    });
  });

  describe('Negative Cases: over-long provider text cannot pass through unbounded', () => {
    // bounded-ai-text: "The logged Error is bounded".
    test('a rejection with a 5000-character message: at most 500 characters in the warning and in the Error handed to the logger, whose name is the original', async () => {
      const rejection = Object.assign(new Error(hostileText()), { name: 'APICallError' });

      const result = await resolve(SYDNEY, nlpMsRejectingWith(rejection));

      expect(providerTextOf(result).length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(providerTextOf(result).endsWith(MARKER)).toBe(true);
      expect(providerTextOf(result)).not.toMatch(/[\r\n\t]/);
      expect(JSON.stringify(result)).not.toContain(TAIL);
      const [call] = callsStartingWith('AI tool-loop failed');
      const logged = call[1] as Error;
      expect(logged).toBeInstanceOf(Error);
      expect(logged.message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(logged.name).toBe('APICallError');
      expect(logged.stack ?? '').not.toContain(TAIL);
      expect(logged.stack ?? '').not.toContain('line of AI text\nline of AI text');
    });

    test('nothing the service logs for that failure, stack included, contains the 5000-character text', async () => {
      await resolve(SYDNEY, nlpMsRejectingWith(Object.assign(new Error(hostileText()), { name: 'APICallError' })));

      expect(allLogged()).not.toContain(TAIL);
    });

    // bounded-ai-text: "A rejection's retry line is bounded" (design D4d). The retry wrapper (src/core/tool-loop-retry.ts)
    // writes one warn line per retry; a rejection is retried twice before the AI path gives up.
    test('no logged value at all contains a rejection\'s text: the retry wrapper\'s own lines carry it bounded, with the request id and the attempt numbers', async () => {
      const text = hostileText();

      await resolve(SYDNEY, nlpMsRejectingWith(Object.assign(new Error(text), { name: 'APICallError' })));

      const retryLines = callsStartingWith('AI tool-loop rejected, retrying');
      expect(retryLines.map((call) => metaOf(call).attempt)).toEqual([1, 2]);
      for (const call of retryLines) {
        expect(metaOf(call)).toMatchObject({ requestId: 'req-reasoning-summary', maxAttempts: 3 });
        expect((metaOf(call).error as string).length).toBeLessThanOrEqual(TEXT_BOUND);
        expect(metaOf(call).error as string).toMatch(/^line of AI text/);
      }
      const logged = allLogged();
      expect(logged).not.toContain(TAIL);
      expect(logged).not.toContain(JSON.stringify(text).slice(1, -1));
    });

    test('a retryable failed result (429) with a 5000-character final message: the wrapper\'s retry lines are bounded and nothing logged contains the text', async () => {
      const toolLoop = vi.fn(
        async (_config: ToolLoopConfig): Promise<AgenticResult> =>
          ({ finalMessage: hostileText(), iterations: 0, toolCallsExecuted: [], status: 'failed', completionReason: 'error', errorStatusCode: 429 }) as unknown as AgenticResult
      );
      const nlpMs = { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;

      const result = await resolve(SYDNEY, nlpMs);

      expect(result.resolved).toBe(true);
      expect(toolLoop).toHaveBeenCalledTimes(3);
      const retryLines = callsStartingWith('AI tool-loop returned a retryable failure result, retrying');
      expect(retryLines.map((call) => metaOf(call).attempt)).toEqual([1, 2]);
      for (const call of retryLines) {
        expect(metaOf(call)).toMatchObject({ requestId: 'req-reasoning-summary', maxAttempts: 3, errorStatusCode: 429 });
        expect((metaOf(call).finalMessage as string).length).toBeLessThanOrEqual(TEXT_BOUND);
      }
      expect(providerTextOf(result).length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(allLogged()).not.toContain(TAIL);
    });

    test('a rejection that is a string of 5000 characters: the message is bounded, the logged Error is an Error with a bounded message and the default name, nothing throws', async () => {
      const rejection = CANARY.repeat(500);

      const result = await resolve(SYDNEY, nlpMsRejectingWith(rejection));

      expect(result.resolved).toBe(true);
      expect(providerTextOf(result).length).toBeLessThanOrEqual(TEXT_BOUND);
      const [call] = callsStartingWith('AI tool-loop failed');
      const logged = call[1] as Error;
      expect(logged).toBeInstanceOf(Error);
      expect(logged.message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(logged.name).toBe('Error');
      // The retry wrapper logs a string rejection as its string form, bounded (design D4d), so its first 500 characters (about 48 copies of
      // the canary) are in the retry lines; what no logged value may hold is the text past the bound, here 60 copies in a row (600 characters).
      expect(allLogged()).not.toContain(CANARY.repeat(60));
      expect(callsStartingWith('AI tool-loop rejected, retrying').map((retryLine) => (metaOf(retryLine).error as string).length)).toEqual([TEXT_BOUND, TEXT_BOUND]);
    });

    test.each([
      ['a number', 42],
      ['an object with a 5000-character message', { message: hostileText() }],
      ['an array', [CANARY]],
    ])('a rejection that is %s does not throw and is bounded', async (_label, rejection) => {
      const result = await resolve(SYDNEY, nlpMsRejectingWith(rejection));

      expect(result.resolved).toBe(true);
      expect(providerTextOf(result).length).toBeLessThanOrEqual(TEXT_BOUND);
      const [call] = callsStartingWith('AI tool-loop failed');
      expect(call[1]).toBeInstanceOf(Error);
      expect((call[1] as Error).message.length).toBeLessThanOrEqual(TEXT_BOUND);
    });

    test('an error name of 5000 characters is capped at 64 and not rewritten', async () => {
      const rejection = Object.assign(new Error('boom'), { name: `N${'n'.repeat(4999)}` });

      await resolve(SYDNEY, nlpMsRejectingWith(rejection));

      const [call] = callsStartingWith('AI tool-loop failed');
      expect((call[1] as Error).name).toBe(rejection.name.slice(0, IDENTIFIER_BOUND));
    });

    test('a failed result with a 5000-character final message: at most 500 characters in the warning and in the logged Error, stack included', async () => {
      const result = await resolve(SYDNEY, nlpMsFailing(hostileText()));

      expect(providerTextOf(result).length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(JSON.stringify(result)).not.toContain(TAIL);
      const [call] = callsStartingWith('AI tool-loop returned a failure result');
      const logged = call[1] as Error;
      expect(logged.message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(allLogged()).not.toContain(TAIL);
    });
  });

  // ── Hazard D: CI's rerun check ───────────────────────────────────────────────
  describe('hazard D: the provider\'s own words stay first (.github/workflows/ci.yml:547 greps the log for "Error during investigation")', () => {
    // bounded-ai-text: "A long provider failure is bounded and keeps its prefix".
    test('a failed result whose final message is "Error during investigation: " plus 5000 characters keeps that prefix, at most 500 characters, and the message around it unchanged', async () => {
      const result = await resolve(SYDNEY, nlpMsFailing(`Error during investigation: ${hostileText()}`));

      const text = providerTextOf(result);
      expect(text.startsWith('Error during investigation')).toBe(true);
      expect(text.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(text.endsWith(MARKER)).toBe(true);
      expect(aiPathFailed(result)?.message.startsWith('AI resolution failed (Error during investigation')).toBe(true);
      expect(aiPathFailed(result)?.message.endsWith('); this result is from the deterministic path only.')).toBe(true);
    });

    test('the Error handed to the logger starts with the same words, so the log CI greps still matches', async () => {
      await resolve(SYDNEY, nlpMsFailing(`Error during investigation: ${hostileText()}`));

      const [call] = callsStartingWith('AI tool-loop returned a failure result');
      expect((call[1] as Error).message).toMatch(/^Error during investigation/);
      expect((call[1] as Error).stack ?? '').toMatch(/^Error: Error during investigation/);
    });

    test.each(['Error during investigation', 'API error:', 'sampling error'])('a long rejection message that starts with "%s" keeps it as its first words', async (prefix) => {
      const result = await resolve(SYDNEY, nlpMsRejecting(`${prefix} ${hostileText()}`));

      expect(providerTextOf(result).startsWith(prefix)).toBe(true);
      const [call] = callsStartingWith('AI tool-loop failed');
      expect((call[1] as Error).message.startsWith(prefix)).toBe(true);
    });

    test('the provider text is not replaced by a generic phrase', async () => {
      const result = await resolve(SYDNEY, nlpMsFailing('Error during investigation: 403 Forbidden from api.example.test'));

      expect(providerTextOf(result)).toBe('Error during investigation: 403 Forbidden from api.example.test');
    });
  });
});

describe('channel 4: the aiReasons log field names only reasons the service knows', () => {
  const failure = (reasons: string[]): IntentResolutionResult => ({ resolved: false, errors: reasons.map((reason) => entry(reason, 'x', 'VALIDATION_FAILED', 422)) });
  /** A deterministic failure that asks for refinement, which is what makes both log sites fire. */
  const regexFailure = (): IntentResolutionResult => ({
    resolved: false,
    refinementNeeded: true,
    guidance: 'Please say where.',
    errors: [entry('LOCATION_NOT_PROVIDED', 'No location.', 'VALIDATION_FAILED', 422)],
  });
  const INFRA_LINE = 'AI failure was infrastructure-only';
  const BACKFILL_LINE = 'AI failure omitted refinementNeeded';

  describe('Positive Cases', () => {
    // bounded-ai-text: "Known reasons are logged by name".
    test('CONFIDENCE_TOO_LOW, CONFIDENCE_TOO_LOW and SOME_NEW_REASON log CONFIDENCE_TOO_LOW once and an unrecognised count of 1', () => {
      mergeAIandRegexResults(failure(['CONFIDENCE_TOO_LOW', 'CONFIDENCE_TOO_LOW', 'SOME_NEW_REASON']), regexFailure(), silentLogger, 'req-known');

      const lines = callsStartingWith(BACKFILL_LINE);
      expect(lines).toHaveLength(1);
      const meta = metaOf(lines[0]);
      expect(meta.aiReasons).toEqual(['CONFIDENCE_TOO_LOW']);
      expect(meta.aiUnrecognisedReasonCount).toBe(1);
      expect(serialise(lines[0])).not.toContain('SOME_NEW_REASON');
    });

    test('the count is the number of entries outside the closed set, not the number of distinct reasons', () => {
      mergeAIandRegexResults(failure(['NEW_A', 'NEW_A', 'CONFIDENCE_TOO_LOW', 'NEW_B']), regexFailure(), silentLogger, 'req-count');

      expect(metaOf(callsStartingWith(BACKFILL_LINE)[0])).toMatchObject({ aiReasons: ['CONFIDENCE_TOO_LOW'], aiUnrecognisedReasonCount: 3 });
    });

    test('every named reason is logged by name, deduplicated, in the order each first appears', () => {
      const named = ['KB_UNAVAILABLE', 'SPEC_NOT_FOUND', 'KB_UNAVAILABLE', 'LOCATION_NOT_PROVIDED', 'CONFIDENCE_TOO_LOW', 'SPEC_NOT_FOUND'];

      mergeAIandRegexResults(failure(named), regexFailure(), silentLogger, 'req-named');

      expect(metaOf(callsStartingWith(BACKFILL_LINE)[0])).toMatchObject({
        aiReasons: ['KB_UNAVAILABLE', 'SPEC_NOT_FOUND', 'LOCATION_NOT_PROVIDED', 'CONFIDENCE_TOO_LOW'],
        aiUnrecognisedReasonCount: 0,
      });
    });

    test('the infrastructure-only line logs the same two fields and keeps the service-written regexReasons', () => {
      mergeAIandRegexResults(failure(['PARSE_FAILURE', 'RESOLUTION_FAILED', 'PARSE_FAILURE']), regexFailure(), silentLogger, 'req-infra');

      const lines = callsStartingWith(INFRA_LINE);
      expect(lines).toHaveLength(1);
      expect(metaOf(lines[0])).toMatchObject({
        requestId: 'req-infra',
        aiReasons: ['PARSE_FAILURE', 'RESOLUTION_FAILED'],
        aiUnrecognisedReasonCount: 0,
        regexReasons: ['LOCATION_NOT_PROVIDED'],
      });
    });

    test('an AI failure with no errors logs an empty list and a count of 0', () => {
      mergeAIandRegexResults({ resolved: false }, regexFailure(), silentLogger, 'req-no-errors');

      expect(metaOf(callsStartingWith(BACKFILL_LINE)[0])).toMatchObject({ aiReasons: [], aiUnrecognisedReasonCount: 0 });
    });
  });

  describe('Negative Cases: an AI-written reason is never logged', () => {
    // bounded-ai-text: "The number of logged reasons is bounded".
    test('1000 PARSE_FAILURE errors log PARSE_FAILURE once', () => {
      mergeAIandRegexResults(failure(Array.from({ length: 1000 }, () => 'PARSE_FAILURE')), regexFailure(), silentLogger, 'req-1000');

      const lines = callsStartingWith(INFRA_LINE);
      expect(lines).toHaveLength(1);
      expect(metaOf(lines[0]).aiReasons).toEqual(['PARSE_FAILURE']);
      expect(metaOf(lines[0]).aiUnrecognisedReasonCount).toBe(0);
    });

    test('1000 unrecognised reasons log an empty list and a count of 1000', () => {
      mergeAIandRegexResults(failure(Array.from({ length: 1000 }, (_unused, index) => `INVENTED_${index}`)), regexFailure(), silentLogger, 'req-1000-new');

      const meta = metaOf(callsStartingWith(BACKFILL_LINE)[0]);
      expect(meta.aiReasons).toEqual([]);
      expect(meta.aiUnrecognisedReasonCount).toBe(1000);
      expect(allLogged()).not.toContain('INVENTED_');
    });

    // bounded-ai-text: "A hostile reason is not logged".
    test('a reason that is the canary repeated to 5000 characters appears in no logged call (merge)', () => {
      mergeAIandRegexResults(failure([CANARY.repeat(500)]), regexFailure(), silentLogger, 'req-hostile-merge');

      expect(callsStartingWith(BACKFILL_LINE)).toHaveLength(1);
      expect(allLogged()).not.toContain(CANARY);
    });

    test('a reason that is the canary repeated to 5000 characters appears in no logged call (handler, both paths failing)', async () => {
      const result = await resolveBothFailing([entry(CANARY.repeat(500), 'x', 'VALIDATION_FAILED', 422)]);

      expect(result.resolved).toBe(false);
      expect(callsStartingWith(BACKFILL_LINE).length + callsStartingWith(INFRA_LINE).length).toBeGreaterThan(0);
      expect(allLogged()).not.toContain(CANARY);
    });

    test('a hostile reason beside a known one is counted, and only the known one is logged', () => {
      mergeAIandRegexResults(failure([CANARY, 'PARSE_FAILURE']), regexFailure(), silentLogger, 'req-mixed');

      const lines = callsStartingWith(BACKFILL_LINE);
      expect(lines).toHaveLength(1);
      expect(metaOf(lines[0])).toMatchObject({ aiReasons: ['PARSE_FAILURE'], aiUnrecognisedReasonCount: 1 });
      expect(allLogged()).not.toContain(CANARY);
    });
  });
});

// ═══ Channel 5: the DOMAIN_AMBIGUITY_DIVERGENCE message ═══════════════════════

describe('channel 5: the domain-ambiguity warning names a bounded number of bounded services', () => {
  const candidate = (serviceType: string, index = 0) => ({ domainKey: `domain-${index}`, serviceType, matchedAlias: `alias ${index}`, confidence: 1 });
  const ambiguous = (candidates: IntentResolutionResult['candidates']): IntentResolutionResult => ({
    resolved: false,
    refinementNeeded: true,
    ambiguous: true,
    candidates,
    guidance: 'Your intent matches multiple services. Please specify which one you need.',
  });
  const confident = (overrides: Partial<IntentResolutionResult> = {}, serviceType = 'mobile-broadband'): IntentResolutionResult => ({
    resolved: true,
    confidence: 1,
    entityConfidence: { location: 1, serviceType: 1, spec: 1, locationStatus: 'grounded' },
    specification: { specId: 'ispec-hss-001', specKey: 'k', expressionIri: 'iri' },
    constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
    ...overrides,
  });
  const divergence = (result: IntentResolutionResult): ResolutionError => {
    const warnings = (result.warnings ?? []).filter((warning) => warning.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE');
    expect(warnings).toHaveLength(1);
    return warnings[0];
  };
  /** The AI flags `candidates` while the deterministic path resolved confidently. */
  const aiFlags = (candidates: IntentResolutionResult['candidates'], serviceType?: string) =>
    divergence(mergeAIandRegexResults(ambiguous(candidates), confident({}, serviceType), silentLogger, 'req-ambiguity'));
  /** The text inside the first pair of parentheses: the contested services. */
  const contestedOf = (message: string): string => /flagged competing services \(([\s\S]*?)\), but /.exec(message)?.[1] ?? '<not found>';
  /** The text inside the quotes after "resolved confidently to": the confident side's service type. */
  const confidentOf = (message: string): string => /resolved confidently to "([\s\S]*?)"\./.exec(message)?.[1] ?? '<not found>';

  describe('Positive Cases: short service types appear as before', () => {
    // bounded-ai-text: "Short service types appear as before".
    test('fixed-broadband and mobile-broadband with a confident mobile-broadband give the same message as before, ending in the dispatch-withheld sentence', () => {
      const warning = aiFlags([candidate('fixed-broadband', 0), candidate('mobile-broadband', 1)]);

      const prefix = 'AI flagged competing services (fixed-broadband, mobile-broadband), but deterministic resolution resolved confidently to "mobile-broadband".';
      expect(warning.message.startsWith(prefix)).toBe(true);
      expect(warning.message.slice(prefix.length)).toMatch(/^ Dispatch is withheld\. Confirm the service, then use override:true/);
      expect(warning).toMatchObject({ code: 'VALIDATION_WARNING', reason: 'DOMAIN_AMBIGUITY_DIVERGENCE', httpStatus: 200 });
    });

    test('the same through the handler: the AI flags two services and the deterministic path resolved confidently', async () => {
      const result = await resolve(
        SYDNEY,
        nlpMsAnswering(
          aiResolved({
            resolved: false, refinementNeeded: true, ambiguous: true, constraints: undefined, specification: undefined, operation: undefined, requestBody: undefined,
            candidates: [candidate('surgical-connectivity', 0), candidate('load-balancing', 1)],
          })
        )
      );

      const warning = divergence(result);
      expect(contestedOf(warning.message)).toBe('surgical-connectivity, load-balancing');
      expect(confidentOf(warning.message)).toBe('surgical-connectivity');
      expect(warning.message).toContain('Dispatch is withheld.');
      expect(result.dispatch?.ready).toBe(false);
    });

    test('the symmetric direction: the deterministic path flags and the AI is confident', () => {
      const warning = divergence(mergeAIandRegexResults(confident(), ambiguous([candidate('fixed-broadband', 0), candidate('mobile-broadband', 1)]), silentLogger, 'req-symmetric'));

      expect(warning.message.startsWith('Deterministic resolution flagged competing services (fixed-broadband, mobile-broadband), but AI resolved confidently to "mobile-broadband".')).toBe(true);
      expect(warning.message).toContain(' Dispatch is withheld.');
    });

    // bounded-ai-text: "No candidate keeps the fallback".
    test('no usable candidate names "a competing service"', () => {
      for (const candidates of [[], undefined, [{ domainKey: '', serviceType: '', matchedAlias: '', confidence: 1 }]]) {
        expect(contestedOf(aiFlags(candidates).message)).toBe('a competing service');
      }
    });

    test('a confident side with no service type keeps "a single service"', () => {
      const warning = divergence(mergeAIandRegexResults(ambiguous([candidate('fixed-broadband')]), confident({ constraints: undefined }), silentLogger, 'req-no-type'));

      expect(confidentOf(warning.message)).toBe('a single service');
    });

    // The changelog fragment names these two changes of the message (review finding R-001): before, a whitespace-only candidate name was
    // printed as it was, and an empty confident service type was printed as `""`.
    test('a whitespace-only candidate name is left out: alone it reads "a competing service", beside a real one it is not named', () => {
      expect(contestedOf(aiFlags([candidate('   \n\t ')]).message)).toBe('a competing service');
      expect(contestedOf(aiFlags([candidate('  ', 0), candidate('fixed-broadband', 1), candidate('\n', 2)]).message)).toBe('fixed-broadband');
    });

    test('an empty or whitespace-only confident service type reads "a single service"', () => {
      for (const serviceType of ['', '   ', '\n\t']) {
        const warning = divergence(mergeAIandRegexResults(ambiguous([candidate('fixed-broadband')]), confident({}, serviceType), silentLogger, 'req-empty-type'));

        expect(confidentOf(warning.message)).toBe('a single service');
      }
    });

    test('exactly five candidates are all named, with no "and N more"', () => {
      const names = ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-e'];

      const warning = aiFlags(names.map((name, index) => candidate(name, index)));

      expect(contestedOf(warning.message)).toBe(names.join(', '));
      expect(warning.message).not.toContain(' more');
    });

    test('six candidates name five and say "and 1 more"', () => {
      const names = ['svc-a', 'svc-b', 'svc-c', 'svc-d', 'svc-e', 'svc-f'];

      const warning = aiFlags(names.map((name, index) => candidate(name, index)));

      expect(contestedOf(warning.message)).toBe('svc-a, svc-b, svc-c, svc-d, svc-e and 1 more');
      expect(warning.message).not.toContain('svc-f');
    });

    test('a service type of exactly 64 characters is named whole', () => {
      const sixtyFour = 'k'.repeat(IDENTIFIER_BOUND);

      expect(contestedOf(aiFlags([candidate(sixtyFour)]).message)).toBe(sixtyFour);
    });
  });

  describe('Negative Cases: hostile names cannot pass through unbounded', () => {
    // bounded-ai-text: "Many candidates are capped".
    test('1000 candidates name five of them followed by "and 995 more"', () => {
      const candidates = Array.from({ length: 1000 }, (_unused, index) => candidate(`svc-${index}`, index));

      const warning = aiFlags(candidates);

      expect(contestedOf(warning.message)).toBe('svc-0, svc-1, svc-2, svc-3, svc-4 and 995 more');
      expect(warning.message.length).toBeLessThan(600);
      for (let index = MAX_NAMED_SERVICES; index < 1000; index += 100) expect(warning.message).not.toContain(`svc-${index},`);
    });

    test('1000 candidates through the handler: the same cap, and the caller still gets every candidate field it had', async () => {
      const candidates = Array.from({ length: 1000 }, (_unused, index) => candidate(`svc-${index}`, index));

      const result = await resolve(
        SYDNEY,
        nlpMsAnswering(aiResolved({ resolved: false, refinementNeeded: true, ambiguous: true, constraints: undefined, specification: undefined, operation: undefined, requestBody: undefined, candidates }))
      );

      // The AI's list is cut to its first 8 entries at ingress (issue #313), so the message names 5 and counts the other 3.
      expect(contestedOf(divergence(result).message)).toBe('svc-0, svc-1, svc-2, svc-3, svc-4 and 3 more');
      expect(result.dispatch?.ready).toBe(false);
    });

    // bounded-ai-text: "A hostile candidate name is bounded".
    test('a 5000-character candidate name with a newline is one line of at most 64 characters', () => {
      const hostile = `${'A'.repeat(2500)}\n${'B'.repeat(2500)}`;

      const warning = aiFlags([candidate('fixed-broadband', 0), candidate(hostile, 1)]);

      expect(warning.message).not.toMatch(/[\r\n\t]/);
      const [first, second] = contestedOf(warning.message).split(', ');
      expect(first).toBe('fixed-broadband');
      expect(second.length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
      expect(second.startsWith('A')).toBe(true);
      expect(warning.message).not.toContain('B'.repeat(10));
    });

    test('a hostile candidate name through the handler is bounded too', async () => {
      const result = await resolve(
        SYDNEY,
        nlpMsAnswering(
          aiResolved({
            resolved: false, refinementNeeded: true, ambiguous: true, constraints: undefined, specification: undefined, operation: undefined, requestBody: undefined,
            candidates: [candidate('surgical-connectivity', 0), candidate(`${'A'.repeat(2500)}\n${'B'.repeat(2500)}`, 1)],
          })
        )
      );

      const warning = divergence(result);
      expect(warning.message).not.toMatch(/[\r\n\t]/);
      expect(contestedOf(warning.message).split(', ')[1].length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
    });

    test('a candidate name that carries a credential is redacted (text mode)', () => {
      const warning = aiFlags([candidate('Authorization: Bearer abc123', 0), candidate('mobile-broadband', 1)]);

      expect(warning.message).not.toContain('abc123');
    });

    // bounded-ai-text: "A hostile confident service type is bounded".
    test('a 5000-character AI confident service type is quoted at most 64 characters', () => {
      const hostile = `${'S'.repeat(2500)}\n${'T'.repeat(2500)}`;

      const warning = divergence(mergeAIandRegexResults(confident({}, hostile), ambiguous([candidate('fixed-broadband', 0), candidate('mobile-broadband', 1)]), silentLogger, 'req-hostile-confident'));

      expect(warning.message).not.toMatch(/[\r\n\t]/);
      expect(confidentOf(warning.message).length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
      expect(confidentOf(warning.message).startsWith('S')).toBe(true);
      expect(warning.message).not.toContain('T'.repeat(10));
      expect(warning.message.startsWith('Deterministic resolution flagged competing services (fixed-broadband, mobile-broadband), but AI resolved confidently to "')).toBe(true);
      expect(warning.message).toContain(' Dispatch is withheld.');
    });

    test('a confident service type that is not a string does not throw and keeps "a single service"', () => {
      const weird = confident({ constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: { nested: CANARY } as unknown as string, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true } });

      let result: IntentResolutionResult | undefined;
      expect(() => {
        result = mergeAIandRegexResults(ambiguous([candidate('fixed-broadband')]), weird, silentLogger, 'req-weird-confident');
      }).not.toThrow();

      expect(confidentOf(divergence(result!).message)).toBe('a single service');
      expect(JSON.stringify(divergence(result!))).not.toContain(CANARY);
    });
  });
});

// ═══ Pass-1 findings: an oversized provider message (A-001) and the original stack frames (A-003) ═════════════

const MIB = 1024 * 1024;
const MAX_FRAMES = 2000;
/** The frames an original error carries, written out so the test does not depend on where it runs. */
const FRAMES = '\n    at originalSite239 (/srv/provider/client.ts:10:5)\n    at originalCaller239 (/srv/provider/loop.ts:20:9)';
/** Anything that can only have come from the original error's frames. */
const ORIGINAL_FRAMES = /originalSite239|originalCaller239|\/srv\/provider\//;

/** An Error whose `stack` is written out (header, then the given frames), as V8 writes it at construction. */
function errorWithFrames(message: string, frames = FRAMES, name = 'Error'): Error {
  const error = new Error(message);
  error.name = name;
  error.stack = `${name}${message === '' ? '' : `: ${message}`}${frames}`;
  return error;
}
/** The Error the handler gave to `logger.error` when the tool loop rejected. */
const loggedRejectionError = (): Error => callsStartingWith('AI tool-loop failed')[0][1] as Error;
/** What follows the rebuilt header (`name: message`) in the logged Error's stack. */
const framesOfLogged = (logged: Error): string => {
  const header = `${logged.name}: ${logged.message}`;
  const stack = logged.stack ?? '';
  expect(stack.startsWith(header), `the stack begins with the rebuilt header (${header.slice(0, 60)}), not with: ${stack.slice(0, 60)}`).toBe(true);
  return stack.slice(header.length);
};

describe('an oversized provider message does not fail the request (audit finding A-001, design D1 "Pre-cut")', () => {
  // bounded-ai-text: "An oversized provider message does not fail the request". Before the pre-cut, the redaction threw
  // `RangeError: Maximum call stack size exceeded` out of boundedProviderText, which is outside any try.
  describe('Negative Cases', () => {
    test('a failed result whose final message is "Error during investigation: " + {"api_key":" + 9 MiB of a completes with the deterministic result and a bounded AI_PATH_FAILED warning', async () => {
      const result = await resolve(SYDNEY, nlpMsFailing(`Error during investigation: {"api_key":"${'a'.repeat(9 * MIB)}`));

      expect(result.resolved).toBe(true);
      expect(result.operation).toBeDefined();
      const text = providerTextOf(result);
      expect(text.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(text.startsWith('Error during investigation')).toBe(true);
      expect(text.endsWith(MARKER)).toBe(true);
      expect(text).not.toMatch(/a{20}/);
      expect(aiPathFailed(result)).toMatchObject({ code: 'VALIDATION_WARNING', reason: 'AI_PATH_FAILED', httpStatus: 200 });
      const [call] = callsStartingWith('AI tool-loop returned a failure result');
      expect((call[1] as Error).message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(allLogged()).not.toMatch(/a{20}/);
    });

    test('a rejection whose message is {"api_key":" + 9 MiB of a is retried to the attempt limit, and the request completes with a bounded warning', async () => {
      const rejection = new Error(`{"api_key":"${'a'.repeat(9 * MIB)}`);
      const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => {
        throw rejection;
      });
      const nlpMs = { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;

      const result = await resolve(SYDNEY, nlpMs);

      // The retry wrapper's catch used to throw the RangeError on the first attempt: one call, and the provider text was the RangeError's.
      expect(toolLoop).toHaveBeenCalledTimes(3);
      expect(callsStartingWith('AI tool-loop rejected, retrying').map((call) => metaOf(call).attempt)).toEqual([1, 2]);
      expect(result.resolved).toBe(true);
      const text = providerTextOf(result);
      expect(text.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(text.startsWith('{"api_key":"***"')).toBe(true);
      expect(text.endsWith(MARKER)).toBe(true);
      expect(allLogged()).not.toMatch(/a{20}/);
      expect(allLogged()).not.toContain('Maximum call stack');
    });
  });
});

describe('the rebuilt Error keeps the original stack frames and drops its message (audit finding A-003, design D4b "Keep the frames, drop the message")', () => {
  describe('Positive Cases: the frames survive', () => {
    // bounded-ai-text: "The frames of the original error are kept, its message is not".
    test('an Error with a 5000-character message and frames: the logged Error has the bounded message, the original name and exactly the original frames after its header, and no logged value holds the 5000-character text', async () => {
      await resolve(SYDNEY, nlpMsRejectingWith(errorWithFrames(hostileText())));

      const logged = loggedRejectionError();
      expect(logged.message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(logged.message.startsWith('line of AI text')).toBe(true);
      expect(logged.name).toBe('Error');
      expect(framesOfLogged(logged)).toBe(FRAMES);
      expect(allLogged()).not.toContain(TAIL);
    });

    test('an Error with an empty message: the message reads "unknown error" and the original frames are kept after the rebuilt header', async () => {
      await resolve(SYDNEY, nlpMsRejectingWith(errorWithFrames('')));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('unknown error');
      expect(logged.stack).toBe(`Error: unknown error${FRAMES}`);
    });

    test('an Error with its own name and a short message: the name is kept and so are the frames', async () => {
      await resolve(SYDNEY, nlpMsRejectingWith(errorWithFrames('API error: 429 rate limited', FRAMES, 'APICallError')));

      const logged = loggedRejectionError();
      expect(logged.name).toBe('APICallError');
      expect(logged.message).toBe('API error: 429 rate limited');
      expect(logged.stack).toBe(`APICallError: API error: 429 rate limited${FRAMES}`);
    });

    test('frames longer than 2000 characters are cut to exactly the first 2000 of them', async () => {
      const longFrames = Array.from({ length: 100 }, (_, index) => `\n    at frame${index} (/srv/provider/file${index}.ts:1:1)`).join('');
      expect(longFrames.length).toBeGreaterThan(MAX_FRAMES);

      await resolve(SYDNEY, nlpMsRejectingWith(errorWithFrames('boom', longFrames)));

      const frames = framesOfLogged(loggedRejectionError());
      expect(frames.length).toBe(MAX_FRAMES);
      expect(frames).toBe(longFrames.slice(0, MAX_FRAMES));
    });

    test('an Error whose stack is just its header (no frames to keep) still logs a stack of its own', async () => {
      const bare = new Error('boom');
      bare.stack = 'Error: boom';

      await resolve(SYDNEY, nlpMsRejectingWith(bare));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(typeof logged.stack).toBe('string');
      expect(logged.stack).toMatch(/^Error: boom/);
    });
  });

  describe('Negative Cases: no frames when they cannot be told from the message with certainty', () => {
    // bounded-ai-text: "Frames are dropped when they cannot be told from the message".
    test('an Error whose name was changed after it was created keeps no frames', async () => {
      const renamed = errorWithFrames('boom');
      renamed.name = 'RenamedLater';

      await resolve(SYDNEY, nlpMsRejectingWith(renamed));

      const logged = loggedRejectionError();
      expect(logged.name).toBe('RenamedLater');
      expect(logged.message).toBe('boom');
      expect(logged.stack ?? '').not.toMatch(ORIGINAL_FRAMES);
      expect(allLogged()).not.toMatch(ORIGINAL_FRAMES);
    });

    // A rename to a name of the same length: the stack still has a newline exactly where the new header would end, so only the header
    // comparison (not the position of a line break) tells that this stack was written for another name.
    test('an Error renamed to a name of the same length keeps no frames either', async () => {
      const renamed = errorWithFrames('boom');
      renamed.name = 'Fault';
      expect('Fault'.length).toBe('Error'.length);

      await resolve(SYDNEY, nlpMsRejectingWith(renamed));

      const logged = loggedRejectionError();
      expect(logged.name).toBe('Fault');
      expect(logged.message).toBe('boom');
      expect(logged.stack ?? '').not.toMatch(ORIGINAL_FRAMES);
    });

    test.each([
      ['an array', ['    at originalSite239 (/srv/provider/client.ts:10:5)']],
      ['a number', 12345],
      ['an object', { frames: FRAMES }],
    ])('an Error whose stack is %s (not a string) keeps no frames, and the logged Error still has a stack of its own', async (_label, stack) => {
      const odd = new Error('boom');
      Object.defineProperty(odd, 'stack', { value: stack, writable: true, configurable: true });

      await resolve(SYDNEY, nlpMsRejectingWith(odd));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(typeof logged.stack).toBe('string');
      expect(logged.stack).not.toMatch(ORIGINAL_FRAMES);
    });

    test('an Error with no stack keeps no frames, and the logged Error still has a stack of its own', async () => {
      const bare = new Error('boom');
      Object.defineProperty(bare, 'stack', { value: undefined, writable: true, configurable: true });

      await resolve(SYDNEY, nlpMsRejectingWith(bare));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(typeof logged.stack).toBe('string');
      expect(logged.stack).toMatch(/^Error: boom/);
    });

    test('a rejection that is not an Error keeps no frames, even when it carries a stack that looks like one', async () => {
      await resolve(SYDNEY, nlpMsRejectingWith({ name: 'Error', message: 'boom', stack: `Error: boom${FRAMES}` }));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(logged.stack ?? '').not.toMatch(ORIGINAL_FRAMES);
    });

    // The rest of the stack after a header that matched only by luck is not frames: here the message was shortened to a prefix of
    // the original one after construction, so the stack's header "matches" and the remainder is the original message's tail.
    test('an Error whose message was shortened to a prefix of the original after it was created keeps no frames, and the original tail is not logged', async () => {
      const original = errorWithFrames(`prefix-then-${'HOSTILE-TAIL-239'.repeat(50)}`);
      original.message = 'prefix-then-';

      await resolve(SYDNEY, nlpMsRejectingWith(original));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('prefix-then-');
      expect(logged.stack ?? '').not.toMatch(ORIGINAL_FRAMES);
      expect(allLogged()).not.toContain('HOSTILE-TAIL-239');
    });
  });

  describe('a hostile multi-line message cannot smuggle its tail in as frames', () => {
    // bounded-ai-text: "A hostile multi-line message cannot smuggle its tail in as frames". The frames are what follows the header the
    // Error's own name and message make, never the first `at` line found in the stack: a message can hold an `    at ...` line of its own.
    test('a message that is "first line", a new line, "    at evil (CANARY-239)" and 5000 characters: the frames are exactly the original frames, with no part of the message', async () => {
      const message = `first line\n    at evil (${CANARY})${'x'.repeat(5000)}`;

      await resolve(SYDNEY, nlpMsRejectingWith(errorWithFrames(message)));

      const logged = loggedRejectionError();
      expect(logged.message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(framesOfLogged(logged)).toBe(FRAMES);
      expect(framesOfLogged(logged)).not.toContain(CANARY);
      expect(framesOfLogged(logged)).not.toContain('evil');
    });

    // The text bound keeps the start of a message (that is how the `Error during investigation` prefix survives), so a line near the
    // start is in the bounded text by design. Past the bound, nothing of the message may be logged, in the frames or anywhere else.
    test('the same line past the 500-character bound (a 5000-character tail) appears in no logged value, stack included', async () => {
      const message = `first line\n${'x'.repeat(600)}\n    at evil (${CANARY})${'y'.repeat(5000)}`;

      await resolve(SYDNEY, nlpMsRejectingWith(errorWithFrames(message)));

      const logged = loggedRejectionError();
      expect(logged.message.length).toBeLessThanOrEqual(TEXT_BOUND);
      expect(framesOfLogged(logged)).toBe(FRAMES);
      expect(allLogged()).not.toContain(CANARY);
      expect(allLogged()).not.toContain('evil');
    });
  });

  // Pass-2 finding (R2-001 / A2-002 case 1, design D4b "every line after the header is shaped like a frame"). V8 formats `stack` lazily,
  // at the first read, so a stack can begin with exactly the header the Error's name and message make now and still hold, after it, text
  // that was written for another message. Frames are kept only when every line after the header is `    at ...`.
  describe('only frame-shaped stack lines are kept as frames', () => {
    /** The first `at` line of a stack, as written: the place a real Error was created, which nothing else in a logged stack repeats. */
    const firstFrameLine = (stack: string): string => {
      const line = stack.split('\n').find((candidate) => /^\s+at\s/.test(candidate));
      expect(line, `the stack has a frame line: ${stack.slice(0, 200)}`).toBeDefined();
      return line!.trim();
    };

    // bounded-ai-text: "A message shortened after its stack was read carries no tail through the stack".
    test('a real Error whose stack was read and whose message was then shortened to "line1" keeps no frames, and its original tail is not logged', async () => {
      const real = new Error('line1\nSECRET-TAIL-239');
      void real.stack; // V8 writes the stack at the first read: it now begins `Error: line1`, then a new line, then the tail
      const creationSite = firstFrameLine(real.stack ?? '');
      real.message = 'line1';

      await resolve(SYDNEY, nlpMsRejectingWith(real));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('line1');
      expect(logged.stack ?? '').not.toContain(creationSite);
      expect(logged.stack ?? '').not.toContain('SECRET-TAIL-239');
      expect(allLogged()).not.toContain('SECRET-TAIL-239');
    });

    // bounded-ai-text: "Text that is not shaped like a frame is never kept as frames".
    test('an Error whose stack is its header, a "Caused by: api_key=S3cretPw" line and then genuine frames keeps no frames, and the secret is not logged', async () => {
      const caused = new Error('boom');
      caused.stack = `Error: boom\nCaused by: api_key=S3cretPw${FRAMES}`;

      await resolve(SYDNEY, nlpMsRejectingWith(caused));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(logged.stack ?? '').not.toMatch(ORIGINAL_FRAMES);
      expect(allLogged()).not.toMatch(ORIGINAL_FRAMES);
      expect(allLogged()).not.toContain('S3cretPw');
    });

    // One line that is not a frame voids all of the frames, wherever it is: the lines around it cannot be trusted either.
    test.each([
      ['after genuine frames', `${FRAMES}\nCaused by: api_key=S3cretPw\n    at tailSite239 (/srv/provider/tail.ts:1:1)`],
      ['as the last line', `${FRAMES}\nCaused by: api_key=S3cretPw`],
      ['at the start of a line (no indent)', `${FRAMES}\nat evil (S3cretPw)${FRAMES}`],
      ['an empty line between frames', `${FRAMES}\n\n    at tailSite239 (/srv/provider/tail.ts:1:1)`],
      ['a trailing empty line', `${FRAMES}\n`],
    ])('a stack with a line that is not a frame (%s) keeps no frames at all, and the secret is not logged', async (_label, frames) => {
      const odd = new Error('boom');
      odd.stack = `Error: boom${frames}`;

      await resolve(SYDNEY, nlpMsRejectingWith(odd));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(logged.stack ?? '').not.toMatch(ORIGINAL_FRAMES);
      expect(logged.stack ?? '').not.toMatch(/tailSite239|evil/);
      expect(allLogged()).not.toContain('S3cretPw');
    });

    // Third-audit finding A3-001 (design D4b: a frame line starts with a space or tab indent, then `at `). `\s` is wider than an indent:
    // it also matches `\r`, U+2028, U+2029, U+FEFF and U+00A0, so a line that STARTS with one of them and then `at FAKE ...` used to count as
    // a frame and was logged. Every stack here begins with the exact header (`Error: boom`) and what follows it starts on a new line, so the
    // header and new-line checks pass and only the frame test decides. A hostile line in either position (first after the header, or after
    // genuine frames) voids all frames.
    const NOT_AN_INDENT: ReadonlyArray<readonly [string, string]> = [
      ['a carriage return', '\r'],
      ['U+2028 (line separator)', ' '],
      ['U+2029 (paragraph separator)', ' '],
      ['U+FEFF (byte order mark)', '﻿'],
      ['U+00A0 (no-break space)', ' '],
    ];
    const hostileFrameLines = NOT_AN_INDENT.flatMap(([label, character]) => [
      [`${label} then "at" on the first line after the header`, `\n${character}at FAKE api_key=S3cretPw`],
      [`${label} then "at" after genuine frames`, `${FRAMES}\n${character}at FAKE api_key=S3cretPw`],
    ]);

    // bounded-ai-text: "Text that is not shaped like a frame is never kept as frames".
    test.each(hostileFrameLines)(
      'a stack line that starts with %s is not a frame: no frames are kept at all, and the secret is not logged',
      async (_label, frames) => {
        const odd = new Error('boom');
        odd.stack = `Error: boom${frames}`;

        await resolve(SYDNEY, nlpMsRejectingWith(odd));

        const logged = loggedRejectionError();
        expect(logged.message).toBe('boom');
        expect(logged.stack ?? '').not.toMatch(ORIGINAL_FRAMES);
        expect(logged.stack ?? '').not.toContain('FAKE');
        expect(allLogged()).not.toContain('S3cretPw');
      },
    );

    // The frame test is `at ` with a space (V8's format), so `at` followed by another whitespace character is not a frame either.
    test.each([
      ['a tab', '\t'],
      ['a carriage return', '\r'],
      ['U+2028 (line separator)', ' '],
    ])('a space-indented line whose "at" is followed by %s instead of a space is not a frame: no frames are kept, and the secret is not logged', async (_label, separator) => {
      const odd = new Error('boom');
      odd.stack = `Error: boom${FRAMES}\n    at${separator}FAKE api_key=S3cretPw`;

      await resolve(SYDNEY, nlpMsRejectingWith(odd));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(logged.stack ?? '').not.toMatch(ORIGINAL_FRAMES);
      expect(logged.stack ?? '').not.toContain('FAKE');
      expect(allLogged()).not.toContain('S3cretPw');
    });

    // Guards against over-tightening (these two are green with `\s` as well, by design): what is tested is only the START of each line,
    // an indent of spaces or tabs and then `at `. A tab indent, a mixed indent and a line that ENDS with `\r` (CRLF-terminated frames)
    // are all still frames, and the whole text after the header is kept, byte for byte.
    test('frame lines indented with a tab, or with a mix of spaces and tabs, are still frames and are kept exactly', async () => {
      const tabFrames = '\n\tat tabSite239 (/srv/provider/tab.ts:1:1)\n \t at mixedSite239 (/srv/provider/mixed.ts:2:2)';

      await resolve(SYDNEY, nlpMsRejectingWith(errorWithFrames('boom', tabFrames)));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(framesOfLogged(logged)).toBe(tabFrames);
    });

    test('CRLF-terminated frame lines (each line ends with \\r) are still frames and are kept exactly, the last carriage return included', async () => {
      const crlfFrames = '\n    at crlfSite239 (/srv/provider/crlf.ts:1:1)\r\n    at crlfCaller239 (/srv/provider/crlf2.ts:2:2)\r';

      await resolve(SYDNEY, nlpMsRejectingWith(errorWithFrames('boom', crlfFrames)));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      expect(framesOfLogged(logged)).toBe(crlfFrames);
    });

    // bounded-ai-text: "A real error keeps its real frames". The assumption the whole feature rests on: V8 writes the stack of a real
    // Error as `Error: boom`, then one `    at ...` line per frame, with nothing else between them.
    test('a real new Error("boom") keeps its real frames: the logged Error carries exactly the frames V8 wrote, this test file among them', async () => {
      const real = new Error('boom');
      const stack = real.stack ?? '';
      expect(stack.startsWith('Error: boom\n')).toBe(true);

      await resolve(SYDNEY, nlpMsRejectingWith(real));

      const logged = loggedRejectionError();
      expect(logged.message).toBe('boom');
      const frames = framesOfLogged(logged);
      expect(frames).toBe(stack.slice('Error: boom'.length, 'Error: boom'.length + MAX_FRAMES));
      expect(frames).toContain('intent-resolution-ai-text-bounds.test.ts');
      expect(frames).toContain(firstFrameLine(stack));
    });
  });
});
