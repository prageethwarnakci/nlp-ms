/**
 * OpenSpec change fix-ai-typo-confidence-gate — prompt contract tests.
 *
 * Specs: `ai-fuzzy-match-confidence-gate` (resolve unambiguous fuzzy matches;
 * keep refusing not-found / ambiguous / incomplete-spec; flag a semantically
 * reasoned resolution with a non-gating warning) and `ai-error-entry-shape` (AI-emitted errors[] /
 * warnings[] use the canonical { code, reason, message, httpStatus } shape and
 * the prompt shows an example of each failure it tells the AI to emit).
 *
 * Why this exists: on the dev pod the AI path refused the typo'd intent
 * `lonch laodbanse in Sydni DC` about 1 time in 4 because
 * prompts/intent-resolution.md told the model `If < 0.95 -> resolved: false with
 * CONFIDENCE_TOO_LOW` while the same prompt tells it fuzzy (0.85) matches flow
 * through. And because the prompt never showed a CONFIDENCE_TOO_LOW error (nor
 * mentioned `warnings` at all) the model improvised malformed entries that
 * sanitizeResolutionErrors then dropped, hiding the real reason.
 *
 * A prompt edit cannot be unit-tested against a live model, so these tests pin
 * the deterministic part of the contract on the RENDERED prompt (the real
 * prompts/intent-resolution.md through the real loadPrompt(), i.e. exactly what
 * is sent to the model), the same technique as
 * manage-knowledge-rerank-prompt-completeness.test.ts. They assert STRUCTURE and
 * key tokens, not exact prose: a reasonable rewrite of the wording passes, a
 * prompt that drops the CONFIDENCE_TOO_LOW example, advertises an entry shape
 * the code would drop, or keeps the unconditional 0.95 rule does not.
 *
 * Probabilistic evidence (does the model now behave?) is NOT asserted here; see
 * design.md D5 (integration test + post-deploy repeat measurement).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import { loadPrompt } from '../../../src/core/shared-prompt-loader.js';
import { validateAIResolvedResult, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { isSafeDisplayText } from '../../../src/tools/intent-reasoning-summary.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// The rendered prompt, exactly as handleResolveIntentTool builds it.
const PROMPT = loadPrompt('intent-resolution', { intent: 'lonch laodbanse in Sydni DC', submit: true });

// ── Prompt-structure helpers ────────────────────────────────────────────────

const FENCE = /```[a-zA-Z]*\n([\s\S]*?)```/g;

/** Bodies of every fenced code block (the prompt's JSON examples). */
function fencedBlocks(text: string): string[] {
  return Array.from(text.matchAll(FENCE), (m) => m[1]);
}

/** The prompt with every fenced block removed: instructions only, no examples. */
function prose(text: string): string {
  return text.replace(FENCE, '\n');
}

/** Blank-line-separated blocks of prose (a list or table stays one block). */
function paragraphs(text: string): string[] {
  return text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
}

/** Roughly sentence-sized units: split on newlines and on ". " boundaries. */
function sentences(text: string): string[] {
  return text.split(/\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

/** Text of the `## <heading>` section (up to the next `## ` heading). */
function section(text: string, heading: string): string {
  const start = text.search(new RegExp(`^## ${heading}\\s*$`, 'm'));
  if (start === -1) return '';
  const rest = text.slice(start).replace(/^## .*\n/, '');
  const next = rest.search(/^## /m);
  return next === -1 ? rest : rest.slice(0, next);
}

interface ShownArray {
  key: 'errors' | 'warnings';
  /** The enclosing fenced example (whole block text). */
  block: string;
  /** Parsed array, or null when the array text is not valid JSON. */
  entries: Record<string, unknown>[] | null;
  raw: string;
}

/**
 * Every `"errors": [...]` / `"warnings": [...]` array shown in a fenced example.
 * Extracted by bracket matching (string-aware) rather than parsing the whole
 * block, because the prompt's examples legitimately contain placeholders such as
 * `/* full POST /intent body *\/` elsewhere in the same object.
 */
function shownArrays(text: string): ShownArray[] {
  const found: ShownArray[] = [];
  for (const block of fencedBlocks(text)) {
    for (const key of ['errors', 'warnings'] as const) {
      const opener = new RegExp(`"${key}"\\s*:\\s*\\[`, 'g');
      let m: RegExpExecArray | null;
      while ((m = opener.exec(block)) !== null) {
        const start = m.index + m[0].length - 1;
        let depth = 0;
        let inString = false;
        let escaped = false;
        let end = -1;
        for (let i = start; i < block.length; i++) {
          const ch = block[i];
          if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
          }
          if (ch === '"') inString = true;
          else if (ch === '[') depth++;
          else if (ch === ']' && --depth === 0) { end = i; break; }
        }
        if (end === -1) continue;
        const raw = block.slice(start, end + 1);
        let entries: Record<string, unknown>[] | null = null;
        try {
          const parsed: unknown = JSON.parse(raw.replace(/\/\*[\s\S]*?\*\//g, ''));
          entries = Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : null;
        } catch {
          entries = null;
        }
        found.push({ key, block, entries, raw });
      }
    }
  }
  return found;
}

function exampleEntry(key: 'errors' | 'warnings', reason: string) {
  for (const shown of shownArrays(PROMPT)) {
    if (shown.key !== key) continue;
    const entry = shown.entries?.find((e) => e && typeof e === 'object' && e.reason === reason);
    if (entry) return { entry, block: shown.block };
  }
  return undefined;
}

// ── The retired rule: an UNCONDITIONAL "below 0.95 -> resolved:false" ────────

const BELOW_095 = /(?:<|below|under|less than)\s*0?\.95\b/i;
const FAILS_RESOLUTION = /resolved\s*:\s*`?false/i;
// Words that make a sentence conditional / a negation, i.e. not the old rule.
const QUALIFIER = /\b(?:not|never|don't|do not|unless|except|only|without|rather than|instead|even if|still)\b/i;

/** Sentences that say "confidence below 0.95 means resolved:false" with no qualifier. */
function unconditionalLowConfidenceFailRules(text: string): string[] {
  return sentences(prose(text)).filter((s) => BELOW_095.test(s) && FAILS_RESOLUTION.test(s) && !QUALIFIER.test(s));
}

describe('prompt-contract helpers (guard the checks below against silently matching nothing)', () => {
  test('the detector flags the exact retired rule', () => {
    const retired = 'Overall confidence = min(location, serviceType, spec). If < 0.95 → `resolved: false` with `CONFIDENCE_TOO_LOW`.';
    expect(unconditionalLowConfidenceFailRules(retired)).toHaveLength(1);
  });

  test.each([
    'A score below 0.95 is NOT, by itself, a reason to fail: fuzzy matches (0.85) resolve.',
    'Do not return `resolved: false` merely because the confidence is < 0.95.',
    'Use `CONFIDENCE_TOO_LOW` (`resolved: false`) only when an entity is 0.0, the match is ambiguous, or spec < 1.0.',
  ])('the detector accepts a conditional / negated rewrite: %s', (rewrite) => {
    expect(unconditionalLowConfidenceFailRules(rewrite)).toHaveLength(0);
  });

  test('the prompt\'s pre-existing LOCATION_NOT_PROVIDED example is found and parsed', () => {
    const found = exampleEntry('errors', 'LOCATION_NOT_PROVIDED');
    expect(found, 'expected the existing LOCATION_NOT_PROVIDED errors[] example to be extractable from the Output Format section').toBeDefined();
    expect(found?.entry).toMatchObject({ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', httpStatus: 422 });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ai-fuzzy-match-confidence-gate
// ═══════════════════════════════════════════════════════════════════════════

describe('intent-resolution prompt — confidence gate (ai-fuzzy-match-confidence-gate)', () => {
  describe('Positive Cases', () => {
    test('no longer contains an unconditional "confidence < 0.95 -> resolved: false" rule', () => {
      // This is the self-contradicting rule (it rejected the 0.85 fuzzy matches
      // the same prompt says must flow through). It may be reworded or made
      // conditional, but not kept as a bare threshold.
      expect(unconditionalLowConfidenceFailRules(PROMPT)).toEqual([]);
    });

    test('states that a fuzzy (0.85) location or service-type match resolves', () => {
      const confidenceScoring = prose(section(PROMPT, 'Confidence Scoring'));
      expect(confidenceScoring, 'the "Confidence Scoring" section must exist').not.toBe('');
      expect(confidenceScoring).toMatch(/0\.85/);
      expect(confidenceScoring).toMatch(/fuzzy|typo|misspell/i);
      // "resolves" / "flows through" / "resolved: true" — but not the retired
      // "resolved: false" (which this pattern deliberately does not match).
      expect(confidenceScoring).toMatch(/\bresolves?\b|\bare resolved\b|\bis resolved\b|resolved\s*:\s*`?true|flow(?:s)? through|proceed/i);
    });

    test('still refuses (CONFIDENCE_TOO_LOW) when an entity is not found (0.0)', () => {
      const refusal = paragraphs(prose(PROMPT)).filter((p) => p.includes('CONFIDENCE_TOO_LOW'));
      expect(refusal.length, 'an instruction paragraph must still mention CONFIDENCE_TOO_LOW').toBeGreaterThan(0);
      expect(refusal.join('\n')).toMatch(/\b0\.0\b|not found/i);
    });

    test('still fails an incomplete specification identity (spec below 1.0) with CONFIDENCE_TOO_LOW', () => {
      // D2: a spec at 0.85 means only one of specId / IRI was found, and the
      // request carries both, so it must not resolve.
      const SPEC_INCOMPLETE =
        /\bspec\w*\b[\s\S]{0,120}?(?:incomplete|only one|partial|[<≤]\s*1\.0|below 1\.0|less than 1\.0|not 1\.0)|(?:incomplete|only one|partial)[\s\S]{0,120}?\bspec\w*\b/i;
      const rule = paragraphs(prose(PROMPT)).filter((p) => p.includes('CONFIDENCE_TOO_LOW') && SPEC_INCOMPLETE.test(p));
      expect(rule.length, 'expected a prose paragraph that ties CONFIDENCE_TOO_LOW to an incomplete specification identity (spec < 1.0 / only one of specId and IRI found)').toBeGreaterThan(0);
    });

    test('keeps the CRITICAL RULE that one misspelled word must not switch the domain', () => {
      expect(prose(PROMPT)).toMatch(/CRITICAL RULE[\s\S]{0,40}misspelled word must NOT switch/);
    });

    test('keeps the overall-confidence formula and the strict all-exact-equals-1.0 rule', () => {
      const confidenceScoring = prose(section(PROMPT, 'Confidence Scoring'));
      expect(confidenceScoring).toContain('min(location, serviceType, spec)');
      expect(confidenceScoring).toMatch(/STRICT RULE[\s\S]*exactly `?1\.0`?/);
    });

    test('instructs the AI to emit an AI_SEMANTICALLY_REASONED warning when it resolved a misspelling by inference', () => {
      const instruction = paragraphs(prose(PROMPT)).filter((p) => p.includes('AI_SEMANTICALLY_REASONED') && /typo|misspell|spell/i.test(p));
      expect(instruction.length, 'expected an instruction (outside the JSON examples) naming AI_SEMANTICALLY_REASONED and when to emit it').toBeGreaterThan(0);
    });

    test('keeps the semantic-reasoning warning trigger unchanged: only for an inferred misspelling, never when every term matched exactly', () => {
      const instruction = paragraphs(prose(PROMPT)).filter((p) => p.includes('AI_SEMANTICALLY_REASONED') && /misspell/i.test(p));
      const text = instruction.join('\n');
      expect(text).toMatch(/not an exact KB alias/i);
      expect(text).toMatch(/Do not add it when every term matched exactly/);
    });
  });

  describe('Negative Cases', () => {
    test('does not make AI_SEMANTICALLY_REASONED a refusal: it is only ever shown as a warning, never as an error', () => {
      const asError = shownArrays(PROMPT).filter((a) => a.key === 'errors' && a.raw.includes('AI_SEMANTICALLY_REASONED'));
      expect(asError).toEqual([]);
    });

    test('no longer names the retired INPUT_TYPO_CORRECTED reason anywhere (hard rename, no alias)', () => {
      // "Corrected" implied a correction step ran before the AI; the AI gets the
      // raw text and reasons to the intended term itself. The old reason must
      // not survive in prose, in an example, or in the reason list.
      expect(PROMPT).not.toContain('INPUT_TYPO_CORRECTED');
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// ai-error-entry-shape
// ═══════════════════════════════════════════════════════════════════════════

describe('intent-resolution prompt — canonical errors[]/warnings[] examples (ai-error-entry-shape)', () => {
  describe('Positive Cases', () => {
    test('shows a canonical CONFIDENCE_TOO_LOW failure example (VALIDATION_FAILED, reason, message, httpStatus 422) on a resolved:false response', () => {
      const found = exampleEntry('errors', 'CONFIDENCE_TOO_LOW');
      expect(found, 'expected a fenced JSON example whose errors[] contains an entry with reason "CONFIDENCE_TOO_LOW"').toBeDefined();
      expect(found?.entry).toMatchObject({ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', httpStatus: 422 });
      expect(typeof found?.entry.message).toBe('string');
      expect((found?.entry.message as string).length).toBeGreaterThan(0);
      expect(found?.block).toMatch(/"resolved"\s*:\s*false/);
    });

    test('shows a canonical AI_SEMANTICALLY_REASONED warning example (VALIDATION_WARNING, reason, message, httpStatus 200) on a resolved:true response', () => {
      const found = exampleEntry('warnings', 'AI_SEMANTICALLY_REASONED');
      expect(found, 'expected a fenced JSON example whose warnings[] contains an entry with reason "AI_SEMANTICALLY_REASONED"').toBeDefined();
      expect(found?.entry).toMatchObject({ code: 'VALIDATION_WARNING', reason: 'AI_SEMANTICALLY_REASONED', httpStatus: 200 });
      expect(typeof found?.entry.message).toBe('string');
      expect((found?.entry.message as string).length).toBeGreaterThan(0);
      expect(found?.block).toMatch(/"resolved"\s*:\s*true/);
    });

    test('states the shape rule for errors[] and warnings[] in one place (four fields; VALIDATION_FAILED vs VALIDATION_WARNING; condition goes in reason)', () => {
      const rule = paragraphs(prose(PROMPT)).filter((p) => p.includes('VALIDATION_FAILED') && p.includes('VALIDATION_WARNING'));
      expect(rule.length, 'expected one prose block that names both code values, VALIDATION_FAILED (errors) and VALIDATION_WARNING (warnings)').toBeGreaterThan(0);
      const text = rule.join('\n');
      expect(text).toMatch(/\berrors\b/);
      expect(text).toMatch(/\bwarnings\b/);
      for (const field of ['code', 'reason', 'message', 'httpStatus']) {
        expect(text, `the shape rule must name the required field "${field}"`).toContain(field);
      }
    });

    test('every errors[] / warnings[] array shown anywhere in the prompt is valid JSON', () => {
      const arrays = shownArrays(PROMPT);
      expect(arrays.length).toBeGreaterThan(0);
      expect(arrays.filter((a) => a.entries === null).map((a) => a.raw)).toEqual([]);
    });
  });

  describe('Negative Cases — the prompt must never advertise a shape the code drops', () => {
    test('every entry in every errors[] / warnings[] example has string code/reason/message and a numeric httpStatus', () => {
      for (const { key, entries } of shownArrays(PROMPT)) {
        for (const entry of entries ?? []) {
          expect(typeof entry.code, `${key} entry ${JSON.stringify(entry)}: code`).toBe('string');
          expect(typeof entry.reason, `${key} entry ${JSON.stringify(entry)}: reason`).toBe('string');
          expect(typeof entry.message, `${key} entry ${JSON.stringify(entry)}: message`).toBe('string');
          expect(typeof entry.httpStatus, `${key} entry ${JSON.stringify(entry)}: httpStatus`).toBe('number');
        }
      }
    });

    test('errors[] examples use code VALIDATION_FAILED and warnings[] examples use code VALIDATION_WARNING', () => {
      for (const { key, entries } of shownArrays(PROMPT)) {
        const expectedCode = key === 'errors' ? 'VALIDATION_FAILED' : 'VALIDATION_WARNING';
        for (const entry of entries ?? []) {
          expect(entry.code, `${key} entry ${JSON.stringify(entry)}`).toBe(expectedCode);
        }
      }
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Sanitizer round trip: what the prompt shows, the code keeps
// ═══════════════════════════════════════════════════════════════════════════

// A complete, resolved AI response that needs no further validation (read
// operations with a target id are exempt from the constraints/spec checks), so
// the only thing under test is what validateAIResolvedResult does with the
// warnings/errors entries. Same shape as intent-resolution-ai-warning-sanitization.test.ts.
function aiResponse(overrides: Record<string, unknown>): IntentResolutionResult {
  return {
    resolved: true,
    confidence: 0.95,
    // All three numbers: an empty entityConfidence fails the output schema and is removed at ingress (issue #313).
    entityConfidence: { location: 0.95, serviceType: 0.95, spec: 0.95 },
    operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 0.95, reason: 'inferred', target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } },
    ...overrides,
  } as unknown as IntentResolutionResult;
}

describe('intent-resolution prompt — examples survive validateAIResolvedResult (sanitizer round trip)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('the prompt\'s own CONFIDENCE_TOO_LOW error example is retained, not dropped as malformed', () => {
    const found = exampleEntry('errors', 'CONFIDENCE_TOO_LOW');
    expect(found, 'the prompt has no CONFIDENCE_TOO_LOW errors[] example to round-trip').toBeDefined();

    const result = validateAIResolvedResult(aiResponse({ resolved: false, errors: [found!.entry] }), mockLogger, 'req-prompt-roundtrip-error');

    expect(result.errors).toEqual([found!.entry]);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  test('the prompt\'s own AI_SEMANTICALLY_REASONED warning example is retained, not dropped as malformed', () => {
    const found = exampleEntry('warnings', 'AI_SEMANTICALLY_REASONED');
    expect(found, 'the prompt has no AI_SEMANTICALLY_REASONED warnings[] example to round-trip').toBeDefined();

    const result = validateAIResolvedResult(aiResponse({ warnings: [found!.entry] }), mockLogger, 'req-prompt-roundtrip-warning');

    expect(result.warnings).toEqual([found!.entry]);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  // Generic guard so any future example (not just the two above) cannot
  // advertise a shape the sanitizer drops. Holds today for the existing
  // LOCATION_NOT_PROVIDED example.
  test('every errors[] / warnings[] entry shown anywhere in the prompt is retained by the sanitizer', () => {
    const arrays = shownArrays(PROMPT);
    expect(arrays.length).toBeGreaterThan(0);
    for (const { key, entries } of arrays) {
      const input = key === 'errors'
        ? aiResponse({ resolved: false, errors: entries })
        : aiResponse({ warnings: entries });
      const result = validateAIResolvedResult(input, mockLogger, `req-prompt-roundtrip-all-${key}`);
      expect(result[key], `${key} example ${JSON.stringify(entries)}`).toEqual(entries);
    }
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// resolution-reasoning-summary: the optional interpretedQuery field
// ═══════════════════════════════════════════════════════════════════════════

/** Prose paragraphs of the Output Format section that talk about `interpretedQuery`. */
const interpretedQueryParagraphs = (): string[] =>
  paragraphs(prose(section(PROMPT, 'Output Format'))).filter((p) => p.includes('interpretedQuery'));

describe('intent-resolution prompt — interpretedQuery (resolution-reasoning-summary)', () => {
  describe('Positive Cases', () => {
    test('describes the field in the Output Format section', () => {
      expect(interpretedQueryParagraphs().length).toBeGreaterThan(0);
    });

    test('says it is optional and to include it only when the AI had to reason about the input', () => {
      const text = interpretedQueryParagraphs().join('\n');

      expect(text).toMatch(/optional/i);
      expect(text).toMatch(/only when/i);
      expect(text).toMatch(/reason/i);
    });

    test('says it is a single line of at most 200 characters of letters, digits, spaces and basic punctuation', () => {
      const text = interpretedQueryParagraphs().join('\n');

      expect(text).toMatch(/single line/i);
      expect(text).toMatch(/200 characters/i);
      expect(text).toMatch(/letters, digits, spaces/i);
    });

    test('says the rewrite is for display and is not used to build the request', () => {
      const text = interpretedQueryParagraphs().join('\n');

      expect(text).toMatch(/display/i);
      expect(text).toMatch(/not used to build the request/i);
    });

    test('every interpretedQuery value an example shows is itself safe display text', () => {
      const shown = fencedBlocks(PROMPT).flatMap((block) => Array.from(block.matchAll(/"interpretedQuery"\s*:\s*"([^"]*)"/g), (m) => m[1]));

      expect(shown.length).toBeGreaterThan(0);
      for (const value of shown) expect(isSafeDisplayText(value), value).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('does not name the retired INPUT_TYPO_CORRECTED reason in the new text', () => {
      expect(interpretedQueryParagraphs().length).toBeGreaterThan(0);
      expect(interpretedQueryParagraphs().join('\n')).not.toContain('INPUT_TYPO_CORRECTED');
      expect(PROMPT).not.toContain('INPUT_TYPO_CORRECTED');
    });

    test('keeps the project vocabulary: the new text never says "corrected" or "regex"', () => {
      expect(interpretedQueryParagraphs().length).toBeGreaterThan(0);
      expect(interpretedQueryParagraphs().join('\n')).not.toMatch(/corrected|regex/i);
    });

    test('an AI result without the field is processed exactly as before', () => {
      const withoutField = aiResponse({});

      const result = validateAIResolvedResult(withoutField, mockLogger, 'req-no-interpreted-query');

      expect(result).toBe(withoutField);
      expect(result).not.toHaveProperty('interpretedQuery');
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// OpenSpec change service-own-submit-override-warning: the submit override is the service's to report
// ═══════════════════════════════════════════════════════════════════════════

/**
 * The retired instruction: a sentence that tells the AI to add / write / emit / report / note a warning (or the
 * override) for the submit-versus-draft conflict. The service reports that override itself, on every path, so the
 * prompt must not ask for it. The detector looks at prose sentences, not at examples.
 */
const INSTRUCTS = /\b(?:add|adds|write|writes|emit|emits|include|includes|report|reports|note|notes|flag|flags|raise|raises)\b/i;
const MENTIONS_OVERRIDE_REPORT = /\boverrid\w*\b[^.]*\bwarning\b|\bwarning\b[^.]*\boverrid\w*\b|\bSUBMIT_OVERRIDE\b|\bNL_DRAFT_OVERRIDDEN\b/i;
const NEGATED = /\b(?:do not|don't|never|not)\b/i;

/** Sentences that tell the AI to report the override, and are not a negation of it. */
function overrideReportInstructions(text: string): string[] {
  return sentences(prose(text)).filter((s) => INSTRUCTS.test(s) && MENTIONS_OVERRIDE_REPORT.test(s) && !NEGATED.test(s));
}

/** The "Submit precedence" paragraph of the Draft Detection section. */
const submitPrecedence = (): string => paragraphs(prose(section(PROMPT, 'Draft Detection'))).find((p) => p.startsWith('**Submit precedence:**')) ?? '';

describe('prompt-contract helpers for the submit override (guard the checks below against silently matching nothing)', () => {
  test('the detector flags the exact retired sentence', () => {
    const retired = 'If an explicit `submit: true` contradicts an NL draft request, still set `draftDetectedInNLP: true` and add a `SUBMIT_OVERRIDE` warning.';

    expect(overrideReportInstructions(retired)).toHaveLength(1);
  });

  test.each([
    'If an explicit `submit: true` contradicts an NL draft request, still set `draftDetectedInNLP: true`; do not add a warning for the override, the service reports it.',
    'Do not add a SUBMIT_OVERRIDE warning.',
    'Set `draftDetectedInNLP: true` when a draft keyword is present.',
  ])('the detector accepts a rewrite that does not ask for the report: %s', (rewrite) => {
    expect(overrideReportInstructions(rewrite)).toHaveLength(0);
  });

  test('the Submit precedence paragraph of the Draft Detection section is found', () => {
    expect(submitPrecedence(), 'expected a "**Submit precedence:**" paragraph in the Draft Detection section').not.toBe('');
  });
});

describe('intent-resolution prompt — the service reports the submit override (resolution-reasoning-summary)', () => {
  describe('Positive Cases: the draft flag and the precedence rule are unchanged', () => {
    test('says an explicit submit overrides the NL inference in both directions and is used for requestBody.submit', () => {
      const text = submitPrecedence();

      expect(text).toMatch(/explicit `submit`/);
      expect(text).toMatch(/overrides/i);
      expect(text).toMatch(/both directions/i);
      expect(text).toMatch(/requestBody\.submit/);
    });

    test('says submit is inferred from the draft keywords only when it was not provided', () => {
      const text = submitPrecedence();

      expect(text).toMatch(/only when `submit` is not provided/i);
      expect(text).toMatch(/draft keyword/i);
    });

    test('still tells the AI to set draftDetectedInNLP: true for a draft keyword, and when an explicit submit: true contradicts it', () => {
      const detection = prose(section(PROMPT, 'Draft Detection'));

      expect(detection).toMatch(/set `draftDetectedInNLP: true`/);
      expect(submitPrecedence()).toMatch(/submit: true` contradicts an NL draft request, still set `draftDetectedInNLP: true`/);
    });

    test('tells the AI the service reports the override, so it adds no warning for it', () => {
      expect(submitPrecedence()).toMatch(/do not add a warning for the override/i);
      expect(submitPrecedence()).toMatch(/the service reports it/i);
    });
  });

  describe('Negative Cases: the prompt no longer asks the AI for the report', () => {
    test('no sentence tells the AI to add, write or note a warning for the override', () => {
      expect(overrideReportInstructions(PROMPT)).toEqual([]);
    });

    test('names neither SUBMIT_OVERRIDE nor NL_DRAFT_OVERRIDDEN, in prose or in an example', () => {
      expect(PROMPT).not.toContain('SUBMIT_OVERRIDE');
      expect(PROMPT).not.toContain('NL_DRAFT_OVERRIDDEN');
    });

    test('no example shows a warning for the override', () => {
      const reasons = shownArrays(PROMPT)
        .filter((shown) => shown.key === 'warnings')
        .flatMap((shown) => (shown.entries ?? []).map((entry) => String(entry?.reason)));

      expect(reasons.join(' ')).not.toMatch(/OVERRID/i);
    });

    test('renders the same for an explicit submit of true, false and none', () => {
      for (const submit of [true, false, undefined]) {
        const rendered = loadPrompt('intent-resolution', { intent: 'save as draft: create lb in Sydney', submit });

        expect(rendered).not.toContain('SUBMIT_OVERRIDE');
        expect(overrideReportInstructions(rendered)).toEqual([]);
      }
    });
  });
});
