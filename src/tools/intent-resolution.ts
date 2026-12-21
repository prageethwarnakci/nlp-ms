/**
 * Intent Resolution Tool
 *
 * MCP tool that converts natural language instructions into structured
 * POST /intentManagement/v5/intent request bodies.
 *
 * Pipeline: Vague Check → Normalize → Spec Match → Construct
 *
 * KB dependencies:
 *   - resolution-config.md  — entity aliases, defaults, field patterns
 *   - spec-identity-catalogue.md — intentSpecification IDs/specKeys/IRIs
 *     (temporary until OAS-driven spec resolution is available)
 *
 * Validation (capability, redundancy, location semantics) is II MS's
 * responsibility — the NLP layer only does syntactic resolution.
 */

import { z } from 'zod';
import { Logger } from '../core/error-handling';
import { NlpMs } from '../core/index';
import { loadPrompt } from '../core/shared-prompt-loader';
import { searchKnowledgeBase } from './manage-knowledge';
import { KnowledgeSearchResultItem } from '../core/knowledge-types';
import type { AITool, ToolExecutor, ToolLoopConfig } from '../core/ai-provider.interface';
import { toolLoopWithRetry } from '../core/tool-loop-retry';
import { boundAiText, MAX_AI_IDENTIFIER_LENGTH, MAX_AI_TEXT_LENGTH, safeErrorText } from '../core/safe-error-text';
import { errorStackFrames } from '../core/stack-frames';
import { boundedErrorClass, logUnexpectedError, MAX_LOGGED_ERROR_TEXT_LENGTH, unexpectedErrorMessage } from '../core/unexpected-error';
import { MultiDomainResolver, detectAliasCollisions, detectSpecPatternCollisions, AliasCollision, type Specification } from './service-type-registry';
import { classifyOperation, checkAiOperationObject, extractTypedDraftIds, extractTypedTargetIds, isConfidenceInRange, isUnsupportedRequest, operationObjectTypes, sanitizeAiOperationCandidates, OperationClassification, OperationCandidate, OperationClass } from './operation-classifier';
import { signConfirmation, getConfirmationSecret } from './confirmation-tokens';
import { buildConfirmationBody, targetIdMissing, targetIdOf, targetIdPathProblem } from './operation-dispatcher';
import { signDispatchVerdict, type VerdictHolds } from './dispatch-verdict';
import { getOperationMeta, type OperationMeta } from './operation-catalogue';
import { buildSpecificationRequestBody, buildSpecActivationBody } from './spec-body-builder';
import { randomUUID } from 'crypto';
import { auditResolution } from '../db/audit-repository';
import { getCurrentCallerId } from '../interfaces/request-context';
import { jsonTypeOf, MAX_INTENT_LENGTH, MAX_SESSION_ID_LENGTH } from '../interfaces/request-limits';
import type { ResolutionAuditData } from '../db/audit-types';
import {
  TARGETS_COMPARED_FIELDS,
  CONSTRAINTS_COMPARED_FIELDS,
  SEMANTIC_AI_STATUSES,
  DETERMINISTIC_STATUSES,
  OPERATION_STATUSES,
  SERVICE_TYPE_STATUSES,
  LOCATION_STATUSES,
  VERIFICATION_STATES,
  SERVICE_OWNED_WARNING_REASONS,
  stripAiServiceFields,
  logDroppedServiceWarnings,
  snapshotDeterministic,
  applyReasoningFields,
  applyInterpretedGuidance,
  compareReadingForDispatch,
  inconsistentBodyFieldsForDispatch,
  operationContradictedForDispatch,
  specNotInCatalogueForDispatch,
  specServiceTypeDomainMismatchForDispatch,
  SPECIFICATION_AUTHORING_OPERATIONS,
  type BodyConsistencyField,
  type PreferencesContext,
  type ReasoningContext,
  type ReasoningSummary,
  type ResolutionVerification,
  type SpecDomain,
} from './intent-reasoning-summary';

// ── Tool Metadata ────────────────────────────────────────────────────────────

export const RESOLVE_INTENT_TOOL_NAME = 'resolveIntent';
export const RESOLVE_INTENT_TOOL_DESCRIPTION =
  'Convert natural language intent instructions into structured POST /intentManagement/v5/intent request bodies. ' +
  'Resolves intentSpecification.id and expression.iri from the knowledge base, extracts entities (location, targets, ' +
  'service type) from the natural language, populates defaults from resolution-config, and constructs ' +
  'the complete API request. Detects draft intent from NLP keywords. ' +
  'Returns refinement guidance when the intent is ambiguous.';

const MISSING_INTENT_GUIDANCE =
  'The `intent` field is required and must be a non-empty string.';

/**
 * The longest `intent` resolveIntent accepts, 2,000 characters (GitHub issue #318). Defined in
 * src/interfaces/request-limits.ts beside the other input limits, where tool traces also apply it (issue #345, design
 * D8), and re-exported here for the modules and tests that import it from this tool.
 */
export { MAX_INTENT_LENGTH };

export const RESOLVE_INTENT_TOOL_INPUT_SCHEMA = {
  intent: z
    .string()
    .min(1)
    .describe(
      'Natural language intent instruction, e.g. "provision surgical slice in Sydney with 99.99% availability"'
    ),
  submit: z
    .boolean()
    .optional()
    .describe('Lifecycle for the IC-MS request body. Omit to infer from the NLP (draft keywords → false, otherwise true). When set explicitly, overrides the NLP inference in both directions.'),
  sessionId: z
    .string()
    .optional()
    .describe('Opaque correlation ID, echoed back unchanged in the response. Not yet a refinement store — no state is carried across calls; reserved for future multi-turn support.'),
};

// ── Types ────────────────────────────────────────────────────────────────────

export interface ResolveIntentInput {
  intent: string;
  submit?: boolean;
  sessionId?: string;
}

/**
 * Key of the marker an OPERATION_DIVERGENCE warning carries when its text offers override:true: the deterministic path
 * classified no operation, or 'unknown' (OpenSpec change sign-dispatch-verdict-and-single-use-tokens, issue #237 Phase 2,
 * design D3). Set by the one producer of that warning, in mergeResults, and read by gatingWarningOffersOverride, so the text
 * and the override check follow one decision. A warning without it does not offer an override (fail closed). A symbol key
 * for the reason HELD_AI_GUIDANCE is one: a spread copies it, JSON.stringify ignores it, and the AI cannot write it.
 */
export const OFFERS_OVERRIDE: unique symbol = Symbol('offersOverride');

export interface ResolutionError {
  code: string;
  reason: string;
  message: string;
  httpStatus: number;
  /** See OFFERS_OVERRIDE. Never serialised. */
  [OFFERS_OVERRIDE]?: true;
}

/**
 * Explicit grounding status for `EntityConfidence.location`, set only by
 * regex's deterministic KB-alias check (AI has no equivalent lookup and never
 * sets this). 'grounded' = exact alias match (location=1.0). 'unverified' = a
 * phrase was extracted but not found in KB aliases (location=0.85) — II MS
 * validates it downstream. 'absent' = no location phrase at all (location=0.0).
 * Exists because a bare 0.85 reads misleadingly like "85% confident" when it's
 * actually a categorical unvalidated state, not a probability.
 */
export type LocationGroundingStatus = 'grounded' | 'unverified' | 'absent';

export interface EntityConfidence {
  location: number;     // 0-1: how well the location matched KB aliases
  serviceType: number;  // 0-1: how well the service type matched KB aliases
  spec: number;         // 0-1: how well the spec matched (regex in KB chunks)
  locationStatus?: LocationGroundingStatus;
}

/**
 * One domain that matched the intent with high confidence. When more than one
 * is present the intent is ambiguous: NLP detects the competing options (only
 * NLP has the raw NLP), but the decision of how to resolve the ambiguity
 * (reject / prompt / pick) is policy that a caller may override. NLP's default
 * is to refine, but it always surfaces the full candidate set so a downstream
 * orchestrator can apply its own threshold instead of being trapped behind a
 * boolean.
 */
export interface IntentCandidate {
  domainKey: string;     // KB domain the match came from (e.g. "load-balancer")
  serviceType: string;   // canonical service type from that domain's defaults
  matchedAlias: string;  // the alias text in the NLP that triggered the match
  confidence: number;    // 0-1 match confidence for this domain
}

/**
 * Key of the slot that holds the AI model's own top-level `guidance` apart from the guidance the service writes (OpenSpec
 * service-guidance-wins-over-ai-guidance, issue #270). validateAIResolvedResult moves the AI's bounded sentence here, so
 * `guidance` holds only service text through the merge and the gates, and every check that writes a service sentence
 * "only when no guidance is set" reads "no service sentence yet". releaseHeldAiGuidance puts the held sentence into
 * `guidance` at the end only if the service wrote none. A symbol key on purpose: an object spread copies it, so it follows
 * the result exactly where `guidance` used to, and JSON.stringify ignores it, so it never reaches the response, the audit
 * row or a log line. The AI cannot write it (a JSON key is a string).
 */
export const HELD_AI_GUIDANCE: unique symbol = Symbol('heldAiGuidance');

/**
 * Key of the slot where validateAIResolvedResult records what it removed when none of the AI's top-level `candidates` was
 * kept: a type and a count, never content (OpenSpec check-ai-domain-candidates-at-ingress, D6). The ambiguity merges read it
 * for the kept side, so their `Domain candidates incomplete` line (#294) still says what the AI wrote and which list was
 * returned. A symbol key for the reason HELD_AI_GUIDANCE is one: a spread copies it, JSON.stringify ignores it.
 */
export const AI_DOMAIN_CANDIDATES_REMOVED: unique symbol = Symbol('aiDomainCandidatesRemoved');

/** What the ingress check removed: the type the AI wrote, and its length when it was a list. */
export interface RemovedDomainCandidates {
  receivedType: string;
  receivedCount?: number;
}

export interface IntentResolutionResult {
  resolved: boolean;
  refinementNeeded?: boolean;
  ambiguous?: boolean;            // multiple domains matched with high confidence
  candidates?: IntentCandidate[]; // the competing high-confidence domains
  /**
   * Operation-first classification (design doc §4): which IC-MS / ID-MS
   * operation the NLP is asking for. Attached additively to every result — it is
   * the embryo of the operation-first contract and the input to the (future)
   * dispatch half. Resolve-only: no side effects, no store lookup.
   */
  operation?: OperationClassification;
  /**
   * Dispatch readiness (M3 gating). For write operations (in-scope creates/conditionals/destructives),
   * contains the confirmation token and body. For reads/out-of-scope: ready=false.
   * Caller must pass confirmationToken back when invoking dispatchIntent.
   */
  dispatch?: {
    ready: boolean;              // true if operation is in-scope write, ready for dispatch gate
    confirmationToken?: string;  // HMAC-SHA256 token; caller passes back with dispatch request
    confirmationBody?: unknown;  // the request that will be sent (for caller preview)
    /**
     * The signed dispatch verdict (issue #237 Phase 2, src/tools/dispatch-verdict.ts): `ready`, the holds and which of them
     * refuse an override, bound to this operation, target ids and request body, with an issue time. dispatchIntent reads
     * readiness from it and from nothing else the caller posts. Absent when DISPATCH_TOKEN_SECRET is unset.
     */
    verdict?: string;
  };
  /** M4: set when the resolved operation is ambiguous (multiple candidates) */
  operationCandidates?: Array<{ operation: string; reason?: string; confidence: number }>;
  /** M4: set when submitExistingDraft is resolved but no draft ID was provided */
  renegotiationNeeded?: boolean;
  renegotiationReason?: string;
  guidance?: string;
  /** The AI's bounded guidance, held aside until the end of the handler; never serialised. See HELD_AI_GUIDANCE. */
  [HELD_AI_GUIDANCE]?: string;
  /** What the ingress check removed of the AI's `candidates`, for the ambiguity merges' log; never serialised. */
  [AI_DOMAIN_CANDIDATES_REMOVED]?: RemovedDomainCandidates;
  /**
   * The AI path's rewrite of the whole query, set by the service only when the AI had to reason
   * about the input and the rewrite is safe display text that differs from the query. Display
   * only: never used to build `requestBody`. See intent-reasoning-summary.ts.
   */
  interpretedQuery?: string;
  /**
   * The query as received, verbatim (the text `requestBody.humanExpression` carries), set by the service
   * beside `interpretedQuery`: present exactly when it is. Never taken from the AI, never copied into
   * `guidance`, a warning message or a log line. See intent-reasoning-summary.ts.
   */
  originalQuery?: string;
  /** Set by the service (never by the AI) whenever `interpretedQuery` is present. */
  interpretedQueryVerified?: boolean;
  /** Which resolution paths succeeded, computed by the service from the paths' outcomes. */
  reasoning?: ReasoningSummary;
  /**
   * Per field, whether the deterministic path confirms the returned reading: verified, contradicted or unverified, plus an
   * overall state (OpenSpec change verify-ai-reading-per-field, issue #236). Set by the service only, when the AI path resolved
   * and the result is resolved. See buildVerification in intent-reasoning-summary.ts. The specification and the service type
   * are compared in every copy the result carries: the top-level `specification.specId` and `constraints.serviceType`, and the
   * request body's `intentSpecification.id`, `expression.iri` and `expression.expressionValue.context.constraints.serviceType`
   * (issue #374, OpenSpec change compare-request-body-ids-in-verification), since the body is what the verdict signs and
   * dispatchIntent sends. The dispatch decision never reads this key, but the comparison behind it gates (issue #347): the
   * handler recomputes it and a contradicted specification or service type adds the VERIFICATION_CONTRADICTED hold
   * (applyVerificationContradictions).
   */
  verification?: ResolutionVerification;
  draftDetectedInNLP?: boolean;
  confidence?: number;
  entityConfidence?: EntityConfidence;
  requestBody?: Record<string, unknown>;
  specification?: {
    specId: string;
    specKey: string;
    expressionIri: string;
    activeVersion?: string;
  };
  constraints?: {
    locationId: string;
    serviceType: string;
    serviceClass: string;
    priority: string;
    redundancyRequired: boolean;
  };
  targets?: Record<string, number>;
  warnings?: ResolutionError[];
  errors?: ResolutionError[];
  sessionId?: string;
  /** PRD #40: this resolveIntent call's audit-trail correlation id. Round-tripped
   *  unchanged by the caller as part of `resolveResult` on a later dispatchIntent
   *  call, so the dispatch's audit row can correlate back to this resolution. */
  requestId?: string;
}

// MCP structured-output schema (ToolSchema.outputSchema) mirroring
// IntentResolutionResult. The highest-risk of the three tools schema'd for
// this PRD: requestBody is a UNION (Intent-shaped or IntentSpecification-
// shaped, per spec-creation-nlp) — modeled here as a permissive
// z.record(z.string(), z.unknown()) rather than a tight union, since the
// two body-builders (intentRegexResolution's Intent path and
// buildSpecCreationResult) are the real source of truth for that shape,
// not the MCP layer. Every other field mirrors the interface's exact
// optionality — over-tightening this schema is the most likely way this
// PRD breaks resolveIntent in production, since it's the highest-traffic
// tool. See mcp-structured-output-prd.txt.
// `reason` is a plain string, not a runtime-validated enum — the known
// dispatch-gating values (see DISPATCH_GATING_WARNING_REASONS, which gates
// dispatch on any of them) are: OPERATION_DIVERGENCE, LOCATION_DIVERGENCE,
// PREFERENCE_DIVERGENCE, TARGETS_DIVERGENCE, CONSTRAINTS_DIVERGENCE,
// LOCATION_NOT_GROUNDED (PRD #64 — fires even without disagreement), and
// DOMAIN_AMBIGUITY_DIVERGENCE (PRD #68 — one path resolved a domain-selection
// ambiguity confidently while the other flagged competing candidates), and
// AI_ONLY_UNCORROBORATED (change harden-ai-only-dispatch-gate — a write resolved
// by the AI path alone that no other gating warning already holds back; change
// ai-only-hold-requires-matching-operation — also a read/destructive AI-only result that the
// deterministic classification does not corroborate with the same operation and target id), and
// VERIFICATION_CONTRADICTED (change hold-on-contradicted-verification, issue #347 — the deterministic reading
// contradicts the specification or service type the result returns, its specKey included since issue #391; no
// override lifts it), and REQUEST_BODY_INCONSISTENT (change close-contradicted-reading-gaps, issue #388 — where the
// deterministic path has no specification or service type, the request body does not carry the one the result's
// own top level returns; no override lifts it), and SPEC_NOT_IN_CATALOGUE (change hold-spec-identity-outside-catalogue,
// issue #407 — where the deterministic path has no specification, the result's own top-level specification id, key and
// IRI are not together one row of the specification catalogue; no override lifts it), and SPEC_SERVICE_TYPE_DOMAIN_MISMATCH
// (change hold-service-type-outside-spec-domain, issue #430 — where the deterministic path has no specification and the
// result's own specification IS one catalogue row, its top-level service type is not one of the domain of that row; no
// override lifts it, and it never sits beside SPEC_NOT_IN_CATALOGUE). The change of #388 adds an
// OPERATION_DIVERGENCE that no override lifts
// for a contradicted operation the merge did not report (issue #378: the AI-only and domain-ambiguity merges).
// VERIFICATION_CONTRADICTED_ADVISORY (change hold-on-contradicted-verification) names a contradicted location that
// no LOCATION_DIVERGENCE already reports; it does not gate dispatch. Since issue #378 it never names the operation.
// AI_PATH_FAILED/DETERMINISTIC_PATH_FAILED/SUBMIT_OVERRIDE are single-path-failure/
// override warnings, not divergences, and do not gate dispatch. (SUBMIT_OVERRIDE is the `code` of the
// override report whose reason is NL_DRAFT_OVERRIDDEN.)
// DETERMINISTIC_PATH_PARTIAL (change warn-partial-deterministic-and-show-original-query) is a
// non-gating single-path warning too: the deterministic path resolved the query but only in part
// (reasoning.deterministic FAILED). applyReasoningFields (intent-reasoning-summary.ts) appends it after
// the merge, with a static message over the three reasoning statuses. It never co-occurs with
// DETERMINISTIC_PATH_FAILED, which means the deterministic path resolved nothing. The service owns the
// reason: a warning the AI writes with it is dropped (stripAiServiceFields), whatever its message.
// AI_VALUE_UNCORROBORATED is a stronger-severity companion to
// TARGETS_DIVERGENCE/CONSTRAINTS_DIVERGENCE — it additionally fires when AI's
// diverging value also fails to match the hardcoded fallback default, and
// does not gate dispatch on its own (the paired divergence warning already does).
// Who writes which (changes drop-ai-forged-service-warning-reasons and service-own-submit-override-warning):
// every reason named above, the SUBMIT_OVERRIDE override report (reason NL_DRAFT_OVERRIDDEN) included, is
// computed by the service and owned by it. The service writes the override report itself on every path that
// returns a resolved result with a boolean requestBody.submit (applySubmitOverrideWarning), and the AI prompt
// no longer asks for it. A warning the AI writes with an owned reason is dropped from its JSON before the
// merge pushes the service's own (validateAIResolvedResult). The full set is SERVICE_OWNED_WARNING_REASONS in
// intent-reasoning-summary.ts; it also holds TARGET_QUALIFIER_UNPARSED and the knowledge-base hygiene reasons
// ALIAS_COLLISION and SPEC_PATTERN_COLLISION. AI_SEMANTICALLY_REASONED is the AI's own and is never dropped.
const RESOLUTION_ERROR_SCHEMA = z.object({
  code: z.string(),
  reason: z.string(),
  message: z.string(),
  httpStatus: z.number(),
});

export const RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA = {
  resolved: z.boolean(),
  refinementNeeded: z.boolean().optional(),
  ambiguous: z.boolean().optional(),
  candidates: z.array(z.object({
    domainKey: z.string(),
    serviceType: z.string(),
    matchedAlias: z.string(),
    confidence: z.number(),
  })).optional(),
  operation: z.object({
    service: z.enum(['ic-ms', 'id-ms']),
    operation: z.string(),
    operationClass: z.string(),
    inScope: z.boolean(),
    confidence: z.number(),
    confidenceReason: z.string().optional(),
    // `id` (GitHub issue #328, an explicit additive MCP schema change): the dispatcher reads it first (targetIdOf), an AI answer can
    // write it, and getIntentReport carries its report id in it. dispatchIntent's MCP input reuses this object, whose unknown keys
    // the parse removes, so without it an `id` resolveIntent returned was lost on the way back.
    target: z.object({
      id: z.string().optional(),
      intentId: z.string().optional(),
      draftId: z.string().optional(),
      specId: z.string().optional(),
    }).optional(),
    candidates: z.array(z.object({
      operation: z.string(),
      confidence: z.number(),
      reason: z.string().optional(),
    })).optional(),
    reason: z.string().optional(),
  }).optional(),
  dispatch: z.object({
    ready: z.boolean(),
    confirmationToken: z.string().optional(),
    confirmationBody: z.unknown().optional(),
    // Additive (issue #237 Phase 2): the signed dispatch verdict. In the schema because a nested z.object strips unknown keys,
    // and dispatchIntent's MCP input reuses this schema.
    verdict: z.string().optional(),
  }).optional(),
  operationCandidates: z.array(z.object({
    operation: z.string(),
    reason: z.string().optional(),
    confidence: z.number(),
  })).optional(),
  renegotiationNeeded: z.boolean().optional(),
  renegotiationReason: z.string().optional(),
  guidance: z.string().optional(),
  // Set by the service only (intent-reasoning-summary.ts), never taken from the AI's output. All four
  // are optional additions: a result without them stays valid.
  interpretedQuery: z.string().optional(),
  originalQuery: z.string().optional(),
  interpretedQueryVerified: z.boolean().optional(),
  reasoning: z.object({
    semanticAi: z.enum(SEMANTIC_AI_STATUSES),
    deterministic: z.enum(DETERMINISTIC_STATUSES),
    operation: z.enum(OPERATION_STATUSES).optional(),
    serviceType: z.enum(SERVICE_TYPE_STATUSES),
    location: z.enum(LOCATION_STATUSES),
  }).optional(),
  // Set by the service only (buildVerification, OpenSpec change verify-ai-reading-per-field, issue #236), never taken from the
  // AI's output; optional and additive: omitted with no AI, when the AI path failed, for an unresolved result and whenever
  // `reasoning` is omitted. The dispatch decision never reads this key; it acts on the same comparison, recomputed, through the
  // VERIFICATION_CONTRADICTED warning (change hold-on-contradicted-verification, issue #347).
  verification: z.object({
    overall: z.enum(VERIFICATION_STATES),
    operation: z.enum(VERIFICATION_STATES),
    serviceType: z.enum(VERIFICATION_STATES),
    location: z.enum(VERIFICATION_STATES),
    specification: z.enum(VERIFICATION_STATES),
  }).optional(),
  draftDetectedInNLP: z.boolean().optional(),
  confidence: z.number().optional(),
  entityConfidence: z.object({
    location: z.number(),
    serviceType: z.number(),
    spec: z.number(),
    locationStatus: z.enum(['grounded', 'unverified', 'absent']).optional(),
  }).optional(),
  // Permissive on purpose — see comment above. Never a tight union.
  requestBody: z.record(z.string(), z.unknown()).optional(),
  specification: z.object({
    specId: z.string(),
    specKey: z.string(),
    expressionIri: z.string(),
    activeVersion: z.string().optional(),
  }).optional(),
  constraints: z.object({
    locationId: z.string(),
    serviceType: z.string(),
    serviceClass: z.string(),
    priority: z.string(),
    redundancyRequired: z.boolean(),
  }).optional(),
  targets: z.record(z.string(), z.number()).optional(),
  warnings: z.array(RESOLUTION_ERROR_SCHEMA).optional(),
  errors: z.array(RESOLUTION_ERROR_SCHEMA).optional(),
  sessionId: z.string().optional(),
  requestId: z.string().optional(),
};

/**
 * Policy controlling how ambiguity is detected. Kept separate from the
 * detection logic so different orchestrators (a graded LLM, II MS, a calling
 * agent) can apply their own threshold rather than inheriting the regex
 * scorer's binary view. Nothing here is hardcoded at the call site: the default
 * is env-overridable and every consumer may pass its own policy.
 */
export interface AmbiguityPolicy {
  /** A domain match at or above this confidence counts toward ambiguity. */
  highConfidenceThreshold: number;
}

export const DEFAULT_AMBIGUITY_THRESHOLD = 0.9;

/**
 * Resolve the effective ambiguity policy. Precedence: explicit override →
 * INTENT_AMBIGUITY_THRESHOLD env var → built-in default.
 */
export function getAmbiguityPolicy(overrides?: Partial<AmbiguityPolicy>): AmbiguityPolicy {
  const envValue = process.env.INTENT_AMBIGUITY_THRESHOLD;
  const envThreshold = envValue !== undefined ? Number(envValue) : undefined;
  const highConfidenceThreshold =
    overrides?.highConfidenceThreshold ??
    (envThreshold !== undefined && !Number.isNaN(envThreshold)
      ? envThreshold
      : DEFAULT_AMBIGUITY_THRESHOLD);
  return { highConfidenceThreshold };
}

export const DEFAULT_TOOL_LOOP_MAX_ITERATIONS = 8;

/**
 * Resolve the effective AI tool-loop iteration cap. Precedence: explicit
 * override → INTENT_TOOL_LOOP_MAX_ITERATIONS env var → built-in default.
 * The loop is demand-driven (stopWhen: stepCountIs stops the moment the
 * model returns a final answer with no more tool calls) — this cap only
 * matters for the worst case that never converges, so a misconfigured env
 * value must never silently produce a broken cap (0, negative, or
 * fractional would break or degrade the loop); any such value falls back
 * to the default instead.
 */
export function getToolLoopMaxIterations(override?: number): number {
  if (override !== undefined) return override;
  const envValue = process.env.INTENT_TOOL_LOOP_MAX_ITERATIONS;
  const parsed = envValue !== undefined ? Number(envValue) : undefined;
  return parsed !== undefined && Number.isInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_TOOL_LOOP_MAX_ITERATIONS;
}

interface McpToolResponse {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: unknown;
}

// ── AI Tool Definition for KB Search ─────────────────────────────────────────

const SEARCH_KB_TOOL: AITool = {
  name: 'search_knowledge_base',
  description:
    'Search the knowledge base for intent resolution data: resolution-config.md (aliases, patterns, defaults) ' +
    'and spec-identity-catalogue.md (spec IDs, specKeys, and IRIs).',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Natural language search query for the knowledge base',
      },
    },
    required: ['query'],
  },
};

// ── KB Search Executor ───────────────────────────────────────────────────────

// Exported for unit testing (intent-resolution-kb-search-filter-regression.test.ts);
// only wired into the tool loop below.
export async function kbSearchExecutor(
  _toolName: string,
  input: unknown
): Promise<{ chunks: KnowledgeSearchResultItem[]; query: string }> {
  const { query } = input as { query: string };
  // rerank: false (issue #145 follow-up) -- every chunk goes to the model as
  // tool output and nothing here reads rerankScore, so reranking 5 chunks
  // only adds 7-30s per iteration (3-4 per resolution) on gpt-5-mini.
  // askQueries and manageKnowledge search keep the default (reranked).
  const result = await searchKnowledgeBase({ query, limit: 5, rerank: false });
  return {
    chunks: result.chunks || [],
    query,
  };
}

// ── Response Helpers ─────────────────────────────────────────────────────────

export function parseAIResponse(finalMessage: string): IntentResolutionResult {
  // Prefer the LAST fenced ```json code block when one or more exist.
  // claude-haiku-4.5's chain-of-thought reasoning sometimes shows an
  // intermediate JSON-like snippet mid-explanation (e.g. a partial object
  // while reasoning through defaults) before the real, complete answer in a
  // final fenced block. The naive first-`{`-to-last-`}` regex below spans
  // BOTH fragments plus all the prose/markdown between them, producing
  // invalid JSON — confirmed live 2026-07-22 as the dominant cause of
  // PARSE_FAILURE. The final answer is reliably the LAST fenced block when
  // one exists.
  const fencedBlocks = [...finalMessage.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  if (fencedBlocks.length > 0) {
    try { return JSON.parse(fencedBlocks[fencedBlocks.length - 1][1].trim()); } catch { /* fall through */ }
  }
  const jsonMatch = finalMessage.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try { return JSON.parse(jsonMatch[0]); } catch { /* fall through */ }
  }
  return {
    resolved: false,
    errors: [{ code: 'INTERNAL_ERROR', reason: 'PARSE_FAILURE', message: 'Failed to parse AI resolution response.', httpStatus: 500 }],
  };
}

/**
 * parseAIResponse only checks that the response is valid JSON — it doesn't
 * verify the JSON is internally consistent. The Copilot backend can return
 * syntactically valid JSON that claims resolved:true while omitting the
 * fields a real resolution requires (seen live: serviceType/specId absent
 * despite resolved:true). Trusting resolved:true at face value would return
 * that corrupted "success" straight to the caller. Downgrade to a failure
 * here so the normal AI-failed/regex-succeeded and both-failed merge paths
 * (which already backfill from regex) handle it instead of silently shipping
 * incomplete data.
 *
 * locationId is deliberately NOT checked: an empty string locationId on a
 * resolved:true result is a legitimate flow-through state (location omitted
 * from the intent, left for II-MS to require/validate) — see "resolves with
 * flow-through location when location is missing" in
 * intent-edge-cases-2.test.ts. Only serviceType/specId are ever required.
 */
// The system prompt's few-shot JSON example uses angle-bracket placeholders
// (e.g. "<resolved locationId>") to describe the shape the model should fill
// in. The model occasionally echoes one of these literally instead of
// substituting a real value or an empty string — seen live for locationId
// on the legitimate "no location in the intent" flow-through case (a
// resolved:true result with an intentionally empty locationId is valid; see
// "resolves with flow-through location when location is missing" in
// intent-edge-cases-2.test.ts). Treat a literal placeholder as "no value" so
// the flow-through path still gets its correct empty string.
function stripPlaceholderEcho(value: unknown): string | undefined {
  // `value` is parsed AI JSON, not TS-checked data — the declared
  // `locationId: string` type is not a runtime guarantee. Live testing found
  // a two-location intent ("...in Sydney and Melbourne") sometimes made the
  // AI emit a non-string locationId (e.g. an array of both names), which
  // crashed here with "value.trim is not a function". A non-string is
  // exactly as unusable as an empty string, so sanitize it the same way
  // rather than crash — this feeds into the existing flow-through convention
  // (empty locationId flows through to II-MS / gets filled in by regex).
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return '';
  return /^<.*>$/.test(value.trim()) ? '' : value;
}

function isWellFormedResolutionError(entry: unknown): entry is ResolutionError {
  return (
    typeof entry === 'object' && entry !== null &&
    typeof (entry as ResolutionError).code === 'string' &&
    typeof (entry as ResolutionError).reason === 'string' &&
    typeof (entry as ResolutionError).message === 'string' &&
    typeof (entry as ResolutionError).httpStatus === 'number'
  );
}

/** How many dropped entries the malformed-entries log describes: a count says how many, this says what kind. */
const MAX_LOGGED_MALFORMED_SHAPES = 10;

/** The required fields of a ResolutionError and the type each must have, in the order they are reported (isWellFormedResolutionError checks the same four). */
const RESOLUTION_ERROR_FIELD_TYPES = [
  ['code', 'string'],
  ['reason', 'string'],
  ['message', 'string'],
  ['httpStatus', 'number'],
] as const;

/**
 * What the malformed-entries log says about one dropped entry: the kind of value it was ('null', 'array' or its
 * typeof) and, for an object, the names of the required fields it lacks or has the wrong type for. Service-written
 * metadata only: never a value or any part of one (OpenSpec bound-ai-text-in-resolve-intent, D4).
 */
function describeMalformedEntry(entry: unknown): { kind: string; missing: string[] } {
  if (entry === null) return { kind: 'null', missing: [] };
  if (Array.isArray(entry)) return { kind: 'array', missing: [] };
  if (typeof entry !== 'object') return { kind: typeof entry, missing: [] };
  const record = entry as Record<string, unknown>;
  return {
    kind: 'object',
    missing: RESOLUTION_ERROR_FIELD_TYPES.filter(([name, type]) => typeof record[name] !== type).map(([name]) => name),
  };
}

/**
 * Bound the text of a kept AI entry (OpenSpec bound-ai-text-in-resolve-intent, D2 and D3): `message` is text
 * (one line, redacted, at most MAX_AI_TEXT_LENGTH) and `reason` and `code` are identifiers, cut by length alone
 * (never trimmed or collapsed: the service recognises its own reasons by exact equality, so a rewrite of an AI
 * reason could forge one). The entry itself is returned when none of the three changed, and a copy otherwise.
 */
function boundResolutionErrorText(entry: ResolutionError): ResolutionError {
  const message = boundAiText(entry.message, MAX_AI_TEXT_LENGTH);
  const reason = boundAiText(entry.reason, MAX_AI_IDENTIFIER_LENGTH, { normalize: false });
  const code = boundAiText(entry.code, MAX_AI_IDENTIFIER_LENGTH, { normalize: false });
  if (message === entry.message && reason === entry.reason && code === entry.code) return entry;
  return { ...entry, message, reason, code };
}

// AI JSON is parsed with no shape validation (see parseAIResponse's own
// comment), so a warnings/errors array entry may be missing fields or have
// the wrong types entirely despite the declared ResolutionError[] type.
// Drop anything malformed rather than let it reach
// RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA's strict required-field validation at
// the MCP boundary, and collapse an all-dropped array to undefined —
// mirrors the candidates array-filter convention used elsewhere in this
// file ("Output-schema safety").
//
// The entries that are kept are written by the AI, so their text is bounded
// too (OpenSpec bound-ai-text-in-resolve-intent, channel 1; this function is
// shared by warnings[] and errors[], and both reach the caller and the audit
// row): `message` to MAX_AI_TEXT_LENGTH, `reason` and `code` to
// MAX_AI_IDENTIFIER_LENGTH by length alone. This is the one place the bound
// lives, so every merge path sees bounded entries and no merge function has
// to copy aiResult. The log of what was dropped carries a field name, a count
// and a shape per entry, never a value.
function sanitizeResolutionErrors(
  entries: unknown,
  logger: Logger,
  requestId: string,
  field: 'warnings' | 'errors'
): ResolutionError[] | undefined {
  if (entries === undefined) return undefined;
  if (!Array.isArray(entries)) {
    logger.warn(`AI produced malformed ${field} entries — dropping them`, {
      requestId,
      field,
      receivedType: entries === null ? 'null' : typeof entries,
    });
    return undefined;
  }
  const valid = entries.filter(isWellFormedResolutionError);
  const droppedCount = entries.length - valid.length;
  if (droppedCount > 0) {
    const shapes = entries
      .filter((entry) => !isWellFormedResolutionError(entry))
      .slice(0, MAX_LOGGED_MALFORMED_SHAPES)
      .map(describeMalformedEntry);
    logger.warn(`AI produced malformed ${field} entries — dropping them`, { requestId, field, droppedCount, shapes });
  }
  const bounded = valid.map(boundResolutionErrorText);
  // Return the exact same reference when nothing is malformed and no entry
  // changed — callers rely on this to leave aiResult untouched (including
  // object identity) in the common case where the AI's warnings/errors were
  // well-formed and within the bounds.
  if (droppedCount === 0 && bounded.every((entry, index) => entry === valid[index])) return entries;
  return bounded.length > 0 ? bounded : undefined;
}

/** Each object level of an Intent request body's `expression`, mapped to the object levels it holds. */
interface RequestBodyObjectLevels {
  readonly [key: string]: RequestBodyObjectLevels;
}

/**
 * The object levels inside an Intent request body's `expression` (issue #390), the levels stripUnknownIntentBodyFields walks as
 * objects below it: every level the merge writes into (the location sync of reconcileLocationValueFromRegex,
 * applyLocationSemanticsCorrection, reconcilePreferencesFromRegex) and the two the #374 security audit found passing through
 * (`targets`, `preferences`). Walked depth first, in this order, so the outermost malformed level is the one named.
 *
 * Not the body itself, `intentSpecification` or `expression`: when one of those is not an object, the merge writes nothing into
 * it, and the per-field verification holds the result (OpenSpec compare-request-body-ids-in-verification, scenario "A malformed
 * id copy is held, not an error"), so it is left to that decision.
 */
const EXPRESSION_OBJECT_LEVELS: RequestBodyObjectLevels = {
  expressionValue: { context: { targets: {}, constraints: { location: {} }, preferences: {} } },
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first of `levels` under `node` that is present but not a plain object, by its path and JSON type. */
function firstNonObjectLevel(
  node: Record<string, unknown>,
  levels: RequestBodyObjectLevels,
  path: string
): { level: string; receivedType: string } | undefined {
  for (const [key, children] of Object.entries(levels)) {
    const value = node[key];
    if (value === undefined) continue;
    const level = `${path}.${key}`;
    if (!isPlainObject(value)) return { level, receivedType: jsonTypeOf(value) };
    const inner = firstNonObjectLevel(value, children, level);
    if (inner) return inner;
  }
  return undefined;
}

/**
 * The first of EXPRESSION_OBJECT_LEVELS in an AI request body that is present but not a plain object (issue #390): `null` and an
 * array count as not an object, as the downstream schema has neither there. Nothing when the body or its `expression` is not an
 * object (see EXPRESSION_OBJECT_LEVELS). Only the levels are checked: a malformed value below them (a body copy of the service
 * type, a target, the location id) is the per-field verification's and the downstream schema's.
 */
function malformedRequestBodyLevel(body: unknown): { level: string; receivedType: string } | undefined {
  const expression = isPlainObject(body) ? body.expression : undefined;
  if (!isPlainObject(expression)) return undefined;
  return firstNonObjectLevel(expression, EXPRESSION_OBJECT_LEVELS, 'requestBody.expression');
}

export function validateAIResolvedResult(
  aiResult: IntentResolutionResult,
  logger: Logger,
  requestId: string,
  deterministic?: IntentResolutionResult
): IntentResolutionResult {
  // Trust boundary (OpenSpec show-interpreted-query-and-reasoning-status): this object IS the result
  // object on every AI-resolved path (the merge returns it and mutates it), so a key the AI writes
  // here would reach the caller. interpretedQuery, originalQuery, interpretedQueryVerified and reasoning
  // are set by the service only (intent-reasoning-summary.ts): drop them, in place so object identity is kept,
  // before anything else reads or copies the object. doIntentResolution reads the raw interpretedQuery
  // from the parsed JSON first, to sanitise it. The same call drops any AI-written `warnings[]` entry whose
  // reason is one the service computes itself (SERVICE_OWNED_WARNING_REASONS: the divergence and grounding
  // gates, the path-failure and partial-resolution notes, the knowledge-base hygiene reasons; OpenSpec
  // warn-partial-deterministic-and-show-original-query D8, widened by drop-ai-forged-service-warning-reasons).
  // This is the ordering that matters: it runs on the AI's JSON, before the merge pushes any warning of its own
  // and before the merge's checks of "is a gating or failure warning already present", so a warning the service
  // genuinely computes is never dropped and a forged one can neither stand in for it nor suppress it. Warnings
  // with any other reason (AI_SEMANTICALLY_REASONED, unknown ones) are kept here, and the sanitising below
  // bounds their text (message to MAX_AI_TEXT_LENGTH, reason and code to MAX_AI_IDENTIFIER_LENGTH by length
  // alone, never trimmed, so a lookalike reason can not become one of the service's own). That includes an entry whose `code` or reason is SUBMIT_OVERRIDE with a reason other than
  // NL_DRAFT_OVERRIDDEN, the override report that is in the set: ownership is decided on the reason alone
  // (OpenSpec service-own-submit-override-warning D5). The log carries a reason name and a count per reason,
  // never a dropped entry.
  logDroppedServiceWarnings(logger, requestId, stripAiServiceFields(aiResult, SERVICE_OWNED_WARNING_REASONS));

  // The AI can write a truthy `operation` value that is incomplete: confirmed live, for a genuinely ambiguous intent, a
  // resolved:false answer with operation.operation: null and operationClass/inScope omitted, which fails
  // RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA's required string/boolean fields. It used to be treated as absent, so the merge took the
  // deterministic operation; when both paths resolved with different operations that removed the disagreement the dispatch
  // gate holds on, and a held divergence came back dispatch-ready, with a token, for the operation the AI did not choose (OpenSpec
  // change keep-ai-operation-on-broken-core-fields, issue #275). It is kept now: checkAiOperationObject below gives each broken
  // field the service's own value. This warning only records that it happened, as types, never a value: the object is the
  // AI's and can hold any text (issue #271). An answer with no `operation` value at all still takes the deterministic one in
  // the merge ("AI omitted operation classification").
  if (
    aiResult.operation &&
    (typeof aiResult.operation.operation !== 'string' ||
      typeof aiResult.operation.operationClass !== 'string' ||
      typeof aiResult.operation.inScope !== 'boolean')
  ) {
    logger.warn('AI produced an incomplete operation object — keeping it with the service\'s values', { requestId, receivedTypes: operationObjectTypes(aiResult.operation) });
  }

  // Every field of the operation object, checked once before anything reads it (OpenSpec changes
  // check-ai-operation-object-in-resolve-intent, issue #271, and keep-ai-operation-on-broken-core-fields, issue #275): otherwise a
  // missing confidence or an unknown service fails the output schema, and the AI's text reaches the response, the audit row, the
  // logs and, through a target id, a request path. A broken field gets the service's own value rather than making the object
  // absent (absent hands a both-resolved result to the deterministic operation, which can release a divergence hold); see
  // checkAiOperationObject. An object in the prompt's shape comes back as the same object and nothing is logged; the log
  // carries field names, outcomes and types only.
  if (aiResult.operation) {
    const { operation, fields, keysRemoved } = checkAiOperationObject(aiResult.operation);
    if (operation !== aiResult.operation) {
      logger.info('AI operation object checked', { requestId, fields, keysRemoved });
      aiResult = { ...aiResult, operation };
    }
  }

  // The operation's competing candidates are the AI's, and the result's `operation` is the AI's object, so each entry
  // reaches the caller in operation.candidates, in operationCandidates and in the guidance the M4 block builds from it
  // (`reason ?? operation`), and in the log line it writes. Clean the list once, here, before anything reads it: each entry
  // must name a catalogued operation with a confidence from 0 to 1 (issue #327) and carries no other key, a non-array is
  // removed, a non-empty list stays non-empty (OpenSpec validate-ai-operation-candidates-in-resolve-intent, issue #265), and
  // each reason is bounded (OpenSpec bound-ai-candidate-reasons-in-resolve-intent, issue #257). A list in the prompt's shape,
  // or a reason the service writes, comes back unchanged; `null` (the prompt's own example) is left alone. The log carries
  // counts, never the text. Runs before the `resolved` return below, so an unresolved AI answer is cleaned too.
  const aiOperation = aiResult.operation;
  if (aiOperation && aiOperation.candidates !== undefined && aiOperation.candidates !== null) {
    const { candidates, ...counts } = sanitizeAiOperationCandidates(aiOperation.candidates);
    if (candidates !== aiOperation.candidates) {
      logger.info('AI operation candidates bounded', { requestId, ...counts });
      const operation = { ...aiOperation, candidates };
      if (!candidates) delete operation.candidates;
      aiResult = { ...aiResult, operation };
    }
  }

  // parseAIResponse() only checks that the AI's response is valid JSON — it
  // never validates the shape of any field, including warnings/errors. A
  // malformed entry here (missing reason/httpStatus, wrong types) would
  // otherwise flow unchanged through the merge pipeline all the way to
  // RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA at the MCP tool boundary, turning a
  // cosmetic AI mistake into a hard MCP protocol failure instead of a
  // graceful degrade (confirmed live, 2026-07-29: "warnings.0.reason
  // expected string, received undefined"). Same "strip and log" treatment as
  // the operation-object case above, and the same shape-filter already used
  // for AI-supplied candidates elsewhere in this file ("Output-schema
  // safety").
  const sanitizedWarnings = sanitizeResolutionErrors(aiResult.warnings, logger, requestId, 'warnings');
  const sanitizedErrors = sanitizeResolutionErrors(aiResult.errors, logger, requestId, 'errors');
  if (sanitizedWarnings !== aiResult.warnings || sanitizedErrors !== aiResult.errors) {
    aiResult = { ...aiResult, warnings: sanitizedWarnings, errors: sanitizedErrors };
  }

  // The top-level `guidance` is the AI's own text when it wrote one (the prompt asks for it on a refinement), and every
  // path that returns the AI's object returns it as the service's guidance. Bound it once, here, before the `resolved`
  // return and before anything reads it (OpenSpec bound-ai-guidance-in-resolve-intent, issue #239 channel 2): one line,
  // best-effort masking, at most MAX_AI_TEXT_LENGTH; a value that is not a string, or is empty once bounded, is removed. An
  // honest short sentence comes back unchanged and the object is not copied. No guidance the service writes passes through
  // here. The log carries a shape, never the text.
  const rawGuidance: unknown = aiResult.guidance;
  if (rawGuidance !== undefined) {
    const guidance = typeof rawGuidance === 'string' ? boundAiText(rawGuidance, MAX_AI_TEXT_LENGTH) : '';
    if (guidance !== rawGuidance || guidance === '') {
      const receivedType = rawGuidance === null ? 'null' : Array.isArray(rawGuidance) ? 'array' : typeof rawGuidance;
      const receivedLength = typeof rawGuidance === 'string' ? { receivedLength: rawGuidance.length } : {};
      logger.info('AI guidance bounded', { requestId, outcome: guidance ? 'bounded' : 'removed', receivedType, ...receivedLength });
      aiResult = { ...aiResult };
    }
    // The bounded sentence is held aside, not left in `guidance`, so a sentence the service writes later wins over it and
    // the AI's is returned only where the service writes none (OpenSpec service-guidance-wins-over-ai-guidance, issue #270;
    // see HELD_AI_GUIDANCE and releaseHeldAiGuidance). In place, like the strip above: an honest sentence costs no copy.
    delete aiResult.guidance;
    if (guidance) aiResult[HELD_AI_GUIDANCE] = guidance;
  }

  // The top-level `candidates` (the competing domains) is the AI's too, and every path that returns the AI's object returns
  // it; only the two ambiguity merges used to filter it (#294). Check it once, here, before the `resolved` return and before
  // any merge reads it (OpenSpec check-ai-domain-candidates-at-ingress, issue #303): complete entries only, one predicate
  // (isCompleteDomainCandidate), bounded text, four keys, no empty list. The deterministic result, when given, repairs a
  // candidate whose only gap is its confidence, as the merges' patch does. A list in the prompt's shape comes back unchanged
  // and is not logged; the log carries types and counts only.
  if (aiResult.candidates !== undefined) {
    const raw: unknown = aiResult.candidates;
    const { candidates, removed, counts } = checkAiDomainCandidates(raw, deterministic);
    if (candidates !== raw) {
      if (counts) logger.info('AI domain candidates checked', { requestId, ...counts });
      aiResult = { ...aiResult };
      if (candidates) aiResult.candidates = candidates;
      else delete aiResult.candidates;
      if (removed) aiResult[AI_DOMAIN_CANDIDATES_REMOVED] = removed;
    }
  }

  // The AI's own confidence numbers (the top-level `confidence` and the three `entityConfidence` numbers) are returned on every
  // path that returns the AI's object, and the merge reads them: the recompute, the location reconcile, the boost, the location
  // gate. Check them once, here, before the `resolved` return and before any of those (OpenSpec
  // check-ai-confidence-numbers-at-ingress, issue #313): a number must be finite and from 0 to 1, and is never clamped. A broken
  // `confidence` is removed; a broken entity number takes the deterministic number for the same entity, or the object is
  // removed (checkAiConfidenceNumbers). Honest numbers come back as the same object and are not logged; the log carries field
  // names, outcomes and types only.
  const numbers = checkAiConfidenceNumbers(aiResult, deterministic);
  if (numbers.result !== aiResult) {
    logger.info('AI confidence numbers checked', { requestId, fields: numbers.fields });
    aiResult = numbers.result;
  }

  // The last check before the `resolved` return: the answer keeps only the keys the response contract allows (OpenSpec
  // trim-ai-answer-to-contract, issue #327). At the top level, the output schema's keys the prompt asks the AI to write; on
  // `entityConfidence`, its three numbers (`locationStatus` is left to removeAiLocationStatus, #304). Every other key the AI
  // wrote would reach the response, and `entityConfidence`'s the audit row, as written: an unknown key, or one the service owns
  // (`renegotiationNeeded`, `sessionId`, ...). Every key the service writes is written after this, so none is affected. An
  // answer with no such key comes back as the same object and is not logged; the log carries bounded key names and types only.
  const keys = trimAiAnswerKeys(aiResult);
  if (keys.result !== aiResult) {
    logger.info('AI answer keys removed', { requestId, keys: keys.removed.slice(0, MAX_LOGGED_REMOVED_KEYS), keysRemoved: keys.removed.length });
    aiResult = keys.result;
  }

  if (!aiResult.resolved) return aiResult;

  if (aiResult.constraints) {
    const sanitizedLocationId = stripPlaceholderEcho(aiResult.constraints.locationId);
    if (sanitizedLocationId !== aiResult.constraints.locationId) {
      logger.warn('AI echoed a literal locationId placeholder — treating as empty (flow-through)', { requestId });
      aiResult.constraints = { ...aiResult.constraints, locationId: sanitizedLocationId ?? '' };
    }
  }

  // The request body of a resolved answer is the AI's own JSON, and the merge writes into its levels assuming each is an object
  // (issue #390). A truthy primitive there made the location or preferences merge throw, which ended in INTERNAL_ERROR; a
  // primitive `targets` or `preferences` passed through into a dispatch-ready, signed body; and on the AI-only path such a body
  // was held only by LOCATION_NOT_GROUNDED, which an override lifts. So an object level inside the body's `expression`
  // (EXPRESSION_OBJECT_LEVELS) that is present but not a plain object makes the answer a failed AI path, as a missing service
  // type does below: the merge then uses the deterministic result, or the deterministic failure when that path did not resolve,
  // and no part of the AI's answer is returned, signed or sent. Runs for every resolved answer, a read or destructive one
  // included (its body is the result's too), and before the completeness check, so the log names the body level. The log
  // carries the level and its type, never a value.
  const malformedLevel = malformedRequestBodyLevel(aiResult.requestBody);
  if (malformedLevel) {
    logger.warn('AI claimed resolved:true but its request body has a level that is not an object — treating as failed', { requestId, ...malformedLevel });
    return {
      resolved: false,
      errors: [{ code: 'INTERNAL_ERROR', reason: 'INCOMPLETE_AI_RESPONSE', message: `AI response claimed success but "${malformedLevel.level}" was not an object.`, httpStatus: 500 }],
    };
  }

  // Read/destructive operations carry no create-body at all — mirrors the
  // regex path's own contract (intentRegexResolution's read/destructive
  // early-return above returns `{ resolved: true, operation }` with no
  // constraints/specification either). Requiring serviceType/specId here
  // unconditionally meant an AI response that correctly recognized a
  // read/query intent (resolved:true, operationClass:'read'/'destructive')
  // was always downgraded to INCOMPLETE_AI_RESPONSE, wasting the AI round
  // trip and producing a confusing AI_PATH_FAILED warning on every read
  // (cross-agent review finding CR-004, 2026-07-28). Only createIntent-
  // shaped responses (and anything AI itself didn't classify as read/
  // destructive) still need these fields.
  //
  // BUT the exemption must require the same actionable-signal strength
  // intentRegexResolution's own read/destructive early-return already
  // requires for 'read' (explicit target id, or listIntents) — otherwise
  // it re-opens exactly the hole that early-return's own confidence-floor
  // guard exists to close. classifyOperation's READ_VERB pattern matches
  // ANY "what is X" phrasing, so a fully out-of-domain nonsense intent
  // ("what is the weather in London today") gets classified as a confident
  // getIntent read by BOTH paths with no target id and zero domain
  // relevance; without this check, AI's resolved:true sailed through
  // unvalidated (no constraints/specification to check against), while
  // regex's own gate correctly fell through to KB search and rejected it
  // — and mergeAIandRegexResultsInner's "only AI succeeded" branch then
  // returned the wrong, ungrounded resolved:true (live regression, CI on
  // PR #69, 2026-07-29: "rejects entirely unrelated intent (confidence
  // floor)"). 'destructive' keeps its unconditional exemption — DELETE_VERB
  // (delete/remove/cancel/...) is a deliberately low-false-positive
  // pattern, same reasoning as intentRegexResolution's own destructive
  // exemption.
  //
  // The class that grants the exemption is the catalogue's class of the operation the AI named, never the
  // `operationClass` label the AI wrote: a label is a claim, and this exemption skips a check (OpenSpec
  // own-ai-claimed-fields-in-resolve-intent, D3). A createIntent labelled 'destructive' therefore still has to carry
  // a service type and a specification, and an operation the catalogue does not contain is never exempt.
  //
  // "Names a target id" is the dispatcher's own reading of the target (targetIdOf: id, draftId, intentId, specId), so a
  // read that names its id under `id`, which the shape check keeps, is exempt as the same id under intentId is, and is not
  // dropped as INCOMPLETE_AI_RESPONSE because of the key it used (OpenSpec one-target-id-rule-and-no-ai-location-check D2,
  // issue #314).
  //
  // The authoring of a specification is exempt too (issue #493): createSpecification, authorSpecDraft and replaceDraft. After this
  // ingress the top-level `specification` and `constraints.serviceType` are read by the per-field verification and the identity
  // holds built on it (REQUEST_BODY_INCONSISTENT, SPEC_NOT_IN_CATALOGUE, SPEC_SERVICE_TYPE_DOMAIN_MISMATCH), all of which skip these
  // operations (SPECIFICATION_AUTHORING_OPERATIONS: no reasoning block, no Intent body), and otherwise only by the ingress's own
  // entity-confidence repair, a log line, the audit row and the text of two warnings; each reads them with `?.`. The deterministic
  // path's own result for createSpecification and authorSpecDraft carries neither field, and `replaceDraft`'s body has been a
  // specification-draft body since #403, so requiring them rejected a correct answer for fields nothing uses. The exemption is the
  // The one reader that is not skipped is compareForVerification, on the AI's rewrite of the request (interpretedQuery): it compares
  // the final result's specification with the one of the CANDIDATE, the deterministic reading of the rewrite, which must itself be
  // resolved, ground its location, carry a specification and name the same operation. It never does for these: the classifier does
  // not name replaceDraft, and the deterministic result for the other two carries no entityConfidence, specification or constraints.
  // So interpretedQueryVerified is false with or without the objects (pinned by the handler parity test). The exemption is the
  // operation's NAME, an operation the catalogue holds and the dispatcher sends, never the `operationClass` the AI wrote: a createIntent
  // labelled as authoring a specification is not exempt, and neither is an operation the catalogue does not contain.
  //
  // What is exempt is an object the AI leaves OUT. One it writes is checked as before: it is returned as written, and the output
  // schema needs every field of it, so a `constraints` with no service type (`{}` and `null` too) or a `specification` with no
  // specId stays a failed AI path here instead of reaching the caller as a response that breaks the schema.
  const aiCatalogueClass = catalogueClassName(aiResult.operation);
  const aiHasTargetId = !!targetIdOf(aiResult.operation?.target);
  const isExemptReadOrDestructive =
    aiCatalogueClass === 'destructive' ||
    (aiCatalogueClass === 'read' && (aiHasTargetId || aiResult.operation?.operation === 'listIntents'));
  const isSpecificationAuthoring = aiCatalogueClass !== 'absent' && SPECIFICATION_AUTHORING_OPERATIONS.has(aiResult.operation?.operation ?? '');
  const needsServiceType = !(isSpecificationAuthoring && aiResult.constraints === undefined);
  const needsSpecId = !(isSpecificationAuthoring && aiResult.specification === undefined);

  const missing = isExemptReadOrDestructive
    ? null
    : needsServiceType && !aiResult.constraints?.serviceType ? 'serviceType'
      : needsSpecId && !aiResult.specification?.specId ? 'specId'
      : null;

  if (!missing) return aiResult;

  logger.warn('AI claimed resolved:true but is missing a required field — treating as failed', { requestId, missing });
  return {
    resolved: false,
    errors: [{ code: 'INTERNAL_ERROR', reason: 'INCOMPLETE_AI_RESPONSE', message: `AI response claimed success but was missing "${missing}".`, httpStatus: 500 }],
  };
}

function buildRefinementResult(
  sessionId: string | undefined,
  guidance: string,
  extra?: Partial<IntentResolutionResult>
): IntentResolutionResult {
  return { resolved: false, refinementNeeded: true, guidance, sessionId, ...extra };
}

/**
 * Append a non-fatal warning to a result without clobbering any warnings
 * already present (e.g. KB_HYGIENE alias-collision warnings attached earlier
 * in the pipeline). Shared by mergeAIandRegexResults and the reconcile*
 * helpers below — every AI/regex divergence site uses this instead of
 * duplicating the create-array-if-missing-then-push pattern.
 */
function pushWarning(target: IntentResolutionResult, warning: ResolutionError): void {
  if (!target.warnings) target.warnings = [];
  target.warnings.push(warning);
}

// ── Submit override (OpenSpec change service-own-submit-override-warning) ────

/**
 * How natural language asks for a draft: the four keyword phrases the prompt, the tool description and the
 * `submit` input schema all name. One definition, used by the deterministic path's submit decision and by the
 * service-computed override warning below, so the two cannot disagree. Deterministic by construction: nothing
 * here depends on the AI's reading of the query.
 */
const NL_DRAFT_REQUEST_PATTERN = /\b(draft|save\s+as\s+draft|create\s+draft|make\s+draft)\b/i;

export function nlRequestsDraft(intent: unknown): boolean {
  return typeof intent === 'string' && NL_DRAFT_REQUEST_PATTERN.test(intent);
}

/**
 * The warning that says an explicit `submit: true` overrode a draft request in the query text, or undefined
 * when that is not the case (an explicit false agrees with the draft, an omitted `submit` honours it, and no
 * draft keyword means nothing is overridden). Built from the two facts the service holds without the AI: the
 * query as received and the `submit` the caller sent. The service is the only writer of this warning (reason
 * NL_DRAFT_OVERRIDDEN is in SERVICE_OWNED_WARNING_REASONS, so an AI-written one is dropped at the boundary).
 *
 * `bodySubmit` is the `submit` of the request body the warning is attached to, and it only picks the wording. The
 * deterministic path always writes the caller's value into its body, so the body is forced to Acknowledged and the
 * default (true) is the service's long-standing text. When the body is false it is a Draft, and "forcing Acknowledged"
 * would be untrue of it (GitHub issue #240, item 2). The handler now imposes the caller's explicit value on every body
 * first (applyExplicitSubmit, OpenSpec settle-resolve-intent-open-questions), so through it the body is always true when
 * this fires; the false wording stays for a body handed to this function as it is.
 */
export function buildSubmitOverrideWarning(intent: string, submit: boolean | undefined, bodySubmit: boolean = true): ResolutionError | undefined {
  if (submit !== true || !nlRequestsDraft(intent)) return undefined;
  return {
    code: 'SUBMIT_OVERRIDE',
    reason: 'NL_DRAFT_OVERRIDDEN',
    message: bodySubmit
      ? 'Natural language requested a draft, but submit:true was provided — forcing Acknowledged. Omit submit to honour the NLP draft.'
      : 'Natural language requested a draft and submit:true was provided, but this request body has submit:false, so it creates a Draft, not Acknowledged. The service did not apply submit:true to it.',
    httpStatus: 200,
  };
}

/**
 * Make sure the final result carries the override warning whenever the caller's explicit `submit: true`
 * overrode a draft request in the text, whichever path produced the result. The deterministic path writes it
 * itself when it resolves (intentRegexResolution, copied across by reconcileDraftFromRegex), but not when it
 * fails, and the AI-only result used to rely on the AI having written it. Due only for a resolved result whose
 * `requestBody.submit` is a boolean: the reach of the deterministic builder, so a read or destructive
 * operation, a specification body and an unresolved result are left as they were. Never adds a second entry
 * and never removes one. Non-gating: NL_DRAFT_OVERRIDDEN is not in DISPATCH_GATING_WARNING_REASONS.
 */
export function applySubmitOverrideWarning(
  result: IntentResolutionResult,
  intent: string,
  submit: boolean | undefined,
  logger: Logger,
  requestId: string
): void {
  if (result.resolved !== true) return;
  const body = result.requestBody;
  if (typeof body !== 'object' || body === null || typeof body.submit !== 'boolean') return;
  const warning = buildSubmitOverrideWarning(intent, submit, body.submit);
  if (!warning) return;
  if (result.warnings?.some((existing) => existing.reason === warning.reason)) return;
  pushWarning(result, warning);
  logger.debug('Explicit submit:true overrides an NL draft request — reporting it', { requestId });
}

/**
 * The caller's explicit `submit` wins on the request body, in both directions (GitHub issue #240, item 2, decided; OpenSpec
 * settle-resolve-intent-open-questions D5), as RESOLVE_INTENT_TOOL_INPUT_SCHEMA.submit promises. The deterministic path
 * already writes the caller's value into its own body, and reconcileDraftFromRegex imposes it on a both-resolved merge, so
 * this changes only a body the deterministic path did not write: the AI-only result, and the AI side the domain-ambiguity
 * divergence keeps. Same reach as applySubmitOverrideWarning: a resolved result whose `requestBody.submit` is a boolean, so a
 * read or destructive operation, a specification body and an unresolved result are left alone, and no `submit` is added to a
 * body that has none. An omitted (or non-boolean) `submit` changes nothing: the NLP inference stands. The body is replaced by
 * a copy, never written to. Runs before applySubmitOverrideWarning, so the warning describes the body that results, and
 * before the confirmation token is signed, so the signed body is this one.
 */
export function applyExplicitSubmit(
  result: IntentResolutionResult,
  submit: boolean | undefined,
  logger: Logger,
  requestId: string
): void {
  if (typeof submit !== 'boolean' || result.resolved !== true) return;
  const body = result.requestBody;
  if (typeof body !== 'object' || body === null || typeof body.submit !== 'boolean' || body.submit === submit) return;
  result.requestBody = { ...body, submit };
  logger.info('Explicit submit applied to the request body', { requestId, submit });
}

/**
 * Reconcile the draft/submit decision from the regex result into an AI-derived
 * result. The submit flag is deterministic (NLP draft keyword + explicit
 * override precedence), so the regex path is authoritative for it — the AI path
 * owns the *semantic* resolution (spec/service/location/targets). Without this,
 * AI variance could flip Draft vs Acknowledged even when both paths agree on
 * the resolution. Only applied when regex actually resolved.
 *
 * The override warning it copies across is the service's own (the deterministic builder wrote it with
 * buildSubmitOverrideWarning); the AI's is dropped at the boundary before the merge, so the "already has one"
 * check only protects against a second service-written entry. When the deterministic path did not resolve this
 * is not reached, and handleResolveIntentTool's applySubmitOverrideWarning adds the warning instead.
 */
function reconcileDraftFromRegex(
  target: IntentResolutionResult,
  regexResult: IntentResolutionResult
): void {
  if (!regexResult.resolved) return;

  if (target.requestBody && regexResult.requestBody) {
    target.requestBody = {
      ...target.requestBody,
      submit: (regexResult.requestBody as Record<string, unknown>).submit,
    };
  }

  if (regexResult.draftDetectedInNLP) target.draftDetectedInNLP = true;
  else delete target.draftDetectedInNLP;

  const override = regexResult.warnings?.find((w) => w.reason === 'NL_DRAFT_OVERRIDDEN');
  if (override && !target.warnings?.some((w) => w.reason === 'NL_DRAFT_OVERRIDDEN')) {
    target.warnings = [...(target.warnings ?? []), override];
  }
}

/**
 * `entityConfidence.locationStatus` is the deterministic path's word: only its exact knowledge-base alias check sets it, and
 * no prompt asks the AI for it. The merge gives a result both paths resolved the deterministic status, or none
 * (reconcileLocationFromRegex), but on every other path it returns the AI's own object (only the AI resolved, the AI's
 * failure when both failed, the AI side of a domain ambiguity), so an AI-written value reached the caller, an unchecked
 * one could fail the output schema's enum, and 'grounded' switched LOCATION_NOT_GROUNDED off. Removed here, from the AI's
 * answer, before the merge, so the status a caller sees is the deterministic one or none on every path (OpenSpec
 * catalogue-decides-remaining-label-checks D3, issue #304). In place, like the other strips of the AI's answer. An answer
 * with no status (every honest one) is not touched and nothing is logged; the log carries the type, never the value.
 */
function removeAiLocationStatus(aiResult: IntentResolutionResult, logger: Logger, requestId: string): void {
  const entityConfidence: unknown = aiResult.entityConfidence;
  if (entityConfidence === null || typeof entityConfidence !== 'object' || !Object.hasOwn(entityConfidence, 'locationStatus')) return;
  const claimed: unknown = (entityConfidence as Record<string, unknown>).locationStatus;
  delete (entityConfidence as Record<string, unknown>).locationStatus;
  logger.info('AI locationStatus removed', { requestId, receivedType: claimed === null ? 'null' : typeof claimed });
}

/**
 * The `entityConfidence` a both-resolved result with none of its own takes from the deterministic path (GitHub issue #326
 * item 2; OpenSpec settle-resolve-intent-open-questions D2), or undefined, which leaves it held as before. Only when the
 * deterministic path resolved and GROUNDED the same non-empty locationId the AI answer names: a different location, an
 * unverified or absent status, and a deterministic result with no status get nothing. The numbers follow the ingress check's
 * rule (deterministicEntityConfidence): the deterministic number for an entity only where both paths name the same value. The
 * output schema needs all three, and none is invented, so when the AI named another service type or specification there is
 * no complete object and nothing is carried.
 */
function deterministicGroundingFor(target: IntentResolutionResult, regexResult: IntentResolutionResult): EntityConfidence | undefined {
  if (regexResult.entityConfidence?.locationStatus !== 'grounded') return undefined;
  const [location, serviceType, spec] = ENTITY_CONFIDENCE_FIELDS.map((field) => deterministicEntityConfidence(field, target, regexResult));
  if (location === undefined || serviceType === undefined || spec === undefined) return undefined;
  return { location, serviceType, spec, locationStatus: 'grounded' };
}

/**
 * The location reconcile of a both-resolved merge (reconcileLocationValueFromRegex), plus the grounding of an AI answer with
 * no entity numbers (none written, or removed when the answer came in): it had nowhere to hold the deterministic status, so
 * a location the deterministic path grounded read as ungrounded (GitHub issue #326 item 2). Whether to carry it is read
 * first, before the reconcile can change the locationId, so "the same location" is the AI's own; the object is attached
 * after it, so the reconcile runs exactly as before (it recomputes the overall `confidence` only from an object the AI
 * wrote, and item 2 decides the status, not that number).
 */
function reconcileLocationFromRegex(
  target: IntentResolutionResult,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string
): void {
  const carried = target.entityConfidence ? undefined : deterministicGroundingFor(target, regexResult);
  reconcileLocationValueFromRegex(target, regexResult, logger, requestId);
  if (!carried) return;
  target.entityConfidence = carried;
  logger.info('Deterministic location grounding carried onto an AI answer without entity numbers', { requestId });
}

/**
 * Reconcile location from regex into an AI-derived result when regex found an
 * exact KB alias match that AI's own resolution missed. Regex's deterministic
 * exact-match lookup runs on every request regardless (as revalidation), so
 * this is a zero-added-cost check — not a retry. Observed Copilot response-
 * quality variance can make the AI echo the raw location phrase instead of
 * resolving it to the canonical ID, at a degraded confidence, even though the
 * exact same phrase resolves correctly via regex. Only overrides when regex's
 * location confidence is strictly higher than AI's — if both are equally
 * uncertain (e.g. neither found an exact alias), AI's value is left alone.
 */
function reconcileLocationValueFromRegex(
  target: IntentResolutionResult,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string
): void {
  const aiLocationConfidence = target.entityConfidence?.location ?? 0;
  const regexLocationConfidence = regexResult.entityConfidence?.location ?? 0;
  const regexLocationId = regexResult.constraints?.locationId;

  // Grounding status can only ever come from regex's deterministic exact-alias
  // check — AI has no equivalent lookup, so its self-reported confidence never
  // reflects whether the location was actually validated against the KB. Sync
  // unconditionally, independent of whether the locationId string itself gets
  // overridden below (a caller reading locationStatus off the final merged
  // result should always see regex's grounding determination). When regex
  // computed no status (its result names no location: authorSpecDraft, read,
  // destructive) the AI's value is dropped rather than kept: nothing verified
  // it, and applyLocationGroundingWarning would otherwise take it as grounded
  // (OpenSpec own-ai-claimed-fields-in-resolve-intent, D2). Runs before the
  // no-location return below so that case is covered too.
  if (target.entityConfidence) {
    const regexLocationStatus = regexResult.entityConfidence?.locationStatus;
    if (regexLocationStatus) target.entityConfidence.locationStatus = regexLocationStatus;
    else delete target.entityConfidence.locationStatus;
  }

  if (!regexLocationId) return;

  // Regex's confidence 1.0 is only ever set for a grounded, deterministic
  // exact match against a KB alias (see intentRegexResolution's
  // locationMatchQuality) — unlike AI's self-reported confidence, it isn't a
  // guess. A live multi-location intent ("...in Sydney and Melbourne") showed
  // the AI fabricating a non-canonical locationId (a different wrong value
  // each run — "sydney, melbourne", "Sydney", "sydney-melbourne") while
  // self-reporting confidence 1.0 for it, so the original strict `>` check
  // treated the tie as "already agree" and let the fabricated value stand.
  // Regex's grounded exact match should win a tie whenever the two disagree.
  const aiAndRegexDisagree = target.constraints?.locationId !== regexLocationId;
  const regexIsGroundedExactMatch = regexResult.entityConfidence?.locationStatus === 'grounded';
  const shouldOverride =
    regexLocationConfidence > aiLocationConfidence ||
    (regexIsGroundedExactMatch && aiAndRegexDisagree);

  // Warn on any genuine value-level disagreement, independent of whether
  // regex ends up winning — mirrors OPERATION_DIVERGENCE, which fires
  // purely on aiOperation !== regexOperation regardless of which side is
  // kept. AI's location can still be kept even though the two disagree
  // (e.g. neither is a grounded exact match, confidences tied) — the
  // caller should still be told the two paths didn't agree. Pushed before
  // the mutation below so the message can still reference AI's original
  // (possibly about-to-be-overridden) value.
  if (aiAndRegexDisagree) {
    pushWarning(target, {
      code: 'VALIDATION_WARNING',
      reason: 'LOCATION_DIVERGENCE',
      message: shouldOverride
        ? `AI and deterministic resolution disagreed on location; the deterministic location ("${regexLocationId}") was used instead of AI's ("${target.constraints?.locationId}").${dispatchWithheldSentence('location')}`
        : `AI and deterministic resolution disagreed on location; AI's value was kept ("${target.constraints?.locationId}"), but the deterministic path computed a different value ("${regexLocationId}") that it could not verify against knowledge base aliases.${dispatchWithheldSentence('location')}`,
      httpStatus: 200,
    });
  }

  if (!shouldOverride) return;

  logger.info('Regex found an exact location match AI missed — using regex location', {
    requestId,
    aiLocationId: target.constraints?.locationId,
    regexLocationId,
    aiConfidence: aiLocationConfidence,
    regexConfidence: regexLocationConfidence,
  });

  if (target.constraints) {
    target.constraints.locationId = regexLocationId;
  }
  if (target.entityConfidence) {
    target.entityConfidence.location = regexLocationConfidence;
  }

  // Sync the nested requestBody location (locationType/geographicScope are
  // only derivable from the canonical ID, not carried on flat `constraints`).
  const targetContext = (target.requestBody as
    { expression?: { expressionValue?: { context?: { constraints?: Record<string, unknown> } } } } | undefined
  )?.expression?.expressionValue?.context;
  const regexContext = (regexResult.requestBody as
    { expression?: { expressionValue?: { context?: { constraints?: { location?: unknown } } } } } | undefined
  )?.expression?.expressionValue?.context;
  if (targetContext?.constraints && regexContext?.constraints?.location) {
    targetContext.constraints.location = regexContext.constraints.location;
  }

  // Recompute overall confidence — location may no longer be the constraining minimum.
  if (target.entityConfidence) {
    const { location, serviceType, spec } = target.entityConfidence;
    if (location !== undefined && serviceType !== undefined && spec !== undefined) {
      target.confidence = Math.min(location, serviceType, spec);
    }
  }
}

const TARGET_QUALIFIER_FIELDS = ['minAvailabilityPercent', 'maxLatencyMs', 'maxJitterMs', 'maxPacketLossPercent'] as const;

type TargetQualifierField = typeof TARGET_QUALIFIER_FIELDS[number];

/** Qualitative phrasing per target field that the numeric regexes below never match. */
const QUALITATIVE_TARGET_PATTERNS: Record<TargetQualifierField, RegExp> = {
  minAvailabilityPercent: /\b(high\s+availability|highly\s+available|HA)\b/i,
  maxLatencyMs: /\b(low\s+latency|minimal\s+latency|fast)\b/i,
  maxJitterMs: /\b(low\s+jitter|strict\s+jitter)\b/i,
  maxPacketLossPercent: /\b(low\s+packet\s+loss|minimal\s+packet\s+loss)\b/i,
};

/**
 * Per-field bar a domain default must meet to count as already "high" for
 * that qualifier — derived from the spread actually observed across the KB
 * domain configs (premium/critical tiers vs. standard tiers), not invented.
 * Availability warns when the resolved value is BELOW the bar; the other
 * three (lower-is-better) warn when it's ABOVE.
 */
const HIGH_TARGET_THRESHOLDS: Record<TargetQualifierField, number> = {
  minAvailabilityPercent: 99.95,
  maxLatencyMs: 20,
  maxJitterMs: 10,
  maxPacketLossPercent: 0.1,
};

const TARGET_FIELD_LABELS: Record<TargetQualifierField, string> = {
  minAvailabilityPercent: 'availability',
  maxLatencyMs: 'latency',
  maxJitterMs: 'jitter',
  maxPacketLossPercent: 'packet loss',
};

const TARGET_FIELD_UNITS: Record<TargetQualifierField, string> = {
  minAvailabilityPercent: '%',
  maxLatencyMs: 'ms',
  maxJitterMs: 'ms',
  maxPacketLossPercent: '%',
};

/**
 * Mirrors the numeric-target regexes in intentRegexResolution (targets
 * section) so a caller with only the raw intent text — no access to that
 * function's local match variables — can still tell whether a field was
 * explicitly given a value. Used both there and at merge time (where AI's
 * final targets, not regex's, are what's authoritative).
 */
function computeExplicitTargetFlags(intent: string): Record<TargetQualifierField, boolean> {
  return {
    minAvailabilityPercent:
      /\bavailability\b\s*(?:>=|>|at least|minimum of)?\s*(\d+(?:\.\d+)?)\s*%?|(\d+(?:\.\d+)?)\s*%\s*availability\b/i.test(intent) ||
      /\bfour\s*nines\b/i.test(intent) ||
      /\bfive\s*nines\b/i.test(intent),
    maxLatencyMs: /(\d+)\s*ms/.test(intent),
    maxJitterMs: /(\d+(?:\.\d+)?)\s*ms\s*jitter/.test(intent),
    maxPacketLossPercent: /(\d+(?:\.\d+)?)\s*%\s*packet\s*loss/.test(intent),
  };
}

/**
 * Warns when the intent uses qualitative target language ("high
 * availability", "low latency", ...) that no numeric regex captured, and the
 * given targets — whichever path (regex or AI) ultimately produced them —
 * don't already clear the "high" bar for that field. Pure function of
 * (intent, targets) so it can run once inside intentRegexResolution (its own
 * targets) and again at merge time against AI's final, authoritative targets.
 */
function generateTargetQualifierWarnings(intent: string, targets: Record<string, number>): ResolutionError[] {
  const explicit = computeExplicitTargetFlags(intent);
  const out: ResolutionError[] = [];
  for (const field of TARGET_QUALIFIER_FIELDS) {
    if (explicit[field]) continue;
    const qualifierMatch = QUALITATIVE_TARGET_PATTERNS[field].exec(intent);
    if (!qualifierMatch) continue;
    const resolvedValue = targets[field];
    if (resolvedValue === undefined) continue;
    const threshold = HIGH_TARGET_THRESHOLDS[field];
    const meetsHighBar = field === 'minAvailabilityPercent' ? resolvedValue >= threshold : resolvedValue <= threshold;
    if (meetsHighBar) continue;
    out.push({
      code: 'VALIDATION_WARNING',
      reason: 'TARGET_QUALIFIER_UNPARSED',
      message: `Intent says "${qualifierMatch[0]}" but no explicit value was parsed for ${TARGET_FIELD_LABELS[field]} — resolved to ${resolvedValue}${TARGET_FIELD_UNITS[field]}. Specify an explicit value if this default doesn't meet requirements.`,
      httpStatus: 200,
    });
  }
  return out;
}

/**
 * PRD #57: unlike operation/location/preferences, `targets`
 * (maxLatencyMs/minAvailabilityPercent/maxJitterMs/maxPacketLossPercent) was
 * never cross-checked between AI and regex at all — whatever AI produced was
 * used unconditionally. This only compares fields present on BOTH sides (one
 * side omitting a field is a gap to fill, not a disagreement — mirrors the
 * operation-omission handling above) and warns without overriding AI's
 * value, matching every other divergence warning's "AI stays authoritative,
 * caller gets told" contract.
 */
function reconcileTargetsFromRegex(
  target: IntentResolutionResult,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string
): void {
  const aiTargets = target.targets;
  const regexTargets = regexResult.targets;
  if (!aiTargets || !regexTargets) return;

  const divergingFields = TARGETS_COMPARED_FIELDS.filter((field) => {
    const aiValue = aiTargets[field];
    const regexValue = regexTargets[field];
    return aiValue !== undefined && regexValue !== undefined && aiValue !== regexValue;
  });
  if (divergingFields.length === 0) return;

  logger.warn('AI and regex disagree on targets', { requestId, divergingFields, aiTargets, regexTargets });
  pushWarning(target, {
    code: 'VALIDATION_WARNING',
    reason: 'TARGETS_DIVERGENCE',
    message: `AI and deterministic resolution disagreed on targets (${divergingFields.join(', ')}). AI values returned as authoritative.${dispatchWithheldSentence('targets')}`,
    httpStatus: 200,
  });

  // A diverging field is uncorroborated when AI's value also fails to match
  // the domain-agnostic hardcoded fallback default — i.e. it isn't traceable
  // to either known source, unlike an ordinary divergence where AI's value
  // at least matches one of them.
  const uncorroboratedFields = divergingFields.filter((field) => aiTargets[field] !== HARDCODED_RESOLUTION_DEFAULTS[field]);
  if (uncorroboratedFields.length > 0) {
    logger.warn('AI target value uncorroborated by regex or hardcoded default', { requestId, uncorroboratedFields, aiTargets });
    pushWarning(target, {
      code: 'VALIDATION_WARNING',
      reason: 'AI_VALUE_UNCORROBORATED',
      message: `AI's value for ${uncorroboratedFields.join(', ')} matches neither the deterministic path's resolved value nor the system's fallback default — treat with extra caution before overriding.`,
      httpStatus: 200,
    });
  }
}

/**
 * Closing sentence of the gating warnings whose cause a human can read in the message or the
 * preview and confirm (OpenSpec change state-dispatch-withheld-in-gating-warnings, design D1):
 * each reason in DISPATCH_GATING_WARNING_REASONS withholds dispatch on its own (the gate reads
 * `reason`, never `message`), so each message says so and names what a caller has to confirm.
 * The override hint is qualified because dispatchIntent rejects override:true
 * (OVERRIDE_NOT_ALLOWED) when the operation is unresolved (confidence 0.0) or ambiguous (it has
 * candidates). The gating warnings that refuse an override do not carry this hint: see resendInstructionOf.
 * Starts with a space: it is appended to the warning's own first sentence(s).
 */
function dispatchWithheldSentence(thing: string): string {
  return ` Dispatch is withheld. Confirm the ${thing}, then use override:true to dispatch if the operation allows an override.`;
}

/**
 * The re-send instruction of a hold that no override lifts: the one source of that text for both the closing sentence of the
 * hold's warning (withheldClosingSentence) and dispatchIntent's HOLD_NOT_OVERRIDABLE refusal, which names the instruction of
 * each hold that refuses the override (issue #377). Two instructions:
 *  - VERIFICATION_CONTRADICTED (OpenSpec change hold-on-contradicted-verification, issue #347, design D4): the deterministic
 *    reading contradicts the specification or service type the result returns, so the caller is asked to name those. The
 *    operation instruction below speaks of an operation and an id, which is not what this hold is about.
 *    REQUEST_BODY_INCONSISTENT (OpenSpec change close-contradicted-reading-gaps, issue #388, design D3) gets the same
 *    instruction: the request body does not carry the specification or service type its own result returns.
 *    So does SPEC_NOT_IN_CATALOGUE (OpenSpec change hold-spec-identity-outside-catalogue, issue #407, design D3): the
 *    specification the result returns is no single row of the specification catalogue.
 *    And SPEC_SERVICE_TYPE_DOMAIN_MISMATCH (OpenSpec change hold-service-type-outside-spec-domain, issue #430, design D1): the
 *    service type the result returns is not one of the domain of the catalogue row its specification names.
 *  - every other hold (OpenSpec change audit-accepted-dispatch-overrides, issue #237 Phase 1, design D5): AI_ONLY_UNCORROBORATED,
 *    OPERATION_DIVERGENCE when the deterministic path classified a concrete operation (neither absent nor 'unknown') that
 *    differs from AI's, whether the merge reported it or the handler did where the merge has no comparison (issue #378,
 *    design D1), and the structural holds dispatchHoldsOf signs (an operation that is missing, undetermined, out of
 *    scope or without a usable target id, an unresolved result). For those the hold means "the service cannot tell this is
 *    what the user asked for", and an override would sign and dispatch AI's operation and target as authoritative. A human
 *    has nothing concrete to confirm, so the text asks for an explicit request instead. It is true of a create (no id) and of
 *    a delete (an id).
 * Neither mentions override: no override lifts these holds (gatingWarningOffersOverride, the signed dispatch verdict). Returns
 * one of two fixed literals and interpolates nothing, so no AI-written or caller text can reach it.
 */
export function resendInstructionOf(hold: string): string {
  return hold === 'VERIFICATION_CONTRADICTED' ||
    hold === 'REQUEST_BODY_INCONSISTENT' ||
    hold === 'SPEC_NOT_IN_CATALOGUE' ||
    hold === 'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH'
    ? 'Re-send the request naming the specification and service type you want.'
    : 'Re-send the request with an explicit operation and, for an existing resource, its id.';
}

/**
 * The one rule for whether a dispatch-gating warning offers override:true (OpenSpec change
 * sign-dispatch-verdict-and-single-use-tokens, issue #237 Phase 2, design D3). It decides both the
 * warning's closing sentence (withheldClosingSentence) and whether dispatchIntent accepts an override
 * for the hold (dispatchHoldsOf, signed into the dispatch verdict):
 *  - AI_ONLY_UNCORROBORATED never offers one;
 *  - VERIFICATION_CONTRADICTED never offers one (hold-on-contradicted-verification design D2): the
 *    deterministic path resolved a concrete, different specification or service type, and an override
 *    would dispatch the AI's as authoritative;
 *  - REQUEST_BODY_INCONSISTENT never offers one (close-contradicted-reading-gaps design D3): the body the
 *    verdict binds and dispatchIntent sends does not carry the identity the result returns, so a human
 *    confirming the result would confirm something other than what is sent;
 *  - SPEC_NOT_IN_CATALOGUE never offers one (hold-spec-identity-outside-catalogue design D3): the specification identity
 *    the verdict binds and dispatchIntent sends (IC-MS authorises by its specKey) is no single catalogue row, so a human
 *    confirming it would confirm an identity the service has evidence against;
 *  - SPEC_SERVICE_TYPE_DOMAIN_MISMATCH never offers one (hold-service-type-outside-spec-domain design D1): the service type the
 *    verdict binds and dispatchIntent sends is not one the catalogue pairs with the row it names, so a human confirming it would
 *    confirm a pair the service has evidence against;
 *  - OPERATION_DIVERGENCE offers one only when its producer marked it (OFFERS_OVERRIDE: the
 *    deterministic path classified no operation or 'unknown'); unmarked, it does not (fail closed). The
 *    handler's own OPERATION_DIVERGENCE, for a contradicted operation the merge did not report (issue
 *    #378, design D1), is never marked;
 *  - every other gating reason offers one.
 */
export function gatingWarningOffersOverride(warning: ResolutionError): boolean {
  if (
    warning.reason === 'AI_ONLY_UNCORROBORATED' ||
    warning.reason === 'VERIFICATION_CONTRADICTED' ||
    warning.reason === 'REQUEST_BODY_INCONSISTENT' ||
    warning.reason === 'SPEC_NOT_IN_CATALOGUE' ||
    warning.reason === 'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH'
  ) return false;
  if (warning.reason === 'OPERATION_DIVERGENCE') return warning[OFFERS_OVERRIDE] === true;
  return true;
}

/**
 * The closing sentence of a gating warning, chosen by gatingWarningOffersOverride, so the text says what the check does.
 * Only the not-overridable text depends on the reason: "Dispatch is withheld." and the hold's resendInstructionOf, the same
 * instruction dispatchIntent's refusal of an override gives for it, unless the caller passes its own `instruction` (the hold on a
 * domain ambiguity names what to send, domainAmbiguityHoldMessage). Starts with a space, like dispatchWithheldSentence.
 */
function withheldClosingSentence(warning: ResolutionError, thing: string, instruction: string = resendInstructionOf(warning.reason)): string {
  if (gatingWarningOffersOverride(warning)) return dispatchWithheldSentence(thing);
  return ` Dispatch is withheld. ${instruction}`;
}

/**
 * The failure reasons the AI_PATH_FAILED message may name when the AI path returned an unresolved
 * result (OpenSpec change location-gate-rescue-keeps-merge-warnings, design D3). `errors[].reason` of
 * an AI result is the model's own text, with no bound on its length or content, and service-written
 * messages carry no AI-written text (OpenSpec remove-text-echo-from-interpreted-guidance), so the
 * message names the reason only when it is one of these literals and reads "unknown reason"
 * otherwise. The set: the two reasons the service writes into an AI failure itself (PARSE_FAILURE in
 * parseAIResponse, INCOMPLETE_AI_RESPONSE in validateAIResolvedResult), RESOLUTION_FAILED (the third of
 * the infrastructure reasons the both-failed branch of the merge tests for), the reasons the prompt
 * tells the AI to write (CONFIDENCE_TOO_LOW, LOCATION_NOT_PROVIDED, SPEC_NOT_FOUND) and KB_UNAVAILABLE
 * (the deterministic reason the merge copies into an AI failure that carried none).
 */
const AI_FAILURE_REASONS_NAMED_IN_MESSAGE: ReadonlySet<string> = new Set([
  'PARSE_FAILURE',
  'INCOMPLETE_AI_RESPONSE',
  'RESOLUTION_FAILED',
  'CONFIDENCE_TOO_LOW',
  'LOCATION_NOT_PROVIDED',
  'SPEC_NOT_FOUND',
  'KB_UNAVAILABLE',
]);

/** The text the AI_PATH_FAILED message interpolates for an unresolved AI result: a known reason, never the AI's own text. */
function aiFailureReasonForMessage(aiResult: IntentResolutionResult): string {
  const reason: unknown = aiResult.errors?.[0]?.reason;
  return typeof reason === 'string' && AI_FAILURE_REASONS_NAMED_IN_MESSAGE.has(reason) ? reason : 'unknown reason';
}

/**
 * The AI's failure reasons as the logs may carry them (OpenSpec bound-ai-text-in-resolve-intent, D5): the reasons
 * of `aiResult.errors` that are in AI_FAILURE_REASONS_NAMED_IN_MESSAGE, each once and in the order each first
 * appears, and the number of entries whose reason is not in it. The log never carries any other AI-written reason
 * or part of one, and the list can not be longer than the set.
 */
function namedAiFailureReasons(aiResult: IntentResolutionResult): { aiReasons: string[]; aiUnrecognisedReasonCount: number } {
  const named = new Set<string>();
  let unrecognised = 0;
  for (const error of aiResult.errors ?? []) {
    if (AI_FAILURE_REASONS_NAMED_IN_MESSAGE.has(error.reason)) named.add(error.reason);
    else unrecognised += 1;
  }
  return { aiReasons: [...named], aiUnrecognisedReasonCount: unrecognised };
}

/**
 * The AI-written `specification.specId`, as the 'AI resolution succeeded' log line (issue #409) and the `resolutions` audit
 * row's `spec_id` (issue #449) carry it: at most MAX_AI_IDENTIFIER_LENGTH characters and one line, with credential-shaped text
 * redacted, so a model steered by the query text cannot put a long, multi-line or credential-bearing string into the log or
 * the stored row. The log and the row share this one function so the id a log line shows is the id the audit row holds, and an
 * operator can paste it into the `specId` audit filter (`spec_id = $n`, audit-query-service.ts).
 *
 * It is deliberately the normalising form (`boundAiText`'s default), unlike the `{ normalize: false }` cuts of a `reason` or
 * `code`: those are compared by exact string equality, so a rewrite could forge a service-owned value, while this id is only
 * logged and stored, never compared in the service, and `normalize: false` would leave its newlines and credentials in. A
 * legitimate catalogue id (`ispec-hss-001`: short, one token) passes through unchanged, so a filter by a real id still matches.
 * An id the rewrite changes (over 64 characters, with whitespace or a credential) was never a catalogue id; one that was cut
 * ends in the visible `...(truncated)` marker. An absent id stays absent (`undefined`). The result's own
 * `specification.specId` is not touched.
 */
function boundedSpecId(specId: unknown): string | undefined {
  return specId === undefined || specId === null ? undefined : boundAiText(specId, MAX_AI_IDENTIFIER_LENGTH);
}

/**
 * An AI-written identifier column of the `resolutions` audit row (issue #484): `domain_key`, `spec_key`, `location_id`,
 * `operation_service`, `operation_name` and `operation_class`, bounded exactly like `spec_id` (`boundedSpecId`): at most
 * MAX_AI_IDENTIFIER_LENGTH characters, one line, trimmed, credential-shaped text redacted, a cut one ending in the visible
 * `...(truncated)` marker. The normalising form on purpose, for the reason `boundedSpecId` gives: the service never reads
 * authority back from the row, and a catalogue value (`AU-NSW-SYD-HOSP-001`, `createIntent`, `ic-ms`) is one short token that
 * passes through unchanged, so an audit filter (`domain_key = $n`, `operation_name = $n`) by a real value still matches. An
 * absent value is `null`; an empty string stays empty. The result the row is built from is not touched.
 */
function boundedAuditIdentifier(value: unknown): string | null {
  return value === undefined || value === null ? null : boundAiText(value, MAX_AI_IDENTIFIER_LENGTH);
}

/**
 * The provider's own text for a failed AI path, bounded (OpenSpec bound-ai-text-in-resolve-intent, D4b): what the
 * AI_PATH_FAILED message and the Error handed to the logger carry. `undefined`, `null` and text that is empty once
 * bounded read "unknown error". The provider text is kept, not replaced by a generic phrase: it is the signal for
 * a credential or quota outage, and CI's rerun check greps the log for `Error during investigation`,
 * `API error:` and `sampling error`, which truncation at the end keeps.
 */
function boundedProviderText(raw: unknown): string {
  if (raw === undefined || raw === null) return 'unknown error';
  return boundAiText(raw, MAX_AI_TEXT_LENGTH) || 'unknown error';
}

/**
 * The most characters of the original error's stack frames the rebuilt Error carries (OpenSpec change
 * bound-ai-text-in-resolve-intent, D4b). V8 already limits a stack to `Error.stackTraceLimit` frames, and the frames of
 * a real stack hold no AI text. The cut is the bound for a stack that was written by hand, and for the one case the
 * frame check cannot see: a tail made entirely of frame-shaped lines, in a message shortened after its stack was read,
 * passes as frames (the accepted residual, design D4b "Residual, accepted (frame-shaped tail)"). That tail is AI text,
 * and this cut is what keeps it small.
 */
const MAX_LOGGED_STACK_FRAMES_LENGTH = 2000;

/**
 * The frames of an original Error's stack (`errorStackFrames`: the `at ...` lines that follow its header, or '' when they
 * cannot be told apart from the message with certainty), cut at `MAX_LOGGED_STACK_FRAMES_LENGTH`. The cut is also what
 * keeps small the accepted residual of a tail made entirely of frame-shaped lines (design D4b "Residual, accepted
 * (frame-shaped tail)").
 */
function originalStackFrames(original: Error): string {
  return errorStackFrames(original).slice(0, MAX_LOGGED_STACK_FRAMES_LENGTH);
}

/**
 * The Error handed to `logger.error` for a failed AI path, rebuilt with the bounded text. The logger prints the
 * Error's message and its stack, and the stack's first line repeats the message, so bounding the message of the
 * original is not enough: the original is not logged. Its name is kept, capped as an identifier, when the
 * original is an Error. So are its stack frames, when they can be separated from the message with certainty
 * (`originalStackFrames`): the rejected branch is reached mainly by a bug in our own code, and then the frames are
 * the incident signal. They follow the rebuilt header, and the original message does not go with them, except for the
 * accepted residual of a tail made entirely of frame-shaped lines (see `originalStackFrames`), which is cut at
 * `MAX_LOGGED_STACK_FRAMES_LENGTH`. Without frames the rebuilt Error keeps its own stack, from this site (debug mode
 * still logs the provider failure).
 */
function boundedProviderError(text: string, original?: unknown): Error {
  const error = new Error(text);
  if (original instanceof Error) {
    const name = boundAiText(original.name, MAX_AI_IDENTIFIER_LENGTH, { normalize: false });
    if (name) error.name = name;
    const frames = originalStackFrames(original);
    if (frames) error.stack = `${error.name}: ${error.message}${frames}`;
  }
  return error;
}

/**
 * PRD #57: any AI/regex divergence warning must gate dispatch (require
 * override) rather than silently passing through with just a warning. Used
 * by handleResolveIntentTool's dispatch gate (evaluateDispatchGate) — kept as a
 * single shared list so the gate isn't special-cased per divergence type.
 *
 * PRD #64 extends this beyond true divergence: LOCATION_NOT_GROUNDED fires
 * even when AI and regex AGREE, if that agreed-upon value was never verified
 * against the KB — agreement between two independently-computed values is
 * not the same guarantee as a grounded match. Named for what it gates
 * (dispatch), not "divergence", since it's no longer exclusively that.
 *
 * AI_ONLY_UNCORROBORATED is the provenance backstop for AI-only writes (see
 * applyAiOnlyProvenanceWarning): it gates on which merge branch produced the
 * result, not on any field the AI supplied.
 *
 * VERIFICATION_CONTRADICTED (OpenSpec change hold-on-contradicted-verification,
 * issue #347) gates on the per-field comparison of the returned reading, which
 * also builds `verification`: the deterministic reading contradicts the
 * specification or service type, which the merge never compares. The handler
 * adds it after the display step (applyVerificationContradictions), so the
 * `verification` key itself is still never read here.
 *
 * REQUEST_BODY_INCONSISTENT (OpenSpec change close-contradicted-reading-gaps,
 * issue #388) gates on the request body the verdict binds and dispatchIntent
 * sends: where the deterministic path has no specification or service type to
 * compare it with, a body copy that is not the result's own top-level value is a
 * body the result does not describe. The handler adds it in the same step, and
 * no override lifts it. The same step adds an OPERATION_DIVERGENCE, unmarked so
 * it refuses override, for a contradicted operation the merge did not report
 * (issue #378); that reason is already in this set.
 *
 * SPEC_NOT_IN_CATALOGUE (OpenSpec change hold-spec-identity-outside-catalogue,
 * issue #407) gates on the specification identity itself: where the deterministic
 * path has no specification to compare it with, the result's top-level specId,
 * specKey and IRI must together be one row of the catalogue the deterministic
 * path parsed, else the identity the verdict binds (and IC-MS authorises by) is
 * one the service has evidence against. The handler adds it in the same step, and
 * no override lifts it.
 *
 * SPEC_SERVICE_TYPE_DOMAIN_MISMATCH (OpenSpec change hold-service-type-outside-spec-domain,
 * issue #430) gates on the pair the identity makes with the service type: where the
 * deterministic path has no specification and the result's top-level specId, specKey and
 * IRI are one catalogue row, its top-level service type must be one of a domain that holds
 * that row (per-domain data the deterministic path parsed), else the pair the verdict binds
 * is one the service has evidence against. The handler adds it in the same step, after
 * SPEC_NOT_IN_CATALOGUE (which it never sits beside), and no override lifts it.
 */
const DISPATCH_GATING_WARNING_REASONS = new Set([
  'OPERATION_DIVERGENCE',
  'LOCATION_DIVERGENCE',
  'PREFERENCE_DIVERGENCE',
  'TARGETS_DIVERGENCE',
  'CONSTRAINTS_DIVERGENCE',
  'LOCATION_NOT_GROUNDED',
  'DOMAIN_AMBIGUITY_DIVERGENCE',
  'AI_ONLY_UNCORROBORATED',
  'VERIFICATION_CONTRADICTED',
  'REQUEST_BODY_INCONSISTENT',
  'SPEC_NOT_IN_CATALOGUE',
  'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH',
  // Deliberately NOT included: AI_VALUE_UNCORROBORATED. It always fires
  // alongside TARGETS_DIVERGENCE/CONSTRAINTS_DIVERGENCE for the same field,
  // which already gates dispatch — it's a severity refinement for a human/
  // override workflow to triage, not an independent gating condition.
  // Deliberately NOT included: DETERMINISTIC_PATH_PARTIAL. It is informational:
  // the partial states that matter already coincide with a gating warning
  // (LOCATION_NOT_GROUNDED, OPERATION_DIVERGENCE), and gating on it would withhold
  // a write that is dispatchable today. Its message therefore never uses
  // dispatchWithheldSentence, which is for the reasons in this set only.
  // Deliberately NOT included: VERIFICATION_CONTRADICTED_ADVISORY. A contradicted
  // location is already held wherever it can occur (LOCATION_DIVERGENCE, or the
  // AI-only and domain-ambiguity holds), so the advisory only names it
  // (hold-on-contradicted-verification design D1). A gating and a non-gating warning
  // cannot share a reason, hence two reasons (design D3). A contradicted operation no
  // longer gets the advisory: it is held by an OPERATION_DIVERGENCE that refuses
  // override (close-contradicted-reading-gaps design D1).
]);

/**
 * PRD #57: same gap as targets, for `constraints.serviceClass` / `.priority`
 * / `.redundancyRequired`. `locationId` stays exclusively owned by
 * reconcileLocationFromRegex above; `serviceType` stays out of scope here —
 * it's governed by entityConfidence.serviceType/spec matching, a separate
 * mechanism.
 */
function reconcileConstraintsFromRegex(
  target: IntentResolutionResult,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string
): void {
  const aiConstraints = target.constraints;
  const regexConstraints = regexResult.constraints;
  if (!aiConstraints || !regexConstraints) return;

  const divergingFields = CONSTRAINTS_COMPARED_FIELDS.filter((field) => {
    const aiValue = aiConstraints[field];
    const regexValue = regexConstraints[field];
    return aiValue !== undefined && regexValue !== undefined && aiValue !== regexValue;
  });
  if (divergingFields.length === 0) return;

  logger.warn('AI and regex disagree on constraints', { requestId, divergingFields, aiConstraints, regexConstraints });
  pushWarning(target, {
    code: 'VALIDATION_WARNING',
    reason: 'CONSTRAINTS_DIVERGENCE',
    message: `AI and deterministic resolution disagreed on constraints (${divergingFields.join(', ')}). AI values returned as authoritative.${dispatchWithheldSentence('constraints')}`,
    httpStatus: 200,
  });

  // See the matching comment in reconcileTargetsFromRegex — same
  // corroboration check, scoped to the constraints fields this function owns.
  const uncorroboratedFields = divergingFields.filter((field) => aiConstraints[field] !== HARDCODED_RESOLUTION_DEFAULTS[field]);
  if (uncorroboratedFields.length > 0) {
    logger.warn('AI constraints value uncorroborated by regex or hardcoded default', { requestId, uncorroboratedFields, aiConstraints });
    pushWarning(target, {
      code: 'VALIDATION_WARNING',
      reason: 'AI_VALUE_UNCORROBORATED',
      message: `AI's value for ${uncorroboratedFields.join(', ')} matches neither the deterministic path's resolved value nor the system's fallback default — treat with extra caution before overriding.`,
      httpStatus: 200,
    });
  }
}

/**
 * Drop a trailing "than/over <rejected option>" clause that follows a
 * "prefer" cue (e.g. "prefered wireless than wired") — that clause names
 * the option the user explicitly does NOT want. Without this, naive
 * substring alias matching picks up "wired" and wrongly reports "fibre",
 * the exact opposite of the stated preference. Only strips when "prefer"
 * actually appears before the comparative word, so unrelated uses of
 * "over" (e.g. "create slice in Sydney over private wireless", where
 * "over" just means "regarding") are left untouched.
 */
function stripComparativeRejection(intent: string): string {
  const preferMatch = /\bprefer\w*\b/i.exec(intent);
  if (!preferMatch) return intent;
  const rest = intent.slice(preferMatch.index);
  const comparativeMatch = /\b(?:than|over)\b/i.exec(rest);
  if (!comparativeMatch) return intent;
  return intent.slice(0, preferMatch.index + comparativeMatch.index);
}

/**
 * Extract a domain-normalized preferredAccessTechnology value from free
 * text, using the resolved domain's own KB-declared aliases (see
 * parseAccessTechAliasesFromKB / DomainResolutionContext.accessTechAliases)
 * — the same findBestAliasMatch exact-word-boundary/substring/word-count
 * scorer already used for serviceType alias matching. Returns undefined if
 * no domain resolved or nothing matched.
 *
 * accessTechExclusions (parseAccessTechExclusionsFromKB /
 * DomainResolutionContext.accessTechExclusions) lists longer phrases — e.g.
 * "private wireless" — that must NOT resolve to any technology in this
 * domain even though they contain a shorter alias ("wireless"). An exclusion
 * is checked first, on its own, via the same word-boundary-safe
 * textMatchesAccessTechExclusion helper the AI-value guard uses, and short-
 * circuits to undefined before any alias is scored. Exclusions are
 * deliberately NOT folded into the findBestAliasMatch call alongside ordinary
 * aliases: that made exclusion precedence an incidental side effect of
 * scoring (a 2-word exclusion phrase happening to outscore the 1-word alias
 * it contains, via the word-count-first tiebreak), which neither holds for a
 * shorter-or-equal-length exclusion phrase nor guarantees a real word
 * boundary — findBestAliasMatch's unbounded indexOf fallback would let
 * "private wirelessnetwork" count as an exclusion. Alias scoring below is
 * unchanged for ordinary (non-exclusion) matching.
 */
function extractAccessTechnology(
  intent: string,
  accessTechAliases: Record<string, string> | undefined,
  accessTechExclusions: string[] = []
): string | undefined {
  if (!accessTechAliases) return undefined;
  const aliases = Object.keys(accessTechAliases);
  if (aliases.length === 0) return undefined;
  // stripComparativeRejection is idempotent, so pre-stripping here stays
  // correct even though textMatchesAccessTechExclusion also strips its input.
  const strippedIntent = stripComparativeRejection(intent);
  if (textMatchesAccessTechExclusion(strippedIntent, accessTechExclusions)) return undefined;
  const match = findBestAliasMatch(strippedIntent, aliases);
  if (!match) return undefined;
  return accessTechAliases[match.alias.toLowerCase()];
}

/**
 * Whether `intent` matches one of this domain's KB-declared
 * accessTechExclusions phrases (see extractAccessTechnology's doc comment).
 * Shared by both paths that need the exclusion decision: extractAccessTechnology
 * (regex-only path) checks it before scoring any alias, and
 * reconcilePreferencesFromRegex uses it to strip an AI-provided
 * preferredAccessTechnology value even when it is otherwise a valid enum
 * member for this domain — an exclusion is a statement about the intent
 * text itself ("this phrase names a technology outside the enum"), not
 * about enum membership, so it must be checked independently of
 * isValidAccessTechnology and independently of which path (AI or regex)
 * produced the candidate value.
 *
 * Deliberately does NOT use findBestAliasMatch/scoreAliasMatch here: that
 * scorer falls back to an unbounded indexOf substring match when no
 * word-boundary match is found, which is intentional for ordinary alias
 * matching but wrong for this guard — it overrides/deletes an AI value
 * based solely on this boolean, so an embedded/no-boundary occurrence (e.g.
 * "private wireless" inside "private wirelessnetwork") must NOT count as a
 * match. Only an actual \b-bounded phrase match qualifies.
 */
function textMatchesAccessTechExclusion(intent: string, accessTechExclusions: string[] | undefined): boolean {
  if (!accessTechExclusions || accessTechExclusions.length === 0) return false;
  const strippedIntent = stripComparativeRejection(intent);
  return accessTechExclusions.some((exclusion) => {
    const escaped = exclusion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(strippedIntent);
  });
}

/** Whether `value` is one of the resolved domain's own KB-declared preferredAccessTechnology canonical values. */
function isValidAccessTechnology(accessTechAliases: Record<string, string> | undefined, value: string | undefined): boolean {
  if (!accessTechAliases || value === undefined) return false;
  return Object.values(accessTechAliases).includes(value);
}

/**
 * Reconcile preferredAccessTechnology from regex into an AI-derived result.
 * Unlike operation/location, this field was never reconciled at all — the
 * final response used AI's own value verbatim, with no fallback to regex's
 * deterministic computation (intentRegexResolution's prefTech regex, which
 * only ever produces one of the three valid enum values or nothing).
 *
 * Per ii_ms_specification.md §6.3, preferredAccessTechnology is explicitly a
 * *soft* preference: II MS only "preserves preferences for downstream
 * selection guidance" (never validates or resolves them, unlike hard
 * constraints such as location — §6.2, §2.1 step 4/7) and "does not reject
 * the intent only because a preference cannot be satisfied." So a wrong-but-
 * valid guess here is low-stakes — at most an ignorable hint, not a
 * misconfiguration of the hard targets that actually govern delivery. That
 * changes the policy from location's: trust any AI value that is a valid
 * enum member outright, no regex corroboration required. Regex only fills
 * the gap when AI's value is missing or outside the enum — schema validity
 * (additionalProperties: false) is still non-negotiable, since an arbitrary
 * string would fail admission at the IC-MS/ID-MS schema layer regardless of
 * how "soft" II-MS's downstream treatment is.
 *
 * Validity is domain-specific: each resolved domain declares its own enum
 * via its own KB resolution-config.md preferredAccessTechnology block (see
 * parseAccessTechAliasesFromKB) — a value valid for one domain is not
 * necessarily valid for another, so the check is keyed off the resolved
 * domain's own accessTechAliases map (passed in from intentRegexResolution
 * via mergeAIandRegexResults), not a universal set.
 *
 * accessTechExclusions/intent additionally guard against an AI-provided
 * value that is enum-valid but names a technology this domain's
 * preferredAccessTechnologyExclusions list says the intent text excludes
 * (e.g. AI emits "5G" for "private wireless" — a valid enum member, but the
 * wrong one for that phrase). That check is independent of enum validity, so
 * it runs before — and can override — the "AI's value wins" branch below.
 */
function reconcilePreferencesFromRegex(
  target: IntentResolutionResult,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string,
  accessTechAliases: Record<string, string> | undefined,
  accessTechExclusions?: string[],
  intent?: string
): void {
  const targetContext = (target.requestBody as { expression?: { expressionValue?: { context?: PreferencesContext } } } | undefined)
    ?.expression?.expressionValue?.context;
  const regexContext = (regexResult.requestBody as { expression?: { expressionValue?: { context?: PreferencesContext } } } | undefined)
    ?.expression?.expressionValue?.context;
  if (!targetContext) return;

  const serviceType = target.constraints?.serviceType;
  const targetPrefTech = targetContext.preferences?.preferredAccessTechnology;
  const regexPrefTech = regexContext?.preferences?.preferredAccessTechnology;

  if (targetPrefTech !== undefined && intent !== undefined && textMatchesAccessTechExclusion(intent, accessTechExclusions)) {
    logger.warn('Discarding AI preferredAccessTechnology — intent text names a technology excluded from this domain\'s enum', {
      requestId,
      serviceType,
      aiValue: targetPrefTech,
    });
    pushWarning(target, {
      code: 'VALIDATION_WARNING',
      reason: 'PREFERENCE_DIVERGENCE',
      message: `AI's preferredAccessTechnology ("${targetPrefTech}") names a technology excluded from ${serviceType}'s enum by the intent text — it was removed.${dispatchWithheldSentence('preference')}`,
      httpStatus: 200,
    });
    delete targetContext.preferences;
    return;
  }

  if (targetPrefTech !== undefined && isValidAccessTechnology(accessTechAliases, targetPrefTech)) {
    // AI's own value is valid for this domain — keep it regardless of regex
    // (soft preference). But if regex independently computed a DIFFERENT
    // value that's also valid for this domain, that's a genuine
    // disagreement the previous early return here used to hide entirely —
    // mirrors OPERATION_DIVERGENCE and the location-divergence fix above:
    // warn on the disagreement itself, even though AI's value still wins.
    // Regex being wrong (invalid for this domain) isn't a real competing
    // answer, so that case stays silent.
    if (
      regexPrefTech !== undefined &&
      regexPrefTech !== targetPrefTech &&
      isValidAccessTechnology(accessTechAliases, regexPrefTech)
    ) {
      logger.info('AI and regex disagreed on preferredAccessTechnology (both valid for domain)', {
        requestId,
        serviceType,
        aiValue: targetPrefTech,
        regexValue: regexPrefTech,
      });
      pushWarning(target, {
        code: 'VALIDATION_WARNING',
        reason: 'PREFERENCE_DIVERGENCE',
        message: `AI and deterministic resolution disagreed on preferredAccessTechnology (both valid for ${serviceType}); AI's value ("${targetPrefTech}") was kept (soft preference), but the deterministic path independently computed "${regexPrefTech}".${dispatchWithheldSentence('preference')}`,
        httpStatus: 200,
      });
    }
    return;
  }

  if (regexPrefTech !== undefined && isValidAccessTechnology(accessTechAliases, regexPrefTech)) {
    logger.info('Using regex preferredAccessTechnology (AI missing or invalid for this domain)', {
      requestId,
      serviceType,
      aiValue: targetPrefTech,
      regexValue: regexPrefTech,
    });
    // Only a genuine correction (AI had a value, it was invalid) counts as a
    // divergence worth warning on — AI simply omitting the field is a silent
    // gap-fill, mirroring operation's silent-on-omission handling.
    if (targetPrefTech !== undefined) {
      pushWarning(target, {
        code: 'VALIDATION_WARNING',
        reason: 'PREFERENCE_DIVERGENCE',
        message: `AI's preferredAccessTechnology ("${targetPrefTech}") is not valid for ${serviceType}; the deterministic path's value ("${regexPrefTech}") was used instead.${dispatchWithheldSentence('preference')}`,
        httpStatus: 200,
      });
    }
    targetContext.preferences = { preferredAccessTechnology: regexPrefTech };
    return;
  }

  if (targetContext.preferences !== undefined) {
    // Either AI emitted a value outside this domain's valid enum (and regex
    // found nothing to fall back to), or AI left a literal empty object
    // (`"preferences": {}`) instead of omitting the key entirely — a common
    // LLM JSON-generation quirk despite the prompt's explicit "OMIT
    // preferences entirely" instruction. Strip it either way: schema
    // validity is non-negotiable even though the field is semantically
    // "soft", and an empty placeholder object is exactly the "inventing a
    // value" the prompt says not to do, just via omission instead of a
    // string.
    if (targetPrefTech !== undefined) {
      logger.warn('Discarding invalid AI preferredAccessTechnology (not in this domain\'s downstream enum)', {
        requestId,
        serviceType,
        aiValue: targetPrefTech,
      });
      pushWarning(target, {
        code: 'VALIDATION_WARNING',
        reason: 'PREFERENCE_DIVERGENCE',
        message: `AI's preferredAccessTechnology ("${targetPrefTech}") is not valid for ${serviceType} and the deterministic path had no fallback value — it was removed.${dispatchWithheldSentence('preference')}`,
        httpStatus: 200,
      });
    }
    delete targetContext.preferences;
  }
}

/**
 * Canonical structural shape of the POST /intentManagement/v5/intent body —
 * see prompts/intent-resolution.md Step 4 and the downstream expression
 * schema (examples/knowledgebase/im/baseline/intent/id-ms/id_ms_specification.md
 * Appendix A, additionalProperties: false at every level). Unlike submit,
 * location, and preferredAccessTechnology, no other field is reconciled or
 * validated anywhere in this pipeline — a hallucinated sibling key at any of
 * these levels (e.g. the AI adding "roamingRequired" beside
 * preferredAccessTechnology, observed live via manual curl testing) would
 * otherwise pass straight through to IC-MS/ID-MS, which enforces
 * additionalProperties:false there and would reject the request outright.
 */
const REQUEST_BODY_ALLOWED_KEYS = new Set([
  'name', 'humanExpression', 'submit', 'intentSpecification', 'expression', 'priority', '@type', '@baseType',
]);
const INTENT_SPECIFICATION_ALLOWED_KEYS = new Set(['id', 'specKey']);
const EXPRESSION_ALLOWED_KEYS = new Set(['@type', '@baseType', 'iri', 'expressionValue']);
const EXPRESSION_VALUE_ALLOWED_KEYS = new Set(['context']);
const CONTEXT_ALLOWED_KEYS = new Set(['targets', 'constraints', 'preferences']);
const TARGETS_ALLOWED_KEYS = new Set(['maxLatencyMs', 'minAvailabilityPercent', 'maxJitterMs', 'maxPacketLossPercent']);
const CONSTRAINTS_ALLOWED_KEYS = new Set(['location', 'serviceType', 'serviceClass', 'priority', 'redundancyRequired']);
const LOCATION_ALLOWED_KEYS = new Set(['locationId', 'locationType', 'geographicScope']);
const PREFERENCES_ALLOWED_KEYS = new Set(['preferredAccessTechnology']);

/** Delete any key of `obj` that isn't in `allowed`, logging each removal for observability. */
function stripUnknownKeys(
  obj: Record<string, unknown> | undefined,
  allowed: Set<string>,
  path: string,
  logger: Logger,
  requestId: string
): void {
  if (!obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      logger.warn('Stripping field with no slot in the downstream IC-MS/ID-MS schema', {
        requestId,
        path: `${path}.${key}`,
      });
      delete obj[key];
    }
  }
}

/**
 * Consumer-submitted vs server-managed field split for POST /intentSpecification
 * (ID MS), per id_ms_spec_profile_decision.md §4/§7/§8. Parallel to
 * REQUEST_BODY_ALLOWED_KEYS above but for the IntentSpecification shape —
 * server-managed fields (id, draftId, version, href, _links, lifecycleStatus,
 * timestamps) must never be present in a create request.
 *
 * This is the CREATE profile. It is also applied to the specification-draft PUT (`replaceDraft`, issue #403), because this repository
 * holds no schema for that PUT (catalogue/intent-operations.openapi.yaml gives its body only as `type: object`). Compared with the
 * ID-MS manifest (im repo, baseline/intent/id-ms/ID-MS-UNIFIED-MANIFEST.yaml, last changed at im 3142765f, 2026-12-05): every key kept
 * here is caller-writable, and no server-managed key is kept, so a draft PUT cannot activate. The manifest also lets a draft PUT (and a
 * create) carry `naasId`, `naasMajorVersion`, `naasLifecycleStatus` and the TMF fields `attachment`, `constraint`,
 * `entitySpecRelationship`, `intentSpecRelationship`; this profile drops them (lost features, not a safety problem). Tracked in
 * issue #504; tests/unit/tools/intent-resolution-replace-draft-spec-body.test.ts pins the current profile.
 */
const SPEC_REQUEST_BODY_ALLOWED_KEYS = new Set([
  'specKey', 'name', 'description', 'isBundle', 'validFor', 'relatedParty',
  'specCharacteristic', 'expressionSpecification', 'targetEntitySchema',
  '@type', '@baseType', '@schemaLocation', 'intentBehaviour', 'intentLayer',
]);
const SPEC_EXPRESSION_SPECIFICATION_ALLOWED_KEYS = new Set(['@type', 'expressionLanguage', 'iri']);
const SPEC_TARGET_ENTITY_SCHEMA_ALLOWED_KEYS = new Set(['@type', '@schemaLocation', 'schemaHash', 'schemaVersion']);
const SPEC_CHARACTERISTIC_ALLOWED_KEYS = new Set([
  '@type', 'id', 'name', 'description', 'valueType', 'configurable',
  'minCardinality', 'maxCardinality', 'characteristicValueSpecification',
]);

/**
 * Strip any field with no slot in ID MS's consumer-submitted IntentSpecification
 * profile — mirrors stripUnknownRequestFields for the spec-authoring shape.
 * Must run before the dispatch confirmation token is signed, same reason as
 * the Intent stripper: the signed body must match exactly what gets sent
 * downstream.
 */
export function stripUnknownSpecFields(
  result: IntentResolutionResult,
  logger: Logger,
  requestId: string
): void {
  const body = result.requestBody;
  if (!body) return;
  stripUnknownKeys(body, SPEC_REQUEST_BODY_ALLOWED_KEYS, 'requestBody', logger, requestId);

  const expressionSpecification = body.expressionSpecification as Record<string, unknown> | undefined;
  stripUnknownKeys(expressionSpecification, SPEC_EXPRESSION_SPECIFICATION_ALLOWED_KEYS, 'requestBody.expressionSpecification', logger, requestId);

  const targetEntitySchema = body.targetEntitySchema as Record<string, unknown> | undefined;
  stripUnknownKeys(targetEntitySchema, SPEC_TARGET_ENTITY_SCHEMA_ALLOWED_KEYS, 'requestBody.targetEntitySchema', logger, requestId);

  const specCharacteristic = body.specCharacteristic as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(specCharacteristic)) {
    specCharacteristic.forEach((characteristic, index) => {
      stripUnknownKeys(characteristic, SPEC_CHARACTERISTIC_ALLOWED_KEYS, `requestBody.specCharacteristic[${index}]`, logger, requestId);
    });
  }
}

/**
 * Body-level version of the Intent field allowlist strip, used by
 * stripUnknownRequestFields (createIntent, via IntentResolutionResult). IC-MS
 * itself preserves any field omitted from a PUT/POST body rather than nulling
 * it, so this only removes fields the schema has no slot for at all — it
 * never adds or nulls anything.
 */
export function stripUnknownIntentBodyFields(
  body: Record<string, unknown> | undefined,
  logger: Logger,
  requestId: string
): void {
  if (!body) return;
  stripUnknownKeys(body, REQUEST_BODY_ALLOWED_KEYS, 'requestBody', logger, requestId);

  const intentSpecification = body.intentSpecification as Record<string, unknown> | undefined;
  stripUnknownKeys(intentSpecification, INTENT_SPECIFICATION_ALLOWED_KEYS, 'requestBody.intentSpecification', logger, requestId);

  const expression = body.expression as Record<string, unknown> | undefined;
  stripUnknownKeys(expression, EXPRESSION_ALLOWED_KEYS, 'requestBody.expression', logger, requestId);

  const expressionValue = expression?.expressionValue as Record<string, unknown> | undefined;
  stripUnknownKeys(expressionValue, EXPRESSION_VALUE_ALLOWED_KEYS, 'requestBody.expression.expressionValue', logger, requestId);

  const context = expressionValue?.context as Record<string, unknown> | undefined;
  stripUnknownKeys(context, CONTEXT_ALLOWED_KEYS, 'requestBody.expression.expressionValue.context', logger, requestId);

  const targets = context?.targets as Record<string, unknown> | undefined;
  stripUnknownKeys(targets, TARGETS_ALLOWED_KEYS, 'requestBody.expression.expressionValue.context.targets', logger, requestId);

  const constraints = context?.constraints as Record<string, unknown> | undefined;
  stripUnknownKeys(constraints, CONSTRAINTS_ALLOWED_KEYS, 'requestBody.expression.expressionValue.context.constraints', logger, requestId);

  const location = constraints?.location as Record<string, unknown> | undefined;
  stripUnknownKeys(location, LOCATION_ALLOWED_KEYS, 'requestBody.expression.expressionValue.context.constraints.location', logger, requestId);

  const preferences = context?.preferences as Record<string, unknown> | undefined;
  stripUnknownKeys(preferences, PREFERENCES_ALLOWED_KEYS, 'requestBody.expression.expressionValue.context.preferences', logger, requestId);
  if (preferences && Object.keys(preferences).length === 0) {
    delete context!.preferences;
  }
}

/**
 * Strip any field the AI emitted that has no place in the downstream
 * additionalProperties:false schema before the request can be dispatched.
 * This is a pure allowlist filter — it never invents or corrects a value
 * (that's reconcilePreferencesFromRegex/reconcileLocationFromRegex's job for
 * the three fields that get semantic reconciliation); it only removes keys
 * the schema has no slot for at all. Must run before the dispatch
 * confirmation token is signed (see handleResolveIntentTool) so the signed
 * body matches exactly what gets sent downstream.
 */
export function stripUnknownRequestFields(
  result: IntentResolutionResult,
  logger: Logger,
  requestId: string
): void {
  stripUnknownIntentBodyFields(result.requestBody, logger, requestId);
}

/**
 * The request body of an authorSpecDraft result is the service's constant (buildSpecActivationBody), whichever
 * path produced the result (OpenSpec own-spec-activation-body-in-resolve-intent, issue #256). The deterministic
 * path returns it, but the AI's object is the result on a both-resolved merge and on an AI-only result, and the
 * AI's `requestBody` is any record: an extra key, a `lifecycleStatus` other than ACTIVE or no body at all was
 * shown for confirmation and signed as it was. An allowlist strip cannot repair a wrong or missing value (it only
 * deletes keys, and neither existing allowlist has a slot for `lifecycleStatus`), so the body is replaced, not
 * filtered. A result with no body that is not resolved is left as it is: nothing is invented for it. Must run
 * before the dispatch confirmation token is signed (see handleResolveIntentTool). The log line carries counts and
 * a boolean only, never a key or a value the AI wrote.
 */
function applySpecActivationBody(
  result: IntentResolutionResult,
  logger: Logger,
  requestId: string
): void {
  const written = result.requestBody;
  const hadBody = written !== undefined && written !== null;
  if (!hadBody && !result.resolved) return;
  const body = buildSpecActivationBody();
  if (JSON.stringify(written) !== JSON.stringify(body)) {
    logger.info('Replaced the request body of an authorSpecDraft result with the service activation body', {
      requestId,
      hadBody,
      bodyKeyCount: typeof written === 'object' && written !== null ? Object.keys(written).length : null,
    });
  }
  result.requestBody = body;
}

/** Render an alias collision as a non-fatal resolution warning. */
function aliasCollisionToWarning(collision: AliasCollision): ResolutionError {
  return {
    code: 'KB_HYGIENE',
    reason: 'ALIAS_COLLISION',
    message:
      `Service-type alias "${collision.alias}" is claimed by multiple domains ` +
      `(${collision.domains.join(', ')} → ${collision.canonicalTypes.join(', ')}). ` +
      'Intents using this alias will be treated as ambiguous until the aliases are made disjoint.',
    httpStatus: 200,
  };
}

/** Render a spec Query Pattern collision as a non-fatal resolution warning. */
function specPatternCollisionToWarning(collision: AliasCollision): ResolutionError {
  return {
    code: 'KB_HYGIENE',
    reason: 'SPEC_PATTERN_COLLISION',
    message:
      `Spec Query Pattern "${collision.alias}" is claimed by multiple domains ` +
      `(${collision.domains.join(', ')} → ${collision.canonicalTypes.join(', ')}). ` +
      'Intents using this pattern will be treated as ambiguous until the patterns are made disjoint.',
    httpStatus: 200,
  };
}

function wrapMcpResponse(response: unknown): McpToolResponse {
  // Replacer to omit null values and keep the response clean
  const replacer = (_key: string, value: unknown) => value === null ? undefined : value;
  const text = JSON.stringify(response, replacer, 2);
  // structuredContent must be null-free the same way `text` is — Zod's
  // .optional() (used throughout RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA) accepts
  // undefined, not null, so re-parsing the already-cleaned text avoids a
  // validation mismatch between the two representations of the same result.
  return { content: [{ type: 'text' as const, text }], structuredContent: JSON.parse(text) };
}

/**
 * Universal KB-driven locationType/geographicScope correction (PRD #60),
 * applied to the FINAL resolved result regardless of which merge branch
 * produced it. Fixes two gaps: (1) the "only AI succeeded" branch never
 * called the old inferLocationSemantics at all, so AI's free-formed values
 * (copied from the domain's raw resolution-config defaults, not the actual
 * resolved location) passed straight through; (2) even when AI and regex
 * already agreed on locationId (no override needed), AI's own nested
 * location object was never corrected. Mutates `result` in place; a no-op
 * when locationSemantics wasn't threaded through (e.g. no domain resolved)
 * or the result has no locationId/requestBody location object to correct.
 */
function applyLocationSemanticsCorrection(
  result: IntentResolutionResult,
  locationSemantics?: LocationSemanticsContext
): void {
  if (!locationSemantics) return;
  const locationId = result.constraints?.locationId;
  if (!locationId) return;

  const corrected = deriveLocationSemantics(
    locationId,
    locationSemantics.locationTypesById,
    locationSemantics.locationGeoScopesById,
    locationSemantics.defaults
  );

  const context = (result.requestBody as
    { expression?: { expressionValue?: { context?: { constraints?: { location?: Record<string, unknown> } } } } } | undefined
  )?.expression?.expressionValue?.context;
  if (context?.constraints?.location) {
    context.constraints.location.locationType = corrected.locationType;
    context.constraints.location.geographicScope = corrected.geographicScope;
  }
}

/**
 * PRD #73: fills `targets`/`constraints` fields AI left entirely unset
 * (`=== undefined`) from the resolved domain's KB-parsed defaults — used
 * only in the "only AI succeeded" branch, where there's no `regexResult` to
 * reconcile against (unlike reconcileTargetsFromRegex/
 * reconcileConstraintsFromRegex, which compare two independently-computed
 * values). A present-but-generic value (e.g. AI authoring `serviceClass:
 * "standard"` itself) is not a gap and is deliberately left untouched — see
 * design.md's scope note for why that's a distinct, not-yet-addressed gap.
 *
 * `targets` is initialized to `{}` when entirely absent (cross-agent review
 * CR-001, PRD #73) — unlike `constraints`, it has no required fields, so
 * synthesizing an empty object to fill is always safe. `constraints` is
 * deliberately NOT synthesized when entirely absent: it requires `locationId`
 * (`IntentResolutionResult['constraints']`), which has no KB default, and by
 * the time this branch runs, `validateAIResolvedResult`
 * (src/tools/intent-resolution.ts:502-556) has already downgraded any
 * resolved:true, non-read/destructive AI result missing
 * `constraints.serviceType` to resolved:false — so a genuinely resolved
 * create-class result always has `constraints` present here. The only way
 * `constraints` reaches this function still undefined is an exempt read/
 * destructive operation, which correctly carries no create-body at all
 * (mirrors regex's own read/destructive early-return contract) — fabricating
 * one would be wrong, not just risky.
 */
function backfillTargetsConstraintsFromDefaults(
  result: IntentResolutionResult,
  locationSemantics?: LocationSemanticsContext
): void {
  if (!locationSemantics) return;
  const defaults = locationSemantics.defaults;

  if (!result.targets) result.targets = {};
  for (const field of TARGETS_COMPARED_FIELDS) {
    if (result.targets[field] === undefined) {
      result.targets[field] = defaults[field];
    }
  }

  if (result.constraints) {
    for (const field of CONSTRAINTS_COMPARED_FIELDS) {
      if (result.constraints[field] === undefined) {
        result.constraints[field] = defaults[field] as never;
      }
    }
  }
}

/** How many contested services the DOMAIN_AMBIGUITY_DIVERGENCE message names; the rest are counted ("and N more"). */
const MAX_NAMED_CONTESTED_SERVICES = 5;

/**
 * The contested services as the DOMAIN_AMBIGUITY_DIVERGENCE message names them (OpenSpec
 * bound-ai-text-in-resolve-intent, D6). Either path may be the one that flagged them, and the AI's candidates are
 * unvalidated text, so each name is bounded (MAX_AI_IDENTIFIER_LENGTH, as one line), at most
 * MAX_NAMED_CONTESTED_SERVICES are named, and the rest are counted. A short service type appears as it always did.
 * Reads "a competing service" when there is no usable name.
 */
function formatContestedServices(candidates: ReadonlyArray<{ serviceType: string }>): string {
  const names = contestedServiceNames(candidates);
  return names.length === 0 ? 'a competing service' : formatServiceNames(names);
}

/** The usable names of the contested services, each bounded as formatContestedServices says; none when no candidate has one. */
function contestedServiceNames(candidates: ReadonlyArray<{ serviceType: string }>): string[] {
  return candidates
    .map((candidate) => boundAiText(candidate.serviceType, MAX_AI_IDENTIFIER_LENGTH))
    .filter((name) => name.length > 0);
}

/** At most MAX_NAMED_CONTESTED_SERVICES names, then "and N more". */
function formatServiceNames(names: readonly string[]): string {
  const named = names.slice(0, MAX_NAMED_CONTESTED_SERVICES).join(', ');
  const rest = names.length - MAX_NAMED_CONTESTED_SERVICES;
  return rest > 0 ? `${named} and ${rest} more` : named;
}

/**
 * The one definition of a complete domain candidate, for the ingress check and the ambiguity merges: every field
 * RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA requires, present and of the right type, the strings non-empty and the confidence a
 * finite number from 0 to 1 (OpenSpec check-ai-domain-candidates-at-ingress, D2).
 */
function isCompleteDomainCandidate(candidate: Partial<IntentCandidate>): candidate is IntentCandidate {
  return (
    typeof candidate.domainKey === 'string' && candidate.domainKey.length > 0 &&
    typeof candidate.serviceType === 'string' && candidate.serviceType.length > 0 &&
    typeof candidate.matchedAlias === 'string' && candidate.matchedAlias.length > 0 &&
    isConfidenceInRange(candidate.confidence)
  );
}

/**
 * The deterministic path's number for a candidate, or undefined. Candidate confidence for domain/alias matching is a
 * deterministic computation (scoreAliasMatch: 1.0 exact, 0.7 substring — see selectDomainContext), not an AI judgment call:
 * when the deterministic path resolved (even non-ambiguously) a service type, the candidate for that exact service type takes
 * the deterministic path's number. One rule for the merges' patch and the ingress repair. It returns a number only when the
 * deterministic path resolved, so of the two ambiguity merges the patch can apply only on the divergence where the AI flagged
 * the ambiguity and the deterministic path resolved; on the hard block the deterministic path never resolved, and the patch
 * changes nothing there (issue #313, OpenSpec check-ai-confidence-numbers-at-ingress D6).
 */
function deterministicCandidateConfidence(serviceType: unknown, regexResult: IntentResolutionResult | undefined): number | undefined {
  const regexServiceType = regexResult?.resolved ? regexResult.constraints?.serviceType : undefined;
  return regexServiceType && serviceType === regexServiceType ? regexResult?.entityConfidence?.serviceType : undefined;
}

/**
 * The complete entries of one candidate list, after the deterministic-confidence patch (deterministicCandidateConfidence),
 * which replaces the number of the candidate for the service type the deterministic path resolved. Both ambiguity merges call
 * this, but the patch applies only where the deterministic path resolved: on the divergence where the AI flagged the
 * ambiguity, never on the hard block (issue #313). The patch runs before incomplete entries are dropped, as it always has, so
 * it still completes a candidate whose only gap is its confidence. A value that is not an array, or an entry that is not an
 * object, has no complete entry. An AI list reaches here already checked (validateAIResolvedResult); this keeps the merges
 * safe for any other caller.
 */
function completeDomainCandidates(list: unknown, regexResult: IntentResolutionResult): IntentCandidate[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((candidate): candidate is Partial<IntentCandidate> => typeof candidate === 'object' && candidate !== null)
    .map((candidate) => {
      const confidence = deterministicCandidateConfidence(candidate.serviceType, regexResult);
      return confidence !== undefined ? { ...candidate, confidence } : candidate;
    })
    .filter(isCompleteDomainCandidate);
}

/** What a candidates value was, as the log lines name it; undefined for no value, `null` or an empty list (nothing to say). */
function describeDomainCandidatesValue(value: unknown): RemovedDomainCandidates | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return { receivedType: typeof value };
  return value.length > 0 ? { receivedType: 'array', receivedCount: value.length } : undefined;
}

/** The keys a domain candidate carries; any other key on an AI-written entry is removed. */
const DOMAIN_CANDIDATE_KEYS: ReadonlySet<string> = new Set(['domainKey', 'serviceType', 'matchedAlias', 'confidence']);

/** One AI-written entry as the service may return it, or no candidate, with what the check did to it. */
interface CheckedDomainCandidate {
  candidate?: IntentCandidate;
  trimmed: boolean;
  bounded: boolean;
  repaired: boolean;
}

/**
 * One entry of the AI's top-level `candidates` (OpenSpec check-ai-domain-candidates-at-ingress, D3 and D4). `domainKey` and
 * `serviceType` are identifiers, cut to MAX_AI_IDENTIFIER_LENGTH by length alone and never trimmed (the patch compares
 * `serviceType` exactly, so a trim could forge a match); `matchedAlias` is the query's text, bounded as AI text. A confidence
 * that is not a finite number from 0 to 1 takes the deterministic number when the deterministic path resolved this entry's
 * service type; a valid one is never changed here. Then isCompleteDomainCandidate decides. A kept entry has the four keys only,
 * and one with nothing to change is the same object.
 */
function checkAiDomainCandidate(entry: unknown, deterministic: IntentResolutionResult | undefined): CheckedDomainCandidate {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { trimmed: false, bounded: false, repaired: false };
  const fields = entry as Record<string, unknown>;
  const identifier = (value: unknown): unknown =>
    typeof value === 'string' ? boundAiText(value, MAX_AI_IDENTIFIER_LENGTH, { normalize: false }) : value;
  const domainKey = identifier(fields.domainKey);
  const serviceType = identifier(fields.serviceType);
  const matchedAlias = typeof fields.matchedAlias === 'string' ? boundAiText(fields.matchedAlias, MAX_AI_TEXT_LENGTH) : fields.matchedAlias;
  const repair = isConfidenceInRange(fields.confidence) ? undefined : deterministicCandidateConfidence(serviceType, deterministic);
  const shaped = { domainKey, serviceType, matchedAlias, confidence: repair ?? fields.confidence } as Partial<IntentCandidate>;
  if (!isCompleteDomainCandidate(shaped)) return { trimmed: false, bounded: false, repaired: false };
  const trimmed = Object.keys(fields).some((key) => !DOMAIN_CANDIDATE_KEYS.has(key));
  const bounded = domainKey !== fields.domainKey || serviceType !== fields.serviceType || matchedAlias !== fields.matchedAlias;
  const repaired = repair !== undefined;
  return { candidate: trimmed || bounded || repaired ? shaped : (entry as IntentCandidate), trimmed, bounded, repaired };
}

/** What checkAiDomainCandidates made of the AI's value. */
interface CheckedDomainCandidates {
  /** The list to keep: the same array when nothing changed, undefined when no entry is left. */
  candidates: IntentCandidate[] | undefined;
  /** Set when the AI wrote a value (not `null`, not an empty list) and nothing of it was kept; read by the ambiguity merges. */
  removed?: RemovedDomainCandidates;
  /** The log line's types and counts, when the AI wrote something and the check changed it. */
  counts?: Record<string, string | number>;
}

/**
 * The most AI-written domain candidates a result keeps (OpenSpec check-ai-confidence-numbers-at-ingress D5, issue #313). An
 * honest list has at most one entry per knowledge-base domain the intent names by a service alias (selectDomainContext); the
 * knowledge base has five domains, and an ambiguous request names two or three. Separate from MAX_OPERATION_CANDIDATES, which
 * the operation catalogue sets, and the same value, so the response's two candidate lists are bounded alike.
 */
const MAX_AI_DOMAIN_CANDIDATES = 8;

/**
 * The one check of the AI's top-level `candidates`, run by validateAIResolvedResult before any path reads it (OpenSpec
 * check-ai-domain-candidates-at-ingress, issue #303): a value that is not an array is removed, each entry is kept only as
 * checkAiDomainCandidate allows, at most MAX_AI_DOMAIN_CANDIDATES are kept, and a list with no entry left, or an empty one,
 * becomes no list (D5). The cap counts kept entries only, so a valid entry written after invalid ones is still kept (issue
 * #313). A list in the prompt's shape comes back as the same array, with nothing to log. It never throws on what a model wrote
 * and never writes to its input.
 */
function checkAiDomainCandidates(raw: unknown, deterministic: IntentResolutionResult | undefined): CheckedDomainCandidates {
  const received = describeDomainCandidatesValue(raw);
  if (!received) return { candidates: undefined };
  const entries: unknown[] = Array.isArray(raw) ? raw : [];
  const kept: IntentCandidate[] = [];
  let entriesInvalid = 0, entriesTrimmed = 0, entriesBounded = 0, confidenceRepaired = 0, entriesDropped = 0;
  for (const entry of entries) {
    const checked = checkAiDomainCandidate(entry, deterministic);
    if (!checked.candidate) {
      entriesInvalid += 1;
      continue;
    }
    if (kept.length === MAX_AI_DOMAIN_CANDIDATES) {
      entriesDropped += 1;
      continue;
    }
    kept.push(checked.candidate);
    entriesTrimmed += Number(checked.trimmed);
    entriesBounded += Number(checked.bounded);
    confidenceRepaired += Number(checked.repaired);
  }
  if (Array.isArray(raw) && kept.length === raw.length && kept.every((candidate, index) => candidate === raw[index])) {
    return { candidates: raw as IntentCandidate[] };
  }
  const counts = { ...received, entriesKept: kept.length, entriesInvalid, entriesTrimmed, entriesBounded, confidenceRepaired, entriesDropped };
  return kept.length > 0 ? { candidates: kept, counts } : { candidates: undefined, removed: received, counts };
}

/** What the number check did to one field, as its log line names it: an outcome and the type received, never the value. */
interface ConfidenceNumberOutcome {
  outcome: 'replaced' | 'removed';
  receivedType: string;
}

/** The type of an AI-written value as the number check's log line names it. */
function aiValueType(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

/** The three numbers of an `entityConfidence`, in the order the check reads them. */
const ENTITY_CONFIDENCE_FIELDS = ['location', 'serviceType', 'spec'] as const;
type EntityConfidenceField = typeof ENTITY_CONFIDENCE_FIELDS[number];

/**
 * The value each entity number describes (OpenSpec check-ai-confidence-numbers-at-ingress D4): the deterministic path's
 * number stands in for a broken AI number only when both paths name the same value. The AI's object is unchecked JSON, so a
 * read of a value that is not an object gives undefined and never throws.
 */
const ENTITY_CONFIDENCE_SUBJECT: Record<EntityConfidenceField, (result: IntentResolutionResult) => unknown> = {
  location: (result) => result.constraints?.locationId,
  serviceType: (result) => result.constraints?.serviceType,
  spec: (result) => result.specification?.specId,
};

/**
 * The deterministic path's number for one entity of the AI's answer, or undefined: only when the deterministic path resolved,
 * resolved the same non-empty value for that entity (the same locationId, service type or specId), and its own number is from
 * 0 to 1. The match rule of deterministicCandidateConfidence, for the entity numbers: the deterministic number for another value
 * describes another entity.
 */
function deterministicEntityConfidence(
  field: EntityConfidenceField,
  aiResult: IntentResolutionResult,
  deterministic: IntentResolutionResult | undefined
): number | undefined {
  if (!deterministic?.resolved) return undefined;
  const subject = ENTITY_CONFIDENCE_SUBJECT[field](deterministic);
  if (typeof subject !== 'string' || subject.length === 0 || ENTITY_CONFIDENCE_SUBJECT[field](aiResult) !== subject) return undefined;
  const value: unknown = deterministic.entityConfidence?.[field];
  return isConfidenceInRange(value) ? value : undefined;
}

/**
 * The AI's `entityConfidence` as the service may return it, or undefined to remove it (D4). A value that is not a plain object
 * is removed, never rebuilt here from the deterministic numbers (a rebuilt object would take the deterministic grounding status
 * and could lift LOCATION_NOT_GROUNDED on any path). The merge gives a both-resolved result with no object the deterministic
 * one only where both paths name the same grounded location, service type and specification (reconcileLocationFromRegex,
 * issue #326 item 2). In an object, a number from 0 to 1 is kept as written; a missing or broken one takes
 * deterministicEntityConfidence; when any is still without a number the object is removed, because the output schema requires
 * all three and no number is invented. Other keys are kept (#304 removes `locationStatus` after this). An object with nothing
 * to change is the same object. Each changed field is recorded in `fields`.
 */
function checkAiEntityConfidence(
  raw: unknown,
  aiResult: IntentResolutionResult,
  deterministic: IntentResolutionResult | undefined,
  fields: Record<string, ConfidenceNumberOutcome>
): EntityConfidence | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fields.entityConfidence = { outcome: 'removed', receivedType: aiValueType(raw) };
    return undefined;
  }
  const given = raw as Record<string, unknown>;
  const broken = ENTITY_CONFIDENCE_FIELDS.filter((field) => !isConfidenceInRange(given[field]));
  if (broken.length === 0) return raw as EntityConfidence;
  const repairs = broken.map((field) => [field, deterministicEntityConfidence(field, aiResult, deterministic)] as const);
  const complete = repairs.every(([, value]) => value !== undefined);
  for (const field of broken) {
    fields[`entityConfidence.${field}`] = { outcome: complete ? 'replaced' : 'removed', receivedType: aiValueType(given[field]) };
  }
  if (!complete) {
    fields.entityConfidence = { outcome: 'removed', receivedType: 'object' };
    return undefined;
  }
  return { ...(raw as EntityConfidence), ...Object.fromEntries(repairs) };
}

/**
 * The one check of the AI's own confidence numbers, run by validateAIResolvedResult before any path reads them (OpenSpec
 * check-ai-confidence-numbers-at-ingress, issue #313): a top-level `confidence` that is not from 0 to 1 is removed (D3; on a
 * resolved answer with entity numbers the service recomputes it from them), and the `entityConfidence` is checked by
 * checkAiEntityConfidence (D4). No number is clamped. An answer with nothing to change is the same object, with no field
 * recorded; otherwise a copy, so the input is never written to.
 */
function checkAiConfidenceNumbers(
  aiResult: IntentResolutionResult,
  deterministic: IntentResolutionResult | undefined
): { result: IntentResolutionResult; fields: Record<string, ConfidenceNumberOutcome> } {
  const fields: Record<string, ConfidenceNumberOutcome> = {};
  const confidence: unknown = aiResult.confidence;
  const removeConfidence = confidence !== undefined && !isConfidenceInRange(confidence);
  if (removeConfidence) fields.confidence = { outcome: 'removed', receivedType: aiValueType(confidence) };
  const rawEntity: unknown = aiResult.entityConfidence;
  const entityConfidence = rawEntity === undefined ? undefined : checkAiEntityConfidence(rawEntity, aiResult, deterministic, fields);
  if (!removeConfidence && entityConfidence === rawEntity) return { result: aiResult, fields };
  const result: IntentResolutionResult = { ...aiResult };
  if (removeConfidence) delete result.confidence;
  if (entityConfidence) result.entityConfidence = entityConfidence;
  else delete result.entityConfidence;
  return { result, fields };
}

/**
 * The top-level keys the AI's answer keeps (OpenSpec trim-ai-answer-to-contract D4, issue #327): the keys of
 * RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA that prompts/intent-resolution.md asks the AI to write. The schema's other keys are the
 * service's (`dispatch`, `operationCandidates`, `renegotiationNeeded`, `renegotiationReason`, the reasoning and query fields,
 * `sessionId`, `requestId`), and so is any key the schema does not name, such as a `verification` (#236 adds one the service
 * writes after the merge). `interpretedQuery` is listed because the prompt asks for it; stripAiServiceFields has removed it by
 * the time the trim runs, after doIntentResolution read the raw value.
 */
const AI_ANSWER_KEYS: ReadonlySet<string> = new Set([
  'resolved', 'refinementNeeded', 'ambiguous', 'candidates', 'guidance', 'operation', 'confidence', 'entityConfidence',
  'requestBody', 'specification', 'constraints', 'targets', 'draftDetectedInNLP', 'warnings', 'errors', 'interpretedQuery',
]);

/**
 * The keys an AI-written `entityConfidence` keeps (D5): its three numbers, and `locationStatus`, which removeAiLocationStatus
 * (#304) removes right after validateAIResolvedResult, with its own log line, as checkAiOperationObject passes `candidates` on
 * to sanitizeAiOperationCandidates.
 */
const AI_ENTITY_CONFIDENCE_KEYS: ReadonlySet<string> = new Set([...ENTITY_CONFIDENCE_FIELDS, 'locationStatus']);

/** How many removed keys the trim's log line names; `keysRemoved` counts them all (D6). */
const MAX_LOGGED_REMOVED_KEYS = 10;

/** One key the trim removed, as its log line names it: the AI's key bounded as an identifier, and the type of its value. */
interface RemovedAiKey {
  key: string;
  receivedType: string;
}

/**
 * `record` without the keys `allowed` does not hold: the same object when there is none, otherwise a copy (a spread, so a
 * symbol slot is kept, and an own `__proto__` key stays an own key until it is deleted). Each removed key is recorded under
 * `prefix`, the whole name, prefix included, bounded as an AI identifier (one line, best-effort masking, at most
 * MAX_AI_IDENTIFIER_LENGTH): a key name is AI-written text.
 */
function withAllowedKeys<T extends object>(record: T, allowed: ReadonlySet<string>, prefix: string, removed: RemovedAiKey[]): T {
  const fields = record as Record<string, unknown>;
  const extra = Object.keys(fields).filter((key) => !allowed.has(key));
  if (extra.length === 0) return record;
  const kept: Record<string, unknown> = { ...fields };
  for (const key of extra) {
    removed.push({ key: boundAiText(`${prefix}${key}`, MAX_AI_IDENTIFIER_LENGTH), receivedType: aiValueType(fields[key]) });
    delete kept[key];
  }
  return kept as T;
}

/**
 * The one trim of the AI's answer to the keys the response contract allows, run by validateAIResolvedResult as its last step
 * before the `resolved` return (OpenSpec trim-ai-answer-to-contract, issue #327): the top level keeps AI_ANSWER_KEYS (D4), and
 * an `entityConfidence` object keeps AI_ENTITY_CONFIDENCE_KEYS (D5; checkAiConfidenceNumbers has already removed one that is not
 * an object). An answer that is not an object is left as it is. An answer with nothing to remove is the same object, with no
 * key recorded; otherwise a copy, so the input is never written to.
 */
function trimAiAnswerKeys(aiResult: IntentResolutionResult): { result: IntentResolutionResult; removed: RemovedAiKey[] } {
  const removed: RemovedAiKey[] = [];
  const value: unknown = aiResult;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { result: aiResult, removed };
  let result = withAllowedKeys(aiResult, AI_ANSWER_KEYS, '', removed);
  const entityConfidence: unknown = result.entityConfidence;
  if (entityConfidence !== null && typeof entityConfidence === 'object' && !Array.isArray(entityConfidence)) {
    const trimmed = withAllowedKeys(entityConfidence as EntityConfidence, AI_ENTITY_CONFIDENCE_KEYS, 'entityConfidence.', removed);
    if (trimmed !== entityConfidence) result = { ...result, entityConfidence: trimmed };
  }
  return { result, removed };
}

/**
 * The domain `candidates` of an ambiguous merge result, for both ambiguity branches of mergeAIandRegexResultsInner (OpenSpec
 * keep-ambiguity-candidates-and-explanation, issue #294): the complete entries of the kept result's own list if it has any,
 * else the complete entries of the other path's list, else none. Both lists may be the AI's, and the output schema requires
 * every field of each candidate, so incomplete entries are dropped rather than fabricated. The two lists are never merged: a
 * list with one complete entry is returned alone. The fallback is decided on complete entries, not on the list's presence, so
 * an AI list with none no longer keeps the deterministic path's candidates out (and then filters to nothing). When the kept
 * result carried a list with no complete entry, one info line says so: a type, a count and which list was returned, never a
 * candidate's content (it is AI-written). An AI list with no complete entry was already removed at ingress, which records what
 * it was (`keptRemoved`, AI_DOMAIN_CANDIDATES_REMOVED), so the line still says it (issue #303, D6).
 */
function domainCandidatesForAmbiguity(
  kept: unknown,
  other: unknown,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string,
  merge: 'hard-block' | 'divergence',
  keptRemoved?: RemovedDomainCandidates
): IntentCandidate[] | undefined {
  const own = completeDomainCandidates(kept, regexResult);
  if (own.length > 0) return own;
  const fallback = completeDomainCandidates(other, regexResult);
  const received = keptRemoved ?? describeDomainCandidatesValue(kept);
  if (received) {
    logger.info('Domain candidates incomplete', { requestId, merge, ...received, outcome: fallback.length > 0 ? 'other-path' : 'none' });
  }
  return fallback.length > 0 ? fallback : undefined;
}

/** Set the result's domain candidates, or remove the key when there are none (an empty list is never returned). */
function setDomainCandidates(result: IntentResolutionResult, candidates: IntentCandidate[] | undefined): void {
  if (candidates) result.candidates = candidates;
  else delete result.candidates;
}

/**
 * Merge AI result (primary) with regex result (revalidation).
 * Logic (in order):
 * - If either path flagged ambiguity → preserve the refinement (a single-path
 *   resolution must not override it; that would re-introduce guessing)
 * - If both agree + high confidence → boost to 1.0
 * - If both found results + disagree → return AI (AI saw more KB context)
 * - If only one succeeded → return that one
 * - If both failed → return AI's failure (it tried first)
 */
function mergeAIandRegexResultsInner(
  aiResult: IntentResolutionResult | null,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string,
  accessTechAliases?: Record<string, string>,
  locationSemantics?: LocationSemanticsContext,
  intent?: string,
  accessTechExclusions?: string[]
): IntentResolutionResult {
  // If AI returned null (shouldn't happen), fall back to regex
  if (!aiResult) {
    logger.warn('AI result null, returning regex result', { requestId });
    return regexResult;
  }

  // Ambiguity wins over a single-path resolution — UNLESS exactly one path
  // is ambiguous and the other resolved confidently, in which case PRD #68
  // surfaces the confident resolution as an override-gated divergence rather
  // than discarding it outright (see the branch immediately below). When
  // BOTH paths are ambiguous, or one is ambiguous and the other ALSO failed
  // to resolve, neither path can be trusted to pick a winner — preserve the
  // hard-blocking refinement rather than letting a guess override it. (Only
  // the detecting path may have seen the competing NLP.)
  const aiAmbiguous = aiResult.ambiguous === true;
  const regexAmbiguous = regexResult.ambiguous === true;
  if (aiAmbiguous || regexAmbiguous) {
    // PRD #68: exactly one path flagged domain ambiguity while the OTHER
    // resolved confidently (resolved:true, not itself ambiguous) — don't
    // discard that confident resolution. Carry its full requestBody/
    // specification/constraints through, attach the ambiguous side's
    // candidates as informational context, and gate dispatch on a new
    // DOMAIN_AMBIGUITY_DIVERGENCE warning (requires override:true) instead
    // of a hard resolved:false block. Symmetric for both directions.
    const exactlyOneAmbiguous = aiAmbiguous !== regexAmbiguous;
    const confidentResult = aiAmbiguous ? regexResult : aiResult;
    const ambiguousSideResult = aiAmbiguous ? aiResult : regexResult;
    if (exactlyOneAmbiguous && confidentResult.resolved === true) {
      logger.info('Domain ambiguity on one path, other path resolved confidently — surfacing as override-gated divergence', {
        requestId,
        aiAmbiguous,
        regexAmbiguous,
      });
      const chosen: IntentResolutionResult = { ...confidentResult };
      chosen.ambiguous = true;
      // The confident side's complete candidates if it wrote any, else the ambiguous side's: an incomplete list must not keep
      // the other path's out (issue #294). An AI list arrives checked (issue #303); what the check removed is on the result.
      setDomainCandidates(chosen, domainCandidatesForAmbiguity(
        chosen.candidates, ambiguousSideResult.candidates, regexResult, logger, requestId, 'divergence', chosen[AI_DOMAIN_CANDIDATES_REMOVED]
      ));
      // Carry over the ambiguous side's descriptive guidance text — the
      // confidentResult being spread above rarely has one of its own (it
      // succeeded, so had nothing to ask the caller to clarify), so without
      // this the top-level `guidance` field is silently empty on an
      // ambiguous:true result, unlike every other ambiguous response shape
      // in this file. Interaction bug found via rebase (2026-07-28):
      // handleResolveIntentTool's M4 gate chain later treats an empty
      // guidance + operation.operation:'unknown' (a real possibility here —
      // confidentResult.resolved:true does not imply a determined verb) as
      // license to overwrite guidance with its own generic
      // OPERATION_UNDETERMINED text, clobbering the domain-ambiguity
      // context this branch exists to preserve.
      if (!chosen.guidance && ambiguousSideResult.guidance) {
        chosen.guidance = ambiguousSideResult.guidance;
      }
      // The AI's own sentence is held aside (HELD_AI_GUIDANCE), not in `guidance`: when the AI is the ambiguous side, carry
      // it to the copy of the deterministic result the same way, so it is still returned if the service writes none.
      if (chosen[HELD_AI_GUIDANCE] === undefined && ambiguousSideResult[HELD_AI_GUIDANCE] !== undefined) {
        chosen[HELD_AI_GUIDANCE] = ambiguousSideResult[HELD_AI_GUIDANCE];
      }
      // Same rationale as the hard-block path below: regex's operation
      // classification is independent of domain-ambiguity detection, so
      // don't let it get lost if the confident side happens to omit it —
      // e.g. AI is the confident side but wrote no operation object at all
      // despite resolved:true (an incomplete one is kept, with the service's
      // values in its broken fields, by validateAIResolvedResult; issue #275).
      if (!chosen.operation && regexResult.operation) {
        chosen.operation = regexResult.operation;
      }
      const contestedServices = formatContestedServices(chosen.candidates ?? []);
      // The confident side may be the AI's, so its service type is bounded the same way (and only a string is).
      const confidentServiceType: unknown = confidentResult.constraints?.serviceType;
      const confidentService = (typeof confidentServiceType === 'string' && boundAiText(confidentServiceType, MAX_AI_IDENTIFIER_LENGTH)) || 'a single service';
      pushWarning(chosen, {
        code: 'VALIDATION_WARNING',
        reason: 'DOMAIN_AMBIGUITY_DIVERGENCE',
        message: `${aiAmbiguous ? 'AI' : 'Deterministic resolution'} flagged competing services (${contestedServices}), but ${aiAmbiguous ? 'deterministic resolution' : 'AI'} resolved confidently to "${confidentService}".${dispatchWithheldSentence('service')}`,
        httpStatus: 200,
      });
      return chosen;
    }

    logger.info('Ambiguity detected — preserving refinement over single-path resolution', {
      requestId,
      aiAmbiguous,
      regexAmbiguous,
    });
    const chosen: IntentResolutionResult = { ...(aiAmbiguous ? aiResult : regexResult) };
    chosen.ambiguous = true;
    chosen.refinementNeeded = true;
    chosen.resolved = false;
    // Ensure the candidate set is present regardless of which path detected it: the kept side's complete candidates, else
    // the other path's (domainCandidatesForAmbiguity, issue #294).
    setDomainCandidates(chosen, domainCandidatesForAmbiguity(
      chosen.candidates, (aiAmbiguous ? regexResult : aiResult).candidates, regexResult, logger, requestId, 'hard-block',
      chosen[AI_DOMAIN_CANDIDATES_REMOVED]
    ));
    // Same reasoning as the "both failed" branch below: regex's operation
    // classification is independent of domain-ambiguity detection, so don't
    // let it get lost just because the domain-ambiguous side of the merge
    // happened to omit one.
    if (!chosen.operation && regexResult.operation) {
      chosen.operation = regexResult.operation;
    }
    // Likewise the deterministic path's own sentence (its domain-ambiguity or undetermined-service-type sentence): when the
    // AI's result is the one kept, its `guidance` holds service text only, so it is unset here and the caller would get
    // `ambiguous: true` with nothing saying what to clarify. The AI's own sentence is held aside (HELD_AI_GUIDANCE) and is
    // returned only if the service wrote none, so a sentence copied here wins over it, as in the two other places that copy a
    // deterministic sentence onto the AI's result (OpenSpec copy-deterministic-guidance-on-ai-ambiguity, issue #277). When the
    // deterministic result is the one kept this is a no-op: `chosen.guidance` already is its sentence.
    if (!chosen.guidance && regexResult.guidance) {
      chosen.guidance = regexResult.guidance;
    }
    // The AI's raw JSON for an ambiguous response is never structurally
    // validated (validateAIResolvedResult only checks completeness when
    // resolved === true), and this branch returns before
    // reconcileConstraintsFromRegex ever runs. So a constraints object with
    // missing/null fields (a known AI adherence gap — see the
    // operation.operation: null comment below) would otherwise pass straight
    // through and fail the tool's own output schema
    // (RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA), which requires, once present, every
    // field on constraints. Drop what's incomplete rather than fabricate
    // values — an ambiguous result has no single winning answer to fabricate
    // them from. (Incomplete candidates were dropped above, by
    // domainCandidatesForAmbiguity.)
    if (chosen.constraints) {
      const c = chosen.constraints;
      const complete =
        typeof c.locationId === 'string' &&
        typeof c.serviceType === 'string' &&
        typeof c.serviceClass === 'string' &&
        typeof c.priority === 'string' &&
        typeof c.redundancyRequired === 'boolean';
      if (!complete) chosen.constraints = undefined;
    }
    return chosen;
  }

  // Both failed: return AI's failure (it's the primary path). Operation
  // classification is regex's independent, deterministic responsibility
  // (see operation-classifier.ts) — it doesn't depend on entity/spec
  // resolution succeeding, so a missing location (the most common reason
  // regex "fails") shouldn't cost us an operation classification regex
  // already computed. Without this, an AI parse failure on a locationless
  // intent silently drops M4 renegotiation/ambiguity gating downstream.
  if (!aiResult.resolved && !regexResult.resolved) {
    logger.debug('Both AI and regex failed', { requestId });
    // AI's failure reason can be pure infrastructure noise (a transport/parse
    // problem, not a judgment about the intent), while regex's failure is
    // always a specific, deterministic validation finding about the intent
    // itself (e.g. LOCATION_NOT_PROVIDED, CONFIDENCE_TOO_LOW, SPEC_NOT_FOUND).
    // When that's the case, regex's error is strictly more useful to the
    // caller than AI's generic one — prefer it instead of masking a real,
    // actionable finding behind an AI transport failure.
    const AI_INFRASTRUCTURE_REASONS = new Set(['PARSE_FAILURE', 'INCOMPLETE_AI_RESPONSE', 'RESOLUTION_FAILED']);
    const aiIsInfrastructureFailure = (aiResult.errors ?? []).every(
      (e) => AI_INFRASTRUCTURE_REASONS.has(e.reason)
    ) && (aiResult.errors?.length ?? 0) > 0;
    if (aiIsInfrastructureFailure && (regexResult.errors?.length || regexResult.refinementNeeded)) {
      logger.info('AI failure was infrastructure-only — preferring regex\'s specific validation failure', {
        requestId,
        ...namedAiFailureReasons(aiResult),
        regexReasons: regexResult.errors?.map((e) => e.reason),
      });
      return regexResult;
    }
    // The AI can produce valid, parseable JSON with resolved:false and even
    // populate errors, but still omit refinementNeeded — a prompt-adherence
    // gap (the prompt instructs "If the intent is too ambiguous ... return
    // refinementNeeded: true", but LLM instruction-following isn't 100%
    // reliable), not a deliberate judgment call to leave it unset. Regex's
    // refinementNeeded determination is always deterministic (see
    // intentRegexResolution's LOCATION_NOT_PROVIDED/CONFIDENCE_TOO_LOW/etc.
    // paths) — every regex failure reason sets it except the pure-infra
    // KB_UNAVAILABLE. When it fires and AI's own result didn't set the flag,
    // backfill it (and guidance, if AI has none) rather than discarding AI's
    // own errors outright — AI's reason may be more specific than regex's,
    // it just also needs refinementNeeded to be actionable for the caller.
    if (!aiResult.refinementNeeded && regexResult.refinementNeeded) {
      logger.info('AI failure omitted refinementNeeded — backfilling from regex', {
        requestId,
        ...namedAiFailureReasons(aiResult),
        regexGuidance: regexResult.guidance,
      });
      aiResult.refinementNeeded = true;
      if (!aiResult.guidance && regexResult.guidance) {
        aiResult.guidance = regexResult.guidance;
      }
      if (!aiResult.errors?.length && regexResult.errors?.length) {
        aiResult.errors = regexResult.errors;
      }
    }
    if (!aiResult.operation && regexResult.operation) {
      aiResult.operation = regexResult.operation;
      logger.info('AI failed and omitted operation classification — using regex operation', {
        requestId,
        operation: regexResult.operation.operation,
        confidence: regexResult.operation.confidence,
      });
    }
    return aiResult;
  }

  // Only AI succeeded: return it
  if (aiResult.resolved && !regexResult.resolved) {
    logger.debug('AI succeeded, regex failed — returning AI result', { requestId });
    if (!aiResult.operation && regexResult.operation) {
      aiResult.operation = regexResult.operation;
      logger.info('AI succeeded but omitted operation classification — using regex operation', {
        requestId,
        operation: regexResult.operation.operation,
        confidence: regexResult.operation.confidence,
      });
    }
    // Regex failed entirely (e.g. LOCATION_NOT_PROVIDED) while AI resolved —
    // the caller gets a resolved:true result but should still know only one
    // path actually succeeded.
    pushWarning(aiResult, {
      code: 'VALIDATION_WARNING',
      reason: 'DETERMINISTIC_PATH_FAILED',
      message: `Deterministic resolution failed (${regexResult.errors?.[0]?.reason ?? 'unknown reason'}); this result is from the AI path only.`,
      httpStatus: 200,
    });
    applyLocationSemanticsCorrection(aiResult, locationSemantics);
    backfillTargetsConstraintsFromDefaults(aiResult, locationSemantics);
    return aiResult;
  }

  // Only regex succeeded: return it (AI couldn't resolve but regex can)
  if (!aiResult.resolved && regexResult.resolved) {
    logger.debug('AI failed, regex succeeded — returning regex result', { requestId });
    // Symmetric case: AI failed entirely while regex resolved.
    pushWarning(regexResult, {
      code: 'VALIDATION_WARNING',
      reason: 'AI_PATH_FAILED',
      message: `AI resolution failed (${aiFailureReasonForMessage(aiResult)}); this result is from the deterministic path only.`,
      httpStatus: 200,
    });
    return regexResult;
  }

  // Both succeeded: compare and merge.
  // The draft/submit decision is deterministic — take it from regex so AI
  // variance can't flip Draft vs Acknowledged. (Boost path below shallow-copies
  // aiResult, so it inherits the reconciled fields.)
  reconcileDraftFromRegex(aiResult, regexResult);

  // Location: prefer regex's canonical resolution when it found an exact KB
  // alias match that AI's own resolution missed (see reconcileLocationFromRegex).
  reconcileLocationFromRegex(aiResult, regexResult, logger, requestId);

  // KB-driven locationType/geographicScope correction (PRD #60), applied
  // here (before the operation-reconciliation branches below, which have
  // 3 separate returns) so it runs exactly once regardless of which of
  // them the function ends up taking. Harmless no-op re-derivation when
  // reconcileLocationFromRegex just overrode locationId (regex's own
  // wholesale-copied location object is already correct); the real fix
  // when locationId was left alone (both agreed) but AI's nested location
  // object still had wrong values.
  applyLocationSemanticsCorrection(aiResult, locationSemantics);

  // Preferences: fill in / correct preferredAccessTechnology from regex's
  // deterministic, enum-validated computation (see reconcilePreferencesFromRegex).
  reconcilePreferencesFromRegex(aiResult, regexResult, logger, requestId, accessTechAliases, accessTechExclusions, intent);

  // Targets/constraints: PRD #57 — cross-check numeric targets and
  // serviceClass/priority/redundancyRequired the same way location/
  // preferences already are. Warning-only, AI stays authoritative.
  reconcileTargetsFromRegex(aiResult, regexResult, logger, requestId);
  reconcileConstraintsFromRegex(aiResult, regexResult, logger, requestId);

  // Re-run the qualitative-target-language check against AI's final targets
  // (reconcileTargetsFromRegex is warning-only — AI stays authoritative, so
  // regex's own TARGET_QUALIFIER_UNPARSED warning from intentRegexResolution
  // would otherwise be discarded along with the rest of regexResult here).
  if (intent && aiResult.targets) {
    for (const w of generateTargetQualifierWarnings(intent, aiResult.targets)) pushWarning(aiResult, w);
  }

  // Regex scope is limited to operation classification (create/delete/submit/read).
  // Semantic enrichment (specs, locations, service types) is AI's responsibility.
  // Only validate that both agree on the operation type; ignore semantic differences.
  const aiOperation = aiResult.operation?.operation || '';
  const regexOperation = regexResult.operation?.operation || '';

  // AI can omit the `operation` object entirely from its JSON response (e.g. an
  // incomplete model output) while still fully resolving entities/spec/location —
  // that's not a genuine disagreement with regex, just a gap. Per
  // operation-classifier-ai.ts's contract, AI failure should fall back to the
  // deterministic classifier silently, not be flagged as OPERATION_DIVERGENCE
  // with a missing operation kept as "authoritative".
  if (!aiResult.operation && regexResult.operation) {
    aiResult.operation = regexResult.operation;
    logger.info('AI omitted operation classification — using regex operation', {
      requestId,
      operation: regexOperation,
      confidence: regexResult.operation.confidence,
    });
    if ((aiResult.confidence ?? 0) >= 0.95 && (regexResult.confidence ?? 0) >= 0.95) {
      aiResult.confidence = 1.0;
      if (aiResult.entityConfidence) {
        aiResult.entityConfidence.spec = 1.0;
      }
    }
    return aiResult;
  }

  // Read/destructive ops carry no request body and never need a confirmation
  // token either way (design doc §6) — which specific read (getIntent vs
  // listIntents) or destructive op is named doesn't change dispatch risk at
  // all, unlike a create-vs-submit conflation. Bugfix 2026-07-27: before
  // read/destructive intents could reach this comparison at all (regex used
  // to fail them with a spurious LOCATION_NOT_PROVIDED — see
  // intentRegexResolution's read/destructive early-return), a getIntent-vs-
  // listIntents naming difference here was invisible. Once that regex bug
  // was fixed, the same naming difference started surfacing as a real
  // OPERATION_DIVERGENCE warning — which gates dispatch (see
  // DISPATCH_GATING_WARNING_REASONS) — for intents that are unambiguously,
  // safely dispatchable reads. Treat same-class read/destructive agreement
  // as a match; a genuine class-level disagreement (e.g. AI says read, regex
  // says destructive) still gates as before.
  //
  // "Same class" is the catalogue's class of each operation, not the `operationClass` label the AI wrote: the
  // agreement suppresses OPERATION_DIVERGENCE, so a value the AI controls must not decide it (OpenSpec
  // own-ai-claimed-fields-in-resolve-intent, D3). An operation the catalogue does not contain is 'absent' and
  // never agrees. For an honest answer the label equals the catalogue class, so nothing changes.
  const aiCatalogueClass = catalogueClassName(aiResult.operation);
  const regexCatalogueClass = catalogueClassName(regexResult.operation);
  const readOrDestructiveClassAgrees =
    aiCatalogueClass === regexCatalogueClass &&
    (aiCatalogueClass === 'read' || aiCatalogueClass === 'destructive');

  const operationsMatch = aiOperation === regexOperation || readOrDestructiveClassAgrees;

  if (operationsMatch) {
    // Operations match: use regex operation classification (deterministic) which is authoritative
    // Replace AI's operation with regex's (which has the definitive confidence)
    if (regexResult.operation) {
      aiResult.operation = regexResult.operation;
      logger.info('Using regex operation classification (authoritative)', {
        requestId,
        operation: aiOperation,
        confidence: regexResult.operation.confidence,
        reason: regexResult.operation.reason,
      });
    }

    // Boost overall confidence only if both high-confidence paths agree
    if ((aiResult.confidence ?? 0) >= 0.95 && (regexResult.confidence ?? 0) >= 0.95) {
      aiResult.confidence = 1.0;
      if (aiResult.entityConfidence) {
        aiResult.entityConfidence.spec = 1.0;
      }
    }
    return aiResult;
  }

  if (!operationsMatch) {
    // Operations diverged: log discrepancy, but return AI (it's more authoritative)
    logger.warn('AI and regex disagree on operation classification', {
      requestId,
      aiOperation,
      regexOperation,
    });
    if (!aiResult.warnings) aiResult.warnings = [];
    const divergence: ResolutionError = { code: 'VALIDATION_WARNING', reason: 'OPERATION_DIVERGENCE', message: '', httpStatus: 200 };
    // A concrete deterministic operation that differs from AI's: the paths disagree about the action, so no override, in the
    // text or at dispatchIntent. No deterministic operation (or 'unknown'): only AI named one, and a human can confirm it.
    if (regexOperation === '' || regexOperation === 'unknown') divergence[OFFERS_OVERRIDE] = true;
    divergence.message = `AI and deterministic operations differ. AI operation returned as authoritative.${withheldClosingSentence(divergence, 'operation')}`;
    aiResult.warnings.push(divergence);
  }

  logger.debug('AI and regex results merged', {
    requestId,
    aiConfidence: aiResult.confidence,
    regexConfidence: regexResult.confidence,
    operationsMatch,
  });
  return aiResult;
}

/**
 * PRD #64: the final merged result may have resolved a location that was
 * never actually verified against the KB — regardless of which path (or
 * both, agreeing) produced it. Agreement between two independently-computed
 * values is not the same guarantee as a grounded KB match: two extraction
 * methods reading the same ambiguous intent text can converge on the same
 * wrong or nonexistent location with nothing to catch it. Applied as a
 * single wrapper around every return path of mergeAIandRegexResultsInner
 * (rather than duplicated before each of its ~6 return statements) so no
 * path can be missed. Deliberately checks resolved:true + a non-empty
 * locationId — ambiguous/refinement/both-failed results have resolved:false
 * and nothing to be ungrounded about. doIntentResolution also applies it to the
 * deterministic result it returns without a merge: the two AI-failure
 * fallbacks, and the no-AI-provider exit (issue #314). The spec-authoring exit
 * is the one it skips; that result carries no location.
 */
function applyLocationGroundingWarning(result: IntentResolutionResult): void {
  if (!result.resolved) return;
  if (!result.constraints?.locationId) return;
  // Bugfix 2026-07-27: read/destructive ops dispatch off operation.target,
  // never off constraints (see the dispatch gate's own "read/destructive
  // carry no such body" comment) — an incidental location mentioned
  // alongside a read ("show me all X in Sydney") isn't something dispatch
  // should be gated on. It also can never legitimately reach 'grounded' for
  // these ops: intentRegexResolution's read/destructive fast path returns
  // before running the location-matching pipeline that's the ONLY source of
  // entityConfidence.locationStatus (AI's own JSON schema never carries that
  // field) — without this guard, every read/destructive intent that
  // mentions any location is unconditionally gated.
  // The class is the catalogue's class of the named operation, not the `operationClass` label on the result, which the AI
  // writes; the label decides only for an operation the catalogue does not hold, where it is the only information there is
  // (OpenSpec catalogue-decides-remaining-label-checks D1, issue #304; the reasoning summary's same check, #285).
  const operation = result.operation;
  const opClass = (operation ? getOperationMeta(operation.operation)?.safetyClass : undefined) ?? operation?.operationClass;
  if (opClass === 'read' || opClass === 'destructive') return;
  const locationStatus = result.entityConfidence?.locationStatus;
  if (locationStatus === 'grounded') return;
  pushWarning(result, {
    code: 'VALIDATION_WARNING',
    reason: 'LOCATION_NOT_GROUNDED',
    message: `Location "${result.constraints.locationId}" was resolved but could not be verified deterministically against knowledge base aliases.${dispatchWithheldSentence('location')}`,
    httpStatus: 200,
  });
}

type OperationObject = NonNullable<IntentResolutionResult['operation']>;

/**
 * The keys of an operation target that the dispatch layer can read a target id from (`dispatchOperation` takes
 * `target.id || draftId || intentId || specId`, operation-dispatcher.ts, and a report read's `{intentId}` and `{id}` from
 * the keys of their own names). The deterministic classifier fills the intentId/draftId/specId it extracted from the text,
 * and `id` only for a report read's report id (issue #328).
 */
const OPERATION_TARGET_ID_FIELDS = ['id', 'draftId', 'intentId', 'specId'] as const;

/** The catalogue's safety class of the operation the object names, or 'absent' (no operation, or not catalogued). */
function catalogueClassName(operation: OperationObject | undefined): string {
  return (operation ? getOperationMeta(operation.operation)?.safetyClass : undefined) ?? 'absent';
}

/**
 * Does the deterministic classification of the request genuinely corroborate an AI-only result? (Change
 * ai-only-hold-requires-matching-operation, design D1 to D3; OpenSpec requirement "A write resolved by the AI
 * path alone stays dispatch-gated".) Only when ALL of these hold; every class is the operation catalogue's
 * class of the named operation, never a label the AI wrote:
 *  - both operations are in the catalogue with a class of read or destructive, and the `operationClass` label
 *    each carries equals that class (a label the catalogue does not confirm is never trusted; it can only deny,
 *    so this predicate is never wider than the label comparison it replaces);
 *  - the two operation names are equal, so a read never corroborates a destructive operation (nor the
 *    reverse), and getIntent does not corroborate listIntents;
 *  - every target id the result carries (under any key in OPERATION_TARGET_ID_FIELDS) equals the id the
 *    deterministic classification extracted under the same key. An id carried when none was extracted, or a
 *    different one, is uncorroborated: nothing but the AI says it is the one the user meant. An id the
 *    deterministic classification extracted and the result omits is not a disagreement.
 * An absent operation on either side is not corroborated (fail closed).
 */
function aiOnlyResultIsCorroborated(result: IntentResolutionResult, regexResult: IntentResolutionResult): boolean {
  const resultOperation = result.operation;
  const deterministicOperation = regexResult.operation;
  if (!resultOperation || !deterministicOperation) return false;
  for (const operation of [resultOperation, deterministicOperation]) {
    const meta = getOperationMeta(operation.operation);
    if (!meta) return false;
    if (meta.safetyClass !== 'read' && meta.safetyClass !== 'destructive') return false;
    if (operation.operationClass !== meta.safetyClass) return false;
  }
  if (resultOperation.operation !== deterministicOperation.operation) return false;
  // Spread into index-signature objects so the key `id`, which OperationTarget does not declare, can be read.
  const carriedTarget: Record<string, unknown> = { ...resultOperation.target };
  const extractedTarget: Record<string, unknown> = { ...deterministicOperation.target };
  return OPERATION_TARGET_ID_FIELDS.every((field) => {
    const carried = carriedTarget[field];
    return !carried || carried === extractedTarget[field];
  });
}

type TargetIdKey = (typeof OPERATION_TARGET_ID_FIELDS)[number];

/** A target id the operation of a result carries, with the key it sits under. The value is as written: an AI answer may put anything there. */
interface CarriedTargetId {
  key: TargetIdKey;
  value: unknown;
}

/** The ids under OPERATION_TARGET_ID_FIELDS the result's operation carries, in that order; an empty or absent value is no id. */
function carriedTargetIds(result: IntentResolutionResult): CarriedTargetId[] {
  // Spread into an index-signature object so the key `id`, which OperationTarget does not declare, can be read.
  const target: Record<string, unknown> = { ...result.operation?.target };
  return OPERATION_TARGET_ID_FIELDS.flatMap((key) => (target[key] ? [{ key, value: target[key] }] : []));
}

/**
 * The target ids of the result that the request does not carry (OpenSpec change hold-ai-invented-id-on-domain-ambiguity, design D2,
 * issue #471). An id is the request's when its value equals, exactly and in full, an id of the deterministic reading of the request:
 * one the classification extracted (`regexResult.operation.target`), or one the classifier's own id rules read from the request text
 * (extractTypedTargetIds, which covers the operations the classifier never names). Every other id, and any value that is not a string,
 * is the AI's: nothing but the AI says it is the one the user meant. No AI-written field is read except the id under test, and an AI
 * cannot make a value appear in the request.
 */
function untypedTargetIds(result: IntentResolutionResult, regexResult: IntentResolutionResult, intent: string | undefined): CarriedTargetId[] {
  const carried = carriedTargetIds(result);
  if (carried.length === 0) return [];
  const typed = new Set<string>(extractTypedTargetIds(intent as string));
  for (const { value } of carriedTargetIds(regexResult)) {
    if (typeof value === 'string') typed.add(value);
  }
  return carried.filter(({ value }) => typeof value !== 'string' || !typed.has(value));
}

/**
 * Does the provenance check go on to add AI_ONLY_UNCORROBORATED to a result that reached it (OpenSpec changes
 * hold-ai-destructive-on-domain-ambiguity, design D1, D2, and hold-ai-invented-id-on-domain-ambiguity, design D1)? Yes when the result
 * carries no dispatch-gating warning yet. Also yes on a domain ambiguity, that is when the gating warnings it carries all offer override
 * and one of them is the DOMAIN_AMBIGUITY_DIVERGENCE (which is overridable, so it must not stand in for a hold that refuses override),
 * and the operation is one the AI alone chose in a way nothing deterministic backs: its catalogue class is `destructive`, or it is
 * `conditional` and the result carries a target id the request does not carry (`untypedIds`, an id the AI invented). A create and a read
 * stay overridable. No when a gating warning that refuses override is already there (the result is held as it is, and a second
 * application adds nothing). The class is the catalogue's, never the `operationClass` label the AI wrote.
 */
function aiOnlyHoldIsDue(result: IntentResolutionResult, untypedIds: readonly CarriedTargetId[]): boolean {
  const gating = (result.warnings ?? []).filter((w) => DISPATCH_GATING_WARNING_REASONS.has(w.reason));
  if (gating.length === 0) return true;
  if (!gating.every((w) => gatingWarningOffersOverride(w)) || !gating.some((w) => w.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE')) return false;
  const catalogueClass = catalogueClassName(result.operation);
  return catalogueClass === 'destructive' || (catalogueClass === 'conditional' && untypedIds.length > 0);
}

/** The failure reason AI_ONLY_UNCORROBORATED names: the deterministic result's own error, DOMAIN_AMBIGUITY for an ambiguity with none, else a fixed text. */
function deterministicFailureReason(regexResult: IntentResolutionResult): string {
  return regexResult.errors?.[0]?.reason ?? (regexResult.ambiguous === true ? 'DOMAIN_AMBIGUITY' : 'unknown reason');
}

/**
 * What the id of an operation is called when the message tells the caller to name it (review CR-001 of PR #490): the resource the
 * operation's own catalogue path addresses, read from the path segment before its placeholder (`/intent/{id}` is an intent,
 * `/intentSpecification/draft/{draftId}` a draft, `/intentSpecification/{id}` a specification), never the key the AI put the id
 * under: the dispatcher fills the path from any of the keys (targetIdOf), so the key says nothing about what the id would address.
 * Fixed literals, no AI text; `target` for a path this table does not name.
 */
const TARGET_NOUN_BY_PATH_SEGMENT: Readonly<Record<string, string>> = { intent: 'intent', draft: 'draft', intentSpecification: 'specification' };

function targetNounOf(operation: IntentResolutionResult['operation']): string {
  const segments = (operation ? getOperationMeta(operation.operation)?.path ?? '' : '').split('/').filter((segment) => segment !== '' && !segment.startsWith('{'));
  return TARGET_NOUN_BY_PATH_SEGMENT[segments[segments.length - 1]] ?? 'target';
}

/** "a", "a and the b", "a, the b and the c": what the instruction of a domain-ambiguity hold names, each item after the first with its article. */
function listWhatToName(items: readonly string[]): string {
  return items.length === 1 ? items[0] : `${items.slice(0, -1).join(', the ')} and the ${items[items.length - 1]}`;
}

/** The sentence that says the target the AI chose is not one the request typed: the first such id, bounded on one line with credential-shaped text masked (`id` for a value that is not a string). */
function aiChosenTargetSentence(untypedIds: readonly CarriedTargetId[]): string {
  const [{ value }] = untypedIds;
  const shown = (typeof value === 'string' && boundAiText(value, MAX_AI_IDENTIFIER_LENGTH)) || 'id';
  return ` The target ${shown} was chosen by the AI and does not appear in your request as an id.`;
}

/**
 * The message of AI_ONLY_UNCORROBORATED on a domain ambiguity (OpenSpec change hold-ai-invented-id-on-domain-ambiguity, design D6, owner
 * approved 2026-12-08): what is unclear, the candidates, the target the AI chose when the request does not carry it, and the one step.
 * Every AI-written value is bounded as other AI text is (boundAiText): a service name by formatServiceNames, the id to
 * MAX_AI_IDENTIFIER_LENGTH on one line with credential-shaped text masked, a value that is not a string shown as `id` and never converted.
 * The names are the AI's or the deterministic path's and unverified, so they are "competing services", never matches. The instruction
 * extends the hold's re-send sentence (withheldClosingSentence) instead of adding one: it names the service, the operation when the
 * AI's differs from the classifier's, and the target (named by targetNounOf) when an id is not the request's.
 */
function domainAmbiguityHoldMessage(
  warning: ResolutionError,
  result: IntentResolutionResult,
  regexResult: IntentResolutionResult,
  untypedIds: readonly CarriedTargetId[]
): string {
  const names = contestedServiceNames(result.candidates ?? []);
  const competing = names.length > 0 ? ` (competing services: ${formatServiceNames(names)})` : '';
  const toName = ['service'];
  if (result.operation?.operation !== regexResult.operation?.operation) toName.push('operation');
  let target = '';
  if (untypedIds.length > 0) {
    target = aiChosenTargetSentence(untypedIds);
    toName.push(targetNounOf(result.operation));
  }
  const instruction = `Name the ${listWhatToName(toName)} you mean and send it again.`;
  return `This write was resolved by the AI path alone, and your request could mean more than one service${competing}.${target}${withheldClosingSentence(warning, 'operation', instruction)}`;
}

/**
 * Provenance backstop (change harden-ai-only-dispatch-gate, design D1/D2): a
 * write that only the AI path resolved is never dispatch-ready, whatever the
 * AI put in its own JSON. applyLocationGroundingWarning above is skipped by an
 * empty locationId, a field the AI controls, which lets an AI-only write
 * through. (An AI-supplied locationStatus 'grounded' and an AI-claimed
 * read/destructive class did the same until issue #304: the handler now
 * removes the status before the merge, and the skip reads the catalogue's
 * class. A status handed to mergeAIandRegexResults directly still skips it.) This
 * decides from the merge branch instead
 * (resolved result, an AI result, regex NOT resolved) and from the
 * deterministic classification of the request (regexResult.operation, computed
 * from the intent text alone).
 *
 * Exempt only when the deterministic classification genuinely corroborates the result
 * (change ai-only-hold-requires-matching-operation, see aiOnlyResultIsCorroborated): the same
 * catalogued read/destructive operation on both sides, each class the catalogue's and not a
 * label, and no target id the deterministic classification did not extract. A read therefore never
 * corroborates a destructive operation, nor the reverse. An absent deterministic classification is
 * not exempt (fail closed). Added only when aiOnlyHoldIsDue says so: no dispatch-gating warning is present yet,
 * so the ordinary AI-only result (LOCATION_NOT_GROUNDED) is left untouched and a second application adds nothing,
 * or the result is on a domain ambiguity (OpenSpec changes hold-ai-destructive-on-domain-ambiguity, issue #408, and
 * hold-ai-invented-id-on-domain-ambiguity, issue #471), where the overridable DOMAIN_AMBIGUITY_DIVERGENCE does not stand in
 * for the hold: the deterministic path flagged the ambiguity, so only the AI chose the operation, and an override would send the
 * AI-chosen request. That is a destructive operation, and a conditional one whose target id the request does not carry (the AI invented
 * it; an id the user typed stays overridable). A create and a read on the domain-ambiguity result keep the overridable warnings they
 * had (the divergence, and for a create LOCATION_NOT_GROUNDED) and get no AI_ONLY_UNCORROBORATED. On a domain ambiguity the message
 * is domainAmbiguityHoldMessage's. `intent` is the request text; without it only the ids the classification extracted are the
 * request's (fail closed). Truthiness on `resolved`, like the AI-only
 * branch and evaluateDispatchGate: the AI's JSON is not schema-validated.
 */
function applyAiOnlyProvenanceWarning(
  result: IntentResolutionResult,
  aiResult: IntentResolutionResult | null,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string,
  intent?: string
): void {
  if (!result.resolved || !aiResult || regexResult.resolved) return;
  if (aiOnlyResultIsCorroborated(result, regexResult)) return;
  const untypedIds = untypedTargetIds(result, regexResult, intent);
  if (!aiOnlyHoldIsDue(result, untypedIds)) return;
  const deterministicReason = deterministicFailureReason(regexResult);
  const warning: ResolutionError = { code: 'VALIDATION_WARNING', reason: 'AI_ONLY_UNCORROBORATED', message: '', httpStatus: 200 };
  const onDomainAmbiguity = (result.warnings ?? []).some((w) => w.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE');
  warning.message = onDomainAmbiguity
    ? domainAmbiguityHoldMessage(warning, result, regexResult, untypedIds)
    : `This write was resolved by the AI path alone; the deterministic path failed (${deterministicReason}) and nothing corroborates the result.${withheldClosingSentence(warning, 'operation')}`;
  pushWarning(result, warning);
  // No user intent text in this entry: only the request id, the failure reason and the two classes. The
  // classes are the catalogue's (or 'absent'), never the `operationClass` string the AI wrote.
  logger.info('AI-only write gated by provenance backstop', {
    requestId,
    deterministicReason,
    resultOperationClass: catalogueClassName(result.operation),
    deterministicOperationClass: catalogueClassName(regexResult.operation),
  });
}

/**
 * An AI-chosen `replaceDraft` whose draft id the request does not type is held without override, whatever the deterministic path read
 * (issue #403, review CR-001 of PR #494). `replaceDraft` is a full replace of an ID-MS draft with an AI-written body, and the
 * deterministic classifier never names it, so the operation is the AI's alone. Its body is a specification-draft body and is no
 * longer compared as an Intent body (SPECIFICATION_AUTHORING_OPERATIONS), and those comparisons were what held it without override
 * where the merge's own OPERATION_DIVERGENCE offers one (the classifier read `unknown`) and where LOCATION_NOT_GROUNDED is the only
 * other hold. So the hold is its own: AI_ONLY_UNCORROBORATED, which no override lifts, with the sentence of the domain-ambiguity hold
 * that says the draft id is the AI's. Decided from the catalogue (the operation is `replaceDraft` and its class is `conditional`;
 * never the `operationClass` the AI wrote) and from the request text (extractTypedDraftIds); nothing the AI wrote decides it except the id
 * under test. An id the request types after the noun `draft` is the user's and gets no hold from here (a `draft <id>` request is read as
 * submitExistingDraft and refused by OPERATION_DIVERGENCE); an id typed after `intent` or `spec` is not (review CR-003 of PR #494), unlike the
 * noun-agnostic rule of issue #471 for the other conditional operations (extractTypedDraftIds, not extractTypedTargetIds). Not
 * added when the result already carries AI_ONLY_UNCORROBORATED (the domain-ambiguity hold of #471) or a gating warning that refuses
 * override (it is held as it is). `replaceIntent`, `submitExistingDraft` and `createSpecification` are not touched.
 */
function applyAiChosenReplaceDraftHold(
  result: IntentResolutionResult,
  aiResult: IntentResolutionResult | null,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string,
  intent?: string
): void {
  if (!result.resolved || !aiResult || result.operation?.operation !== 'replaceDraft' || catalogueClassName(result.operation) !== 'conditional') return;
  const warnings = result.warnings ?? [];
  if (warnings.some((w) => w.reason === 'AI_ONLY_UNCORROBORATED')) return;
  if (warnings.some((w) => DISPATCH_GATING_WARNING_REASONS.has(w.reason) && !gatingWarningOffersOverride(w))) return;
  // Only an id typed after the noun `draft` is the user's draft id (review CR-003 of PR #494): one typed after `intent` or `spec` names
  // another resource, and the classifier reads `unknown` for it, so no hold of the merge refuses its override. A `draft <id>` request is
  // read as submitExistingDraft and refused by OPERATION_DIVERGENCE without override, so nothing changes for it. An id the deterministic
  // classification extracted is typed too, as in untypedTargetIds.
  const typedDraftIds = new Set<string>(extractTypedDraftIds(intent as string));
  for (const { value } of carriedTargetIds(regexResult)) {
    if (typeof value === 'string') typedDraftIds.add(value);
  }
  const untypedIds = carriedTargetIds(result).filter(({ value }) => typeof value !== 'string' || !typedDraftIds.has(value));
  if (untypedIds.length === 0) return;
  const hold: ResolutionError = { code: 'VALIDATION_WARNING', reason: 'AI_ONLY_UNCORROBORATED', message: '', httpStatus: 200 };
  const instruction = `Name the ${targetNounOf(result.operation)} you mean and send it again.`;
  hold.message = `This write replaces a draft the request did not name.${aiChosenTargetSentence(untypedIds)}${withheldClosingSentence(hold, 'operation', instruction)}`;
  pushWarning(result, hold);
  logger.info('AI-chosen replaceDraft with an id the request does not type held without override', {
    requestId,
    resultOperationClass: catalogueClassName(result.operation),
    deterministicOperationClass: catalogueClassName(regexResult.operation),
  });
}

export function mergeAIandRegexResults(
  aiResult: IntentResolutionResult | null,
  regexResult: IntentResolutionResult,
  logger: Logger,
  requestId: string,
  accessTechAliases?: Record<string, string>,
  locationSemantics?: LocationSemanticsContext,
  intent?: string,
  accessTechExclusions?: string[]
): IntentResolutionResult {
  const result = mergeAIandRegexResultsInner(aiResult, regexResult, logger, requestId, accessTechAliases, locationSemantics, intent, accessTechExclusions);
  applyLocationGroundingWarning(result);
  applyAiOnlyProvenanceWarning(result, aiResult, regexResult, logger, requestId, intent);
  applyAiChosenReplaceDraftHold(result, aiResult, regexResult, logger, requestId, intent);
  return result;
}

// ── Main Pipeline ────────────────────────────────────────────────────────────

/**
 * PRD #40: which path(s) actually produced the returned result — audit-trail
 * metadata only, never part of the resolution logic itself. Out-parameter
 * side channel (same pattern as accessTechAliasesRef below), not a return-type
 * change, since doIntentResolution has several early-return branches and only
 * one caller — this keeps the diff to "set one ref" per branch.
 *
 * PRD #49: 'ai' (the old AI-tool-loop-threw exception path) is retired — AI
 * and regex now run concurrently, so an AI rejection falls back to the
 * regex-only result ('regex-fallback') instead of hard-failing.
 */
type ResolutionPathRef = { current?: 'regex' | 'regex-fallback' | 'both' };

/** Whether the text names a location, by the same extraction the deterministic path uses. */
function namesLocation(text: unknown): boolean {
  return typeof text === 'string' && extractLocationPhrase(text.trim()) !== null;
}

/**
 * Same out-parameter pattern as ResolutionPathRef, for the reasoning summary (OpenSpec
 * show-interpreted-query-and-reasoning-status, design Decision 2): record what the AI path did and a
 * snapshot of the deterministic result for the query as received. Called on every exit that went
 * through entity resolution, before the merge can touch the deterministic result; left uncalled on the
 * exits that carry none (missing or too-short input, specification authoring).
 */
function recordReasoningContext(
  context: ReasoningContext | undefined,
  aiOutcome: NonNullable<ReasoningContext['aiOutcome']>,
  deterministicResult: IntentResolutionResult,
  text: string
): void {
  if (!context) return;
  context.aiOutcome = aiOutcome;
  context.deterministic = snapshotDeterministic(deterministicResult, namesLocation(text));
}

async function doIntentResolution(
  intent: string,
  submit: boolean | undefined,
  nlpMs: NlpMs | null,
  logger: Logger,
  requestId: string,
  resolutionPathRef?: ResolutionPathRef,
  reasoningContext?: ReasoningContext
): Promise<IntentResolutionResult> {
  if (!intent || typeof intent !== 'string') {
    return buildRefinementResult(undefined,
      MISSING_INTENT_GUIDANCE,
      // Genuinely complete OperationClassification (service/operation/
      // operationClass/inScope are all required fields on the interface,
      // not optional) — mirrors classifyOperation's own 'unknown' sentinel
      // fallback (operation-classifier.ts's `make('unknown', ...)`, which
      // defaults service to 'ic-ms' and operationClass to 'unknown' when
      // the sentinel isn't catalogued). A previous `as OperationClassification`
      // cast here silently lied to the type system with a partial object;
      // RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA's runtime validation caught it
      // (2026-07-10) — see mcp-structured-output-prd.txt.
      { operation: { service: 'ic-ms', operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0.0, reason: 'unresolvable' } });
  }
  const trimmedIntent = intent.trim();
  if (trimmedIntent.length < 5) {
    return buildRefinementResult(undefined,
      'Your intent is too brief to resolve. Please specify at minimum: what service you need (e.g., "surgical slice"), where (e.g., "Sydney Hospital"), and any targets (e.g., "99.99% availability").',
      // Genuinely complete OperationClassification (service/operation/
      // operationClass/inScope are all required fields on the interface,
      // not optional) — mirrors classifyOperation's own 'unknown' sentinel
      // fallback (operation-classifier.ts's `make('unknown', ...)`, which
      // defaults service to 'ic-ms' and operationClass to 'unknown' when
      // the sentinel isn't catalogued). A previous `as OperationClassification`
      // cast here silently lied to the type system with a partial object;
      // RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA's runtime validation caught it
      // (2026-07-10) — see mcp-structured-output-prd.txt.
      { operation: { service: 'ic-ms', operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0.0, reason: 'unresolvable' } });
  }

  // A request no operation performs, such as a delete that names a report (issue #343), goes through the deterministic path
  // only, which asks the caller to rephrase with the classifier's reason. Every intent otherwise runs the AI for divergence
  // detection, because the AI can catch a deterministic misreading of a dispatchable request; here there is nothing to catch:
  // the request names no operation the AI could answer that is the one asked for, and an AI that answered deleteIntent of the
  // intent the text mentions would only be held by AI_ONLY_UNCORROBORATED instead of saying what was asked. It returns before
  // the no-AI branch too, so the answer is the same with or without an AI provider, and like a missing or too-short query it
  // records no reasoning context: it never went through entity resolution.
  const upfrontOperation = classifyOperation(trimmedIntent);
  if (isUnsupportedRequest(upfrontOperation)) {
    if (resolutionPathRef) resolutionPathRef.current = 'regex';
    return intentRegexResolution(trimmedIntent, submit, logger, requestId);
  }

  // Primary path: AI tool-loop (when available)
  // If AI is unavailable, fall back to regex-only resolution
  if (!nlpMs?.ai || !nlpMs.ai.isInitialized()) {
    logger.warn('AI provider not available, using regex-only resolution', { requestId });
    if (resolutionPathRef) resolutionPathRef.current = 'regex';
    const deterministicResult = await intentRegexResolution(trimmedIntent, submit, logger, requestId);
    recordReasoningContext(reasoningContext, 'not-run', deterministicResult, trimmedIntent);
    // The location check the two AI-failure fallbacks below and the merge apply: a write whose location the knowledge base did
    // not ground is held whether or not an AI provider is configured (OpenSpec one-target-id-rule-and-no-ai-location-check D3,
    // issue #314).
    applyLocationGroundingWarning(deterministicResult);
    return deterministicResult;
  }

  // IntentSpecification authoring (id-ms) always goes through the
  // deterministic regex path, never the AI tool-loop below. The AI prompt
  // (prompts/intent-resolution.md) and mergeAIandRegexResults are both built
  // entirely around the Intent shape (entity confidence, location
  // reconciliation, targets/constraints) — none of which apply to authoring
  // a spec. A dedicated spec-authoring AI prompt is deferred (see
  // .taskmaster/docs/spec-creation-nlp-prd.txt); classifying up front here
  // avoids feeding a spec-authoring intent through Intent-shaped AI
  // resolution and risking a malformed merge.
  if (upfrontOperation.operation === 'createSpecification') {
    if (resolutionPathRef) resolutionPathRef.current = 'regex';
    return intentRegexResolution(trimmedIntent, submit, logger, requestId);
  }

  const systemPrompt = loadPrompt('intent-resolution', { intent: trimmedIntent, submit });
  const toolLoopConfig: ToolLoopConfig = {
    systemPrompt,
    userMessage: `Resolve this natural language intent into a structured POST /intentManagement/v5/intent request:\n\n"${trimmedIntent}"\n\nSubmit: ${
      submit === undefined
        ? 'infer from the natural language (draft keywords → false, otherwise true)'
        : `${submit} (explicit override — use this regardless of NLP draft keywords; if it contradicts an NLP draft request, still set draftDetectedInNLP)`
    }`,
    tools: [SEARCH_KB_TOOL],
    toolExecutor: kbSearchExecutor as ToolExecutor,
    maxIterations: getToolLoopMaxIterations(),
    operation: 'intent.vector.rag',
    onIteration: (iteration, toolCalls) => {
      logger.debug(`AI iteration ${iteration}`, { requestId, iteration, toolCalls: toolCalls.map((t) => t.tool) });
    },
  };

  // PRD #49: AI tool-loop and regex cross-check have no data dependency on
  // each other — kick both off concurrently instead of awaiting AI to
  // completion before regex ever starts. accessTechAliasesRef is declared
  // here (not inside the regex promise) so it's populated for the merge step
  // below regardless of which promise settles first.
  logger.info('Starting intent resolution (AI + regex concurrent)', { requestId, intent: trimmedIntent });
  const accessTechAliasesRef: { current?: Record<string, string> } = {};
  const accessTechExclusionsRef: { current?: string[] } = {};
  const locationSemanticsRef: { current?: LocationSemanticsContext } = {};
  const specCatalogueRef: { current?: readonly Specification[]; domains?: readonly SpecDomain[] } = {};
  const [aiSettled, regexSettled] = await Promise.allSettled([
    toolLoopWithRetry(nlpMs, toolLoopConfig, logger, requestId),
    intentRegexResolution(trimmedIntent, submit, logger, requestId, getAmbiguityPolicy(), accessTechAliasesRef, locationSemanticsRef, accessTechExclusionsRef, specCatalogueRef),
  ]);

  // Regex is not expected to throw (see intentRegexResolution's own internal
  // handling), but preserve the original propagate-to-caller behavior if it
  // ever does, same as when this call was a plain `await` outside allSettled.
  if (regexSettled.status === 'rejected') throw regexSettled.reason;
  const regexResult = regexSettled.value;
  // The catalogue rows the deterministic pass parsed (design D2), copied once, before any branch: only a resolved AI outcome
  // makes a result eligible for the check that reads them, and the branches that record `failed` or `unresolved` never do.
  if (reasoningContext) {
    reasoningContext.specCatalogue = specCatalogueRef.current;
    reasoningContext.specDomains = specCatalogueRef.domains;
  }

  if (aiSettled.status === 'rejected') {
    // The provider's text, bounded: in the AI_PATH_FAILED message and in a rebuilt Error for the logger (a
    // rejection that is not an Error has no message to read, and reads "unknown error", as it always did).
    const providerText = boundedProviderText((aiSettled.reason as { message?: unknown } | null | undefined)?.message);
    logger.error('AI tool-loop failed, falling back to regex-only result', boundedProviderError(providerText, aiSettled.reason), { requestId });
    if (resolutionPathRef) resolutionPathRef.current = 'regex-fallback';
    recordReasoningContext(reasoningContext, 'failed', regexResult, trimmedIntent);
    // Symmetric with the AI-resolved:false branch below (AI_PATH_FAILED) —
    // a total toolLoop rejection (e.g. provider outage/auth failure) must be
    // just as visible to the caller as a resolved:false AI response, or a
    // silent credential outage is indistinguishable from a normal request.
    pushWarning(regexResult, {
      code: 'VALIDATION_WARNING',
      reason: 'AI_PATH_FAILED',
      message: `AI resolution failed (${providerText}); this result is from the deterministic path only.`,
      httpStatus: 200,
    });
    applyLocationGroundingWarning(regexResult);
    return regexResult;
  }

  // vercel-provider.ts's toolLoop catches its own internal errors (e.g. an AI
  // SDK APICallError from a live 403/429/etc. against the provider's API)
  // rather than letting the promise reject — it returns a *resolved*
  // AgenticResult with status:'failed' and finalMessage "Error during
  // investigation: <message>" instead (only completion path that ever sets
  // status:'failed'; every other path — including malformed-but-received AI
  // output — reports 'success'). Treat this exactly like a true rejection:
  // routing it through parseAIResponse would find no `{...}` JSON in that
  // finalMessage and produce a generic PARSE_FAILURE, discarding the real,
  // actionable error (confirmed live 2026-07-22: a genuine 403 from
  // api.githubcopilot.com was indistinguishable from a malformed-but-received
  // AI response without DEBUG_NLP_MS enabled).
  if (aiSettled.value.status === 'failed') {
    const providerText = boundedProviderText(aiSettled.value.finalMessage);
    logger.error('AI tool-loop returned a failure result, falling back to regex-only result', boundedProviderError(providerText), { requestId });
    if (resolutionPathRef) resolutionPathRef.current = 'regex-fallback';
    recordReasoningContext(reasoningContext, 'failed', regexResult, trimmedIntent);
    pushWarning(regexResult, {
      code: 'VALIDATION_WARNING',
      reason: 'AI_PATH_FAILED',
      message: `AI resolution failed (${providerText}); this result is from the deterministic path only.`,
      httpStatus: 200,
    });
    applyLocationGroundingWarning(regexResult);
    return regexResult;
  }

  const parsedAiResult = parseAIResponse(aiSettled.value.finalMessage);
  // Read the AI's raw rewrite before validateAIResolvedResult drops the key; it is sanitised, and only
  // used when the AI resolved, in applyReasoningFields.
  const rawInterpretedQuery = (parsedAiResult as { interpretedQuery?: unknown } | null)?.interpretedQuery;
  const aiResult = validateAIResolvedResult(parsedAiResult, logger, requestId, regexResult);
  removeAiLocationStatus(aiResult, logger, requestId);
  recordReasoningContext(reasoningContext, aiResult.resolved ? 'resolved' : 'unresolved', regexResult, trimmedIntent);
  if (reasoningContext) reasoningContext.aiInterpretedQuery = rawInterpretedQuery;
  if (!aiResult.resolved) {
    logger.warn('AI resolution failed, will revalidate with regex', { requestId });
  } else {
    // Recalculate overall confidence from entity confidences to prevent AI rounding errors.
    if (aiResult.entityConfidence) {
      const { location, serviceType, spec } = aiResult.entityConfidence;
      if (location !== undefined && serviceType !== undefined && spec !== undefined) {
        aiResult.confidence = Math.min(location, serviceType, spec);
      }
    }
    logger.info('AI resolution succeeded', { requestId, iterations: aiSettled.value.iterations, confidence: aiResult.confidence, specId: boundedSpecId(aiResult.specification?.specId) });
  }

  // Merge results: AI primary with regex verification
  if (resolutionPathRef) resolutionPathRef.current = 'both';
  return mergeAIandRegexResults(aiResult, regexResult, logger, requestId, accessTechAliasesRef.current, locationSemanticsRef.current, intent, accessTechExclusionsRef.current);
}

// ── Regex Fallback Resolution ───────────────────────────────────────────────

interface ResolutionDefaults {
  serviceType: string;
  priority: string;
  serviceClass: string;
  maxLatencyMs: number;
  minAvailabilityPercent: number;
  maxJitterMs: number;
  maxPacketLossPercent: number;
  redundancyRequired: boolean;
  locationType: string;
  geographicScope: string;
}

/**
 * Domain-agnostic last-resort values `parseDefaultsFromConfig` falls back to
 * when a given key can't be found in the KB's own `resolution-config.md`
 * defaults block. Named at module scope (not just inlined) so
 * reconcileTargetsFromRegex/reconcileConstraintsFromRegex can compare AI's
 * diverging value against it directly: an AI value that matches neither
 * regex's resolved value (KB-aware) nor this domain-agnostic fallback is a
 * stronger signal of hallucination/KB-lookup-miss than an ordinary
 * divergence, where AI's value at least corroborates with one known source.
 */
const HARDCODED_RESOLUTION_DEFAULTS: ResolutionDefaults = {
  serviceType: '',
  priority: 'standard',
  serviceClass: 'standard',
  maxLatencyMs: 50,
  minAvailabilityPercent: 99.9,
  maxJitterMs: 10,
  maxPacketLossPercent: 0.1,
  redundancyRequired: false,
  locationType: 'site',
  geographicScope: 'regional',
};

interface DomainResolutionContext {
  domainKey: string;
  text: string;
  /** The part of `text` that specification catalogue rows are read from (catalogueTextOf, issue #431). */
  catalogueText: string;
  defaults: ResolutionDefaults;
  locationAliases: Record<string, string>;
  serviceAliases: Record<string, string>;
  specPatterns: Record<string, string>;
  /**
   * Domain-scoped preferredAccessTechnology alias -> canonical value map,
   * parsed from this domain's own resolution-config.md (see
   * parseAccessTechAliasesFromKB). Unlike locationAliases/serviceAliases,
   * this must NOT be merged across domains — a domain's accepted
   * preferredAccessTechnology values are specific to it, not
   * cross-domain-searchable the way service type aliases are.
   */
  accessTechAliases: Record<string, string>;
  /**
   * This domain's own KB-declared preferredAccessTechnologyExclusions list
   * (see parseAccessTechExclusionsFromKB) — phrases that must NOT resolve to
   * any accessTechAliases value even though they contain a shorter alias.
   * Domain-scoped exactly like accessTechAliases, for the same reason.
   */
  accessTechExclusions: string[];
  /**
   * This domain's own declared default location Type (e.g. "region" or
   * "hospital"), parsed from its resolution-config.md's "## Default
   * Location Type" yaml fence (see parseDefaultLocationTypeFromDomainConfig).
   * Undefined if the domain hasn't declared one. NOT the same field as
   * ResolutionDefaults.locationType (a display-metadata fallback used only
   * by deriveLocationSemantics when a locationId isn't found in
   * locationTypesById) — this one drives which candidate wins when a bare
   * alias is ambiguous across location types (see ambiguousLocationAliases
   * and its use at the location-lookup site).
   */
  defaultLocationType?: string;
  /**
   * Shared, cross-domain resource — same treatment as locationAliases (see
   * the comment above sharedLocationAliases in buildDomainContexts): alias
   * -> {type -> canonicalId}, populated only for aliases that are declared
   * on more than one distinct location (in practice: bare "sydney",
   * "brisbane", "melbourne" today). Empty/absent entries mean the alias is
   * unambiguous and locationAliases' flat value is already correct.
   */
  ambiguousLocationAliases: Record<string, Record<string, string>>;
  /**
   * Shared, cross-domain resources (PRD #60) — canonicalId -> lowercase
   * Type/Geographic Scope, parsed from location-registry.md's own Metadata
   * blocks (parseLocationTypesFromKB/parseLocationGeographicScopeFromKB).
   * Used by deriveLocationSemantics as the KB-driven source of truth for a
   * resolved location's display locationType/geographicScope, replacing
   * the old hardcoded ID-substring guessing (inferLocationSemantics),
   * which never actually matched real KB data for the region case.
   */
  locationTypesById: Record<string, string>;
  locationGeoScopesById: Record<string, string>;
  /**
   * Shared, cross-domain resource (PRD #62) — every serviceClass value
   * declared across ALL domains' own "defaults" blocks (see
   * parseServiceClassesFromKB). Used to replace the old hardcoded
   * serviceClass regex, which listed dead values ("silver"/"bronze") and
   * missed a real one ("critical-iot").
   */
  knownServiceClasses: Set<string>;
  /**
   * This domain's own recognized Priority/Redundancy phrases from its
   * "## Field Patterns" section (PRD #62, parseFieldPatternPhrasesFromKB).
   * Domain-scoped, like accessTechAliases — a domain's own recognized
   * phrases are specific to it, not cross-domain-searchable.
   */
  priorityPhrases: string[];
  redundancyPhrases: string[];
  resolver: MultiDomainResolver;
}

/**
 * Out-parameter bundle threaded from intentRegexResolution to
 * mergeAIandRegexResults (mirrors accessTechAliasesRef exactly) so the
 * merge step can apply the same KB-driven locationType/geographicScope
 * correction regardless of which path produced the final result — not
 * just the branch where regex's locationId already wins outright.
 */
interface LocationSemanticsContext {
  locationTypesById: Record<string, string>;
  locationGeoScopesById: Record<string, string>;
  defaults: ResolutionDefaults;
}

interface AliasMatch {
  alias: string;
  confidence: number;
  score: number;
}

function parseDefaultsFromConfig(allText: string): ResolutionDefaults {
  const def: ResolutionDefaults = { ...HARDCODED_RESOLUTION_DEFAULTS };
  // Try to extract from resolution-config JSON defaults block
  const defaultsSection = allText.match(/"defaults"\s*:\s*\{([^}]+)\}/);
  const sectionText = defaultsSection?.[1] || '';
  const extract = (key: string, type: 'string' | 'number' | 'boolean'): string | number | boolean | null => {
    const m = sectionText.match(new RegExp(`"${key}"\\s*:\\s*(?:"([^"]*)"|(true|false)|(\\d+(?:\\.\\d+)?))`));
    if (!m) return null;
    if (type === 'string') return m[1] || '';
    if (type === 'boolean') return m[2] === 'true';
    return m[3] ? parseFloat(m[3]) : null;
  };
  const st = extract('serviceType', 'string'); if (typeof st === 'string') def.serviceType = st;
  const p = extract('priority', 'string'); if (typeof p === 'string') def.priority = p;
  const sc = extract('serviceClass', 'string'); if (typeof sc === 'string') def.serviceClass = sc;
  const lat = extract('maxLatencyMs', 'number'); if (typeof lat === 'number') def.maxLatencyMs = lat;
  const av = extract('minAvailabilityPercent', 'number'); if (typeof av === 'number') def.minAvailabilityPercent = av;
  const jit = extract('maxJitterMs', 'number'); if (typeof jit === 'number') def.maxJitterMs = jit;
  const pl = extract('maxPacketLossPercent', 'number'); if (typeof pl === 'number') def.maxPacketLossPercent = pl;
  const red = extract('redundancyRequired', 'boolean'); if (typeof red === 'boolean') def.redundancyRequired = red;
  const lt = extract('locationType', 'string'); if (typeof lt === 'string' && lt) def.locationType = lt;
  const gs = extract('geographicScope', 'string'); if (typeof gs === 'string' && gs) def.geographicScope = gs;
  return def;
}

function parseLocationAliasesFromKB(allText: string): Record<string, string> {
  const aliases: Record<string, string> = {};

  // Format 1: JSON "locations" blocks — {"locations": {"alias": "ID"}}
  for (const match of allText.matchAll(/"locations"\s*:\s*\{([^}]+)\}/g)) {
    for (const [, alias, id] of match[1].matchAll(/"([^"]+)"\s*:\s*"([^"]+)"/g)) {
      aliases[alias.toLowerCase()] = id;
    }
  }

  // Format 2: Markdown location-registry format
  // ## Location Name
  // **ID:** `AU-NSW-SYD-HOSP-001`
  // ### Aliases
  // - sydney
  // - sydney hospital
  const locationBlocks = allText.split(/^##\s+/m);
  for (const block of locationBlocks) {
    const idMatch = block.match(/\*\*ID:\*\*\s*`([^`]+)`/);
    if (!idMatch) continue;
    const canonicalId = idMatch[1].trim();

    const aliasSection = block.match(/###\s+Aliases\s*\n((?:-\s+.+\n?)+)/);
    if (!aliasSection) continue;

    for (const line of aliasSection[1].split('\n')) {
      const alias = line.replace(/^-\s+/, '').trim();
      if (alias) aliases[alias.toLowerCase()] = canonicalId;
    }
  }

  return aliases;
}

/**
 * Parse each location's Metadata "Type:" from location-registry.md's
 * Format-2 markdown blocks (canonicalId -> lowercase type, e.g.
 * "AU-VIC-MEL-REG-001" -> "region"). Mirrors parseLocationAliasesFromKB's
 * block-splitting, reading "### Metadata" instead of "### Aliases". Used
 * alongside groupAmbiguousLocationAliases to let domain-aware resolution
 * pick the right candidate when a bare alias is ambiguous across types.
 */
function parseLocationTypesFromKB(allText: string): Record<string, string> {
  const types: Record<string, string> = {};

  const locationBlocks = allText.split(/^##\s+/m);
  for (const block of locationBlocks) {
    const idMatch = block.match(/\*\*ID:\*\*\s*`([^`]+)`/);
    if (!idMatch) continue;
    const canonicalId = idMatch[1].trim();

    const metadataSection = block.match(/###\s+Metadata\s*\n((?:-\s+.+\n?)+)/);
    if (!metadataSection) continue;

    const typeMatch = metadataSection[1].match(/-\s*Type:\s*(\S+)/i);
    if (typeMatch) {
      // Normalize away hyphens ("data-center" -> "datacenter") to match the
      // rest of the codebase's convention (resolution-config.md's own
      // `defaults.locationType` values, and what the AI free-forms, both
      // use "datacenter", never "data-center").
      types[canonicalId] = typeMatch[1].trim().toLowerCase().replace(/-/g, '');
    }
  }

  return types;
}

/**
 * Parse each location's Metadata "Geographic Scope:" from location-
 * registry.md's Format-2 markdown blocks (canonicalId -> lowercase
 * geographic scope, e.g. "AU-VIC-MEL-REG-001" -> "metro"). Mirrors
 * parseLocationTypesFromKB exactly, reading "Geographic Scope:" instead of
 * "Type:". Used by deriveLocationSemantics (PRD #60) as the KB-driven
 * replacement for the old hardcoded inferLocationSemantics guessing.
 */
function parseLocationGeographicScopeFromKB(allText: string): Record<string, string> {
  const scopes: Record<string, string> = {};

  const locationBlocks = allText.split(/^##\s+/m);
  for (const block of locationBlocks) {
    const idMatch = block.match(/\*\*ID:\*\*\s*`([^`]+)`/);
    if (!idMatch) continue;
    const canonicalId = idMatch[1].trim();

    const metadataSection = block.match(/###\s+Metadata\s*\n((?:-\s+.+\n?)+)/);
    if (!metadataSection) continue;

    const scopeMatch = metadataSection[1].match(/-\s*Geographic Scope:\s*(.+?)\s*$/im);
    if (scopeMatch) {
      scopes[canonicalId] = scopeMatch[1].trim().toLowerCase().replace(/\s+/g, ' ');
    }
  }

  return scopes;
}

/**
 * Parse a domain's own "defaultLocationType" yaml fence from its
 * resolution-config.md "## Default Location Type" section (e.g.
 * ```yaml\ndefaultLocationType: region\n``` -> "region"). Scoped to a
 * single domain's own text, not allText — mirrors
 * parseAccessTechAliasesFromKB's domain-scoping. Returns undefined (fail-
 * open, not a throw) when the domain has no such section, e.g. a domain
 * that predates this field.
 */
function parseDefaultLocationTypeFromDomainConfig(domainText: string): string | undefined {
  // Scoped to the "## Default Location Type" block specifically (same
  // heading-split convention as parseLocationTypesFromKB/
  // parseLocationAliasesFromKB) rather than matching anywhere in domainText
  // — domainText is every chunk aggregated for this domain, so an unrelated
  // chunk containing the literal string "defaultLocationType:" elsewhere
  // (e.g. an example, or a differently-scored chunk that landed in this
  // domain's bucket) must not be picked up.
  const blocks = domainText.split(/^##\s+/m);
  const section = blocks.find((block) => /^Default Location Type\b/.test(block));
  if (!section) return undefined;

  const match = section.match(/defaultLocationType:\s*(\S+)/);
  return match ? match[1].trim().toLowerCase() : undefined;
}

/**
 * Group location aliases that are declared on more than one distinct
 * canonical ID into alias -> { type -> id }. Re-scans the same Format-2
 * markdown blocks parseLocationAliasesFromKB walks, but instead of
 * collapsing same-alias hits to a single last-write-wins value, collects
 * every (alias, canonicalId) pair and keeps only the aliases that resolve
 * to 2+ distinct IDs. In practice today this is exactly three cities —
 * Sydney, Brisbane, Melbourne — each of which has a Hospital entry and a
 * Region entry both claiming the bare city name; every other location in
 * location-registry.md has exactly one entry per alias and never appears
 * here. Purely additive: parseLocationAliasesFromKB's flat map is
 * unchanged and still used everywhere else (e.g. the display-name lookup).
 */
function groupAmbiguousLocationAliases(
  allText: string,
  locationTypes: Record<string, string>
): Record<string, Record<string, string>> {
  const aliasToIds = new Map<string, Set<string>>();

  const locationBlocks = allText.split(/^##\s+/m);
  for (const block of locationBlocks) {
    const idMatch = block.match(/\*\*ID:\*\*\s*`([^`]+)`/);
    if (!idMatch) continue;
    const canonicalId = idMatch[1].trim();

    const aliasSection = block.match(/###\s+Aliases\s*\n((?:-\s+.+\n?)+)/);
    if (!aliasSection) continue;

    for (const line of aliasSection[1].split('\n')) {
      const alias = line.replace(/^-\s+/, '').trim().toLowerCase();
      if (!alias) continue;
      const ids = aliasToIds.get(alias) || new Set<string>();
      ids.add(canonicalId);
      aliasToIds.set(alias, ids);
    }
  }

  const ambiguous: Record<string, Record<string, string>> = {};
  for (const [alias, ids] of aliasToIds.entries()) {
    if (ids.size < 2) continue;
    const typeMap: Record<string, string> = {};
    for (const id of ids) {
      const type = locationTypes[id];
      if (type) typeMap[type] = id;
    }
    if (Object.keys(typeMap).length > 0) {
      ambiguous[alias] = typeMap;
    }
  }

  return ambiguous;
}

/**
 * Parse a domain's "preferredAccessTechnology" JSON block from its own
 * resolution-config.md text — {"preferredAccessTechnology": {"5G": ["5g"],
 * "fibre": ["fibre", "fiber"]}}. Object keys are the domain's accepted
 * canonical values; array entries are recognized aliases. Returns a flat
 * alias (lowercase) -> canonical value map, mirroring
 * parseLocationAliasesFromKB's JSON-block matchAll pattern. Must be called
 * with a single domain's own text, not the full cross-domain KB text —
 * unlike locations/serviceTypes, these values are not meant to be merged
 * across domains.
 */
function parseAccessTechAliasesFromKB(domainText: string): Record<string, string> {
  const aliases: Record<string, string> = {};

  for (const match of domainText.matchAll(/"preferredAccessTechnology"\s*:\s*\{([^}]+)\}/g)) {
    for (const [, canonical, aliasArrayText] of match[1].matchAll(/"([^"]+)"\s*:\s*\[([^\]]+)\]/g)) {
      for (const [, alias] of aliasArrayText.matchAll(/"([^"]+)"/g)) {
        aliases[alias.toLowerCase()] = canonical;
      }
    }
  }

  return aliases;
}

/**
 * Parse a domain's own "preferredAccessTechnologyExclusions" JSON array from
 * its resolution-config.md text — a sibling key to "preferredAccessTechnology"
 * (see parseAccessTechAliasesFromKB) listing longer phrases that must NOT
 * resolve to any of this domain's preferredAccessTechnology values, even
 * though they contain a shorter recognized alias (e.g. "private wireless"
 * contains the "wireless" alias but names a technology this domain's enum
 * has no value for — a dedicated private network, not the enum's "5G").
 * Domain-scoped like parseAccessTechAliasesFromKB, and just as optional:
 * returns an empty array (fail-open) when a domain declares no exclusions.
 */
function parseAccessTechExclusionsFromKB(domainText: string): string[] {
  const exclusions: string[] = [];

  const match = /"preferredAccessTechnologyExclusions"\s*:\s*\[([^\]]*)\]/.exec(domainText);
  if (!match) return exclusions;

  for (const [, phrase] of match[1].matchAll(/"([^"]+)"/g)) {
    exclusions.push(phrase.toLowerCase());
  }

  return exclusions;
}

/**
 * Collect every distinct "serviceClass" value declared across ALL domains'
 * own "defaults" JSON blocks (PRD #62) — cross-domain scope, same treatment
 * as sharedLocationAliases/sharedLocationTypes, since a service class like
 * "critical-gold" is a universal concept, not domain-specific grammar
 * (unlike accessTechAliases, which IS domain-scoped). Replaces the old
 * hardcoded serviceClass regex, which listed two values that appear
 * nowhere in real KB data ("silver", "bronze") and missed one that does
 * ("critical-iot", mobile-connectivity's iot-connectivity profile). Reuses
 * the same "defaults" JSON-block matching convention as
 * parseDefaultsFromConfig, but iterates ALL matches (allText concatenates
 * every domain's, and some domains like mobile-connectivity declare more
 * than one "defaults" block, one per profile).
 */
function parseServiceClassesFromKB(allText: string): Set<string> {
  const classes = new Set<string>();

  for (const match of allText.matchAll(/"defaults"\s*:\s*\{([^}]+)\}/g)) {
    const classMatch = match[1].match(/"serviceClass"\s*:\s*"([^"]*)"/);
    if (classMatch && classMatch[1]) {
      classes.add(classMatch[1].toLowerCase());
    }
  }

  return classes;
}

/**
 * Parse a domain's own "## Field Patterns" bullet line for a given field
 * label (PRD #62) — e.g. `- **Priority**: "critical", "high", "low"` ->
 * ["critical", "high", "low"]. Domain-scoped (a single domain's own text,
 * not allText), mirroring parseAccessTechAliasesFromKB's scoping — a
 * domain's own recognized phrases are specific to it. Replaces the old
 * hardcoded priority/redundancy regexes, which each missed real,
 * KB-declared phrases (see PRD #62 background). Fail-open: returns an
 * empty array (not a throw) when the domain has no such bullet line.
 */
function parseFieldPatternPhrasesFromKB(domainText: string, fieldLabel: string): string[] {
  const escapedLabel = fieldLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lineMatch = domainText.match(new RegExp(`-\\s*\\*\\*${escapedLabel}\\*\\*:\\s*(.+)$`, 'm'));
  if (!lineMatch) return [];

  const phrases: string[] = [];
  for (const [, phrase] of lineMatch[1].matchAll(/"([^"]+)"/g)) {
    phrases.push(phrase.toLowerCase());
  }
  return phrases;
}

/**
 * Join chunk content with each source document's own chunks made
 * contiguous and ordered by chunkIndex, while preserving the original
 * first-seen order of documents themselves. Multiple independent,
 * differently-scored KB searches (config/spec/serviceTypes/location) are
 * concatenated elsewhere, and a single source document can be split into
 * several chunks that don't score adjacently — a DIFFERENT document's
 * chunk (with its own unrelated ```json fence) can land between two
 * chunks of the same document. Regex-based multi-chunk parsers here
 * (parseAccessTechAliasesFromKB, SpecCatalogueResolver's
 * authoring-template block, etc.) assume a document's own chunks are
 * contiguous; this restores that invariant regardless of search ranking —
 * WITHOUT reordering documents relative to each other, since some callers
 * rely on that ordering (e.g. the dedicated location-query result is
 * intentionally concatenated last so it wins location-alias last-write
 * conflicts over a generic domain default; sorting by uri globally would
 * silently break that). Confirmed via a real cluster bug, 2026-07-15: the
 * same-document interleaving paired a spec-authoring-template heading with
 * an unrelated json fence from resolution-config.md, and the
 * (still-correct) shape-validation guard rejected it —
 * SPEC_TEMPLATE_NOT_FOUND — even though the real data was present, just
 * chunked and reordered.
 */
function joinChunksInDocumentOrder(chunks: KnowledgeSearchResultItem[]): string {
  const byUri = new Map<string, KnowledgeSearchResultItem[]>();
  const uriOrder: string[] = [];
  for (const chunk of chunks) {
    if (!byUri.has(chunk.uri)) {
      byUri.set(chunk.uri, []);
      uriOrder.push(chunk.uri);
    }
    byUri.get(chunk.uri)!.push(chunk);
  }
  return uriOrder
    .flatMap((uri) => byUri.get(uri)!.sort((a, b) => a.chunkIndex - b.chunkIndex))
    .map((chunk) => chunk.content)
    .join('\n');
}

/** The one document a specification catalogue row is read from (issue #431). */
const SPEC_CATALOGUE_FILE_NAME = 'spec-identity-catalogue.md';

/**
 * The text specification catalogue rows are read from: the chunks of documents whose uri's last segment is exactly
 * spec-identity-catalogue.md, under any directory (OpenSpec change parse-catalogue-rows-from-catalogue-documents). The
 * directory still names the domain. This reads the name the writer chose, so it is no access control: whoever can write
 * to the knowledge base can write a document of that name. Stopping that needs per-caller authorisation, which does not
 * exist yet (issue #405).
 */
function catalogueTextOf(chunks: KnowledgeSearchResultItem[]): string {
  return joinChunksInDocumentOrder(
    chunks.filter((chunk) => chunk.uri.replace(/\\/g, '/').split('/').pop() === SPEC_CATALOGUE_FILE_NAME)
  );
}

function extractDomainKeyFromUri(uri: string): string {
  const normalized = uri.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length >= 2) {
    return segments[segments.length - 2].toLowerCase();
  }
  return 'global';
}

function buildDomainContexts(chunks: KnowledgeSearchResultItem[]): DomainResolutionContext[] {
  const chunksByDomain = new Map<string, KnowledgeSearchResultItem[]>();

  for (const chunk of chunks) {
    const domainKey = extractDomainKeyFromUri(chunk.uri);
    const current = chunksByDomain.get(domainKey) || [];
    current.push(chunk);
    chunksByDomain.set(domainKey, current);
  }

  // Location aliases are a shared, cross-domain resource — every domain's
  // resolution-config.md explicitly says "see location-registry.md for all
  // available locations" rather than declaring its own. That file lives
  // directly under the KB root (no domain subdirectory), so
  // extractDomainKeyFromUri buckets it into its own pseudo-domain, distinct
  // from every real domain. Scoping locationAliases to each domain's own
  // bucketed text (as opposed to all chunks) meant no domain ever saw it,
  // and regex's exact-alias lookup could never resolve any location — always
  // falling through to the 0.85 raw-phrase fallback, 100% reproducible,
  // independent of AI variance. Parse it from the full combined text instead.
  const allText = joinChunksInDocumentOrder(chunks);
  const sharedLocationAliases = parseLocationAliasesFromKB(allText);
  // Same "shared, cross-domain resource" treatment as sharedLocationAliases
  // above — see groupAmbiguousLocationAliases' doc comment.
  const sharedLocationTypes = parseLocationTypesFromKB(allText);
  const sharedAmbiguousLocationAliases = groupAmbiguousLocationAliases(allText, sharedLocationTypes);
  // Same "shared, cross-domain resource" treatment (PRD #60).
  const sharedLocationGeoScopes = parseLocationGeographicScopeFromKB(allText);
  // Same "shared, cross-domain resource" treatment (PRD #62).
  const sharedServiceClasses = parseServiceClassesFromKB(allText);

  return Array.from(chunksByDomain.entries()).map(([domainKey, domainChunks]) => {
    const text = joinChunksInDocumentOrder(domainChunks);
    const catalogueText = catalogueTextOf(domainChunks);
    const resolver = new MultiDomainResolver();
    resolver.initializeFromKB(text, catalogueText);

    return {
      domainKey,
      text,
      catalogueText,
      defaults: parseDefaultsFromConfig(text),
      locationAliases: sharedLocationAliases,
      serviceAliases: resolver.serviceTypeRegistry.getAllAliases(),
      specPatterns: resolver.getAllSpecPatterns(),
      accessTechAliases: parseAccessTechAliasesFromKB(text),
      accessTechExclusions: parseAccessTechExclusionsFromKB(text),
      defaultLocationType: parseDefaultLocationTypeFromDomainConfig(text),
      ambiguousLocationAliases: sharedAmbiguousLocationAliases,
      locationTypesById: sharedLocationTypes,
      locationGeoScopesById: sharedLocationGeoScopes,
      knownServiceClasses: sharedServiceClasses,
      priorityPhrases: parseFieldPatternPhrasesFromKB(text, 'Priority'),
      redundancyPhrases: parseFieldPatternPhrasesFromKB(text, 'Redundancy'),
      resolver,
    };
  });
}

/**
 * The per-domain data the hold on a service type outside its row's domain pairs the AI's service type with (OpenSpec change
 * hold-service-type-outside-spec-domain, issue #430, design D2, D3), one entry per domain context buildDomainContexts built: the
 * rows its catalogue parsed, and its service types, which are the canonical values its `serviceTypes` block declares
 * (`serviceTypeRegistry.getCanonicalTypes()`) plus its `defaults.serviceType` when that is not empty (the deterministic path can
 * itself emit the default, and it is the domain's only service type when the chunk that holds the block was not retrieved). Each
 * value is kept exactly as written. The deterministic path's own parse, never the AI's text.
 */
function specDomainsOf(domainContexts: readonly DomainResolutionContext[]): SpecDomain[] {
  return domainContexts.map((context) => ({
    serviceTypes: [...new Set([...context.resolver.serviceTypeRegistry.getCanonicalTypes(), ...(context.defaults.serviceType ? [context.defaults.serviceType] : [])])],
    rows: context.resolver.getSpecifications(),
  }));
}

function scoreAliasMatch(intent: string, alias: string): AliasMatch | null {
  const escapedAlias = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactRe = new RegExp(`\\b${escapedAlias}\\b`, 'i');
  const exactMatch = exactRe.exec(intent);

  if (exactMatch) {
    const wordCount = alias.split(/\s+/).length;
    // Position-aware scoring: more words = higher base, earlier in intent = higher tiebreaker.
    // This ensures "configure load balancer for X" resolves load-balancer over X when both match.
    return {
      alias,
      confidence: 1.0,
      score: wordCount * 10000 - exactMatch.index,
    };
  }

  const lowerIntent = intent.toLowerCase();
  const lowerAlias = alias.toLowerCase();
  const substringPos = lowerIntent.indexOf(lowerAlias);
  if (substringPos !== -1) {
    const wordCount = alias.split(/\s+/).length;
    return {
      alias,
      confidence: 0.7,
      score: wordCount * 10000 - substringPos,
    };
  }

  return null;
}

function findBestAliasMatch(intent: string, aliases: string[]): AliasMatch | null {
  let bestMatch: AliasMatch | null = null;

  for (const alias of aliases) {
    const candidate = scoreAliasMatch(intent, alias);
    if (!candidate) {
      continue;
    }

    if (
      !bestMatch ||
      candidate.confidence > bestMatch.confidence ||
      (candidate.confidence === bestMatch.confidence && candidate.score > bestMatch.score)
    ) {
      bestMatch = candidate;
    }
  }

  return bestMatch;
}

function findBestSpecPatternMatch(intent: string, catalogueText: string): AliasMatch | null {
  const regex = /\|([^|]+?)\|[\s\n]*`?(ispec-[a-zA-Z0-9-]+)`?\s*\|[\s\n]*`?([a-zA-Z0-9-]+)`?\s*\|[\s\n]*`?(https?:\/\/[^\s|`"]+)`?[\s\n]*(?:\|[\s\n]*`?([0-9.]+)?`?)?/g;
  let bestMatch: AliasMatch | null = null;

  for (const match of catalogueText.matchAll(regex)) {
    const patterns = match[1].split(',').map((pattern) => pattern.trim().toLowerCase()).filter(Boolean);
    const candidate = findBestAliasMatch(intent, patterns);
    if (!candidate) {
      continue;
    }

    const specDerivedCandidate: AliasMatch = {
      alias: candidate.alias,
      confidence: Math.max(0, candidate.confidence - 0.05),
      score: candidate.score,
    };

    if (
      !bestMatch ||
      specDerivedCandidate.confidence > bestMatch.confidence ||
      (specDerivedCandidate.confidence === bestMatch.confidence && specDerivedCandidate.score > bestMatch.score)
    ) {
      bestMatch = specDerivedCandidate;
    }
  }

  return bestMatch;
}

/**
 * Rank for each priority word a domain can declare as its `defaults.priority`
 * in `resolution-config.md` — used only to break ties when several domains
 * match an intent with equal confidence (see selectDomainContext).
 *
 * The vocabulary itself lives in the KB, so this map is the code half of a
 * split definition and can drift from it: a KB that starts declaring a new
 * word (`urgent`, `medium`, …) without a matching entry here lands on
 * UNKNOWN_DOMAIN_PRIORITY_RANK and silently ties with `standard`.
 * tests/unit/tools/domain-priority-kb-drift.test.ts reads the real KB and
 * fails when that happens; getDomainPriorityRank also warns at runtime, for
 * the deployed KBs no test ever sees.
 *
 * `standard` is listed explicitly rather than left to the fallback so a known
 * value stays distinguishable from an unrecognized one.
 */
export const DOMAIN_PRIORITY_RANKS: Readonly<Record<string, number>> = {
  critical: 3,
  emergency: 3,
  high: 2,
  standard: 1,
};

/** Rank applied to a priority word this code doesn't recognize. */
export const UNKNOWN_DOMAIN_PRIORITY_RANK = 1;

export function getDomainPriorityRank(priority: string, logger?: Logger, requestId?: string): number {
  const normalized = (priority || '').trim().toLowerCase();
  // Own-property check, not a bare indexed lookup: DOMAIN_PRIORITY_RANKS is a
  // plain object, so a KB declaring `constructor` or `__proto__` as its
  // priority word would otherwise resolve to the inherited Object member —
  // non-undefined, so the unknown-value branch below never runs, and the
  // non-numeric result turns every `>` comparison in selectDomainContext's
  // tie-break into NaN-false.
  if (Object.hasOwn(DOMAIN_PRIORITY_RANKS, normalized)) {
    return DOMAIN_PRIORITY_RANKS[normalized];
  }

  logger?.warn('Unrecognized KB domain priority — ranking it as lowest for tie-breaking', {
    requestId,
    priority,
    known: Object.keys(DOMAIN_PRIORITY_RANKS),
  });
  return UNKNOWN_DOMAIN_PRIORITY_RANK;
}

function getDomainPriority(defaults: ResolutionDefaults, logger?: Logger, requestId?: string): number {
  return getDomainPriorityRank(defaults.priority, logger, requestId);
}

function selectDomainContext(
  intent: string,
  contexts: DomainResolutionContext[],
  policy: AmbiguityPolicy = getAmbiguityPolicy(),
  // Optional purely so the existing default-argument call shape stays valid —
  // only used to surface an unrecognized KB priority word (see
  // getDomainPriorityRank); nothing about selection depends on it.
  logger?: Logger,
  requestId?: string
): {
  context: DomainResolutionContext;
  alias: string;
  confidence: number;
  ambiguous?: boolean;
  candidates: IntentCandidate[];
} | null {
  const { highConfidenceThreshold } = policy;
  let bestMatch: {
    context: DomainResolutionContext;
    alias: string;
    confidence: number;
    score: number;
    priority: number;
  } | null = null;
  // Track domains that matched with high confidence for ambiguity detection.
  // These are surfaced to callers so the reject/prompt/pick decision can be
  // made by whichever layer orchestrates the intent, not just here.
  const highConfidenceMatches: IntentCandidate[] = [];

  for (const context of contexts) {
    const serviceMatch = findBestAliasMatch(intent, Object.keys(context.serviceAliases));
    const specMatch = serviceMatch ? null : findBestSpecPatternMatch(intent, context.catalogueText);
    const candidate = serviceMatch || specMatch;

    if (!candidate) {
      continue;
    }

    const domainPriority = getDomainPriority(context.defaults, logger, requestId);

    // Track high-confidence matches for ambiguity detection.
    // Only a direct serviceTypes alias hit (serviceMatch) counts here — the
    // spec-catalogue Query Patterns fallback (specMatch) is a coarser signal
    // meant to identify *which spec* once a domain is already established,
    // not to independently assert that this domain is confidently present.
    // Weighting it equally let a bare, generic Query Pattern token (e.g. "5G"
    // in a mobile-connectivity spec row) make an unrelated domain look like a
    // competing match whenever that token appeared anywhere in the intent.
    if (serviceMatch && candidate.confidence >= highConfidenceThreshold) {
      // Prefer the alias's own canonical service type over the domain's
      // `defaults.serviceType` (from parseDefaultsFromConfig's KB-text regex
      // scan). serviceMatch already proves candidate.alias exists in
      // context.serviceAliases (an alias → canonical-type map built once
      // from the full serviceTypes JSON at initializeFromKB time — no
      // additional KB retrieval involved), so this is always available and
      // authoritative whenever we get here. defaults.serviceType, by
      // contrast, depends on the KB search separately having retrieved the
      // specific chunk containing the domain's "defaults" JSON block —
      // confirmed live to sometimes miss it (an approximate top-K semantic
      // search boundary case, KB_UNAVAILABLE-adjacent, not a code bug), which
      // produced candidates with serviceType: '' and broken guidance text
      // like "matches multiple services (, load-balancing)".
      const canonicalServiceType = context.serviceAliases[candidate.alias] || context.defaults.serviceType;
      highConfidenceMatches.push({
        domainKey: context.domainKey,
        serviceType: canonicalServiceType,
        matchedAlias: candidate.alias,
        confidence: candidate.confidence,
      });
    }

    if (
      !bestMatch ||
      candidate.confidence > bestMatch.confidence ||
      // Same confidence: prefer higher-criticality domain (surgical > LB > RAN)
      (candidate.confidence === bestMatch.confidence && domainPriority > bestMatch.priority) ||
      // Same confidence + priority: prefer earlier position in intent
      (candidate.confidence === bestMatch.confidence && domainPriority === bestMatch.priority && candidate.score > bestMatch.score)
    ) {
      bestMatch = {
        context,
        alias: candidate.alias,
        confidence: candidate.confidence,
        score: candidate.score,
        priority: domainPriority,
      };
    }
  }

  if (!bestMatch) {
    return null;
  }

  // When multiple domains match with high confidence, signal ambiguity. II MS
  // cannot determine what the user intended from a structured request — only
  // NLP has the raw NLP context. Default behaviour is to refine; the candidate
  // set is returned so a caller may apply its own policy instead.
  const isAmbiguous = highConfidenceMatches.length > 1;

  return {
    context: bestMatch.context,
    alias: bestMatch.alias,
    confidence: bestMatch.confidence,
    ambiguous: isAmbiguous || undefined,
    candidates: highConfidenceMatches,
  };
}

/**
 * KB-driven replacement for the old inferLocationSemantics (PRD #60): looks
 * up the resolved locationId's Type/Geographic Scope directly from
 * location-registry.md's own Metadata (locationTypesById/
 * locationGeoScopesById — see parseLocationTypesFromKB/
 * parseLocationGeographicScopeFromKB), falling back to the resolved
 * domain's own resolution-config.md defaults only when the locationId isn't
 * found in the KB maps at all (e.g. an unverified/raw-phrase location that
 * never matched a KB entry). The old ID-substring guessing
 * ('-HOSP-'/'-DC-'/'-REG-') is gone entirely — it hardcoded
 * geographicScope:'regional' for regions, which never actually matched real
 * KB data (every real Region entry says 'metro').
 */
function deriveLocationSemantics(
  locationId: string,
  locationTypesById: Record<string, string>,
  locationGeoScopesById: Record<string, string>,
  fallbackDefaults: ResolutionDefaults
): Pick<ResolutionDefaults, 'locationType' | 'geographicScope'> {
  return {
    locationType: locationTypesById[locationId] ?? fallbackDefaults.locationType,
    geographicScope: locationGeoScopesById[locationId] ?? fallbackDefaults.geographicScope,
  };
}



/**
 * Extract the location noun phrase from natural language.
 * "create surgical slice in western Sydney" → "western Sydney"
 * "surgical slice at Brisbane Hospital" → "Brisbane Hospital"
 * "Sydney Hospital surgical slice" → "Sydney Hospital"
 * "create surgical slice" → null
 */
function extractLocationPhrase(intent: string): string | null {
  const stopWords = new Set(['with', 'and', 'for', 'latency', 'availability', 'redundant', 'critical', 'high', 'using', 'via', 'below', 'above']);
  // Locative prepositions that introduce a place phrase. "for" is intentionally
  // NOT here — it is overwhelmingly non-locative in these intents ("for 99.99%
  // availability", "load balancer for RAN energy") and is a stopWord instead;
  // "Sydney Hospital"-style locations are still caught by Patterns 2 and 3.
  const prepositions = ['in', 'at', 'near', 'on'];

  // Pattern 1: extract words after a location preposition until a stop word or end
  const words = intent.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    if (prepositions.includes(words[i].toLowerCase()) && i + 1 < words.length) {
      const phrase: string[] = [];
      for (let j = i + 1; j < words.length; j++) {
        const w = words[j].replace(/[,.;!?]$/, '');
        if (stopWords.has(w.toLowerCase())) break;
        if (/^\d/.test(w)) break; // starts with digit
        phrase.push(w);
      }
      if (phrase.length > 0) return phrase.join(' ');
    }
  }

  // Pattern 2: "<Location> Hospital/Site/Campus"
  for (let i = 0; i < words.length - 1; i++) {
    if (/^(Hospital|hospital|Site|site|Campus|campus)$/.test(words[i + 1])) {
      const phrase: string[] = [];
      for (let j = i; j >= 0; j--) {
        const w = words[j].replace(/[,.;!?]$/, '');
        if (stopWords.has(w.toLowerCase()) || /^\d/.test(w)) break;
        phrase.unshift(w);
      }
      if (phrase.length > 0) return phrase.join(' ');
    }
  }

  // Pattern 3: capitalized word(s) that look like a place name
  const capitalWords: string[] = [];
  for (const w of words) {
    // Gold/Platinum/Silver/Bronze added (cross-agent review CR-006,
    // 2026-07-28) — "critical-gold" is a real KB service class, and a bare
    // "create Gold load balancer Sydney" (no preposition, no Hospital/Site/
    // Campus suffix) fell through to this pattern with "Gold" mistaken for a
    // speculative location, short-circuiting before "Sydney" was reached.
    if (/^[A-Z][a-z]+$/.test(w) && !/^(Create|Provision|Deploy|Make|Draft|Save|Do|Surgical|Critical|High|Standard|Premium|Gold|Platinum|Silver|Bronze|Redundant|Latency|Availability)$/.test(w)) {
      capitalWords.push(w);
    } else if (capitalWords.length > 0) {
      break;
    }
  }
  if (capitalWords.length > 0) return capitalWords.join(' ');

  return null;
}

// ── IntentSpecification Authoring (id-ms, createSpecification) ──────────────

const SPEC_KEY_PATTERN = /spec\s*key\s+([a-z0-9-]+)/i;
const SPEC_NAME_PATTERN = /(?:name(?:d)?|called)\s+["“]([^"”]+)["”]/i;
const SPEC_DESCRIPTION_PATTERN = /description\s+["“]([^"”]+)["”]/i;

/**
 * Build a POST /intentSpecification DRAFT-creation result. Shares domain
 * resolution (KB search, ambiguity/collision checks) with the Intent path
 * above; only body construction diverges — no location/targets/constraints
 * apply to authoring a spec. See spec-body-builder.ts and
 * .taskmaster/docs/spec-creation-nlp-prd.txt.
 */
function buildSpecCreationResult(
  intent: string,
  operation: OperationClassification,
  nlAlias: string | null,
  selectedContext: DomainResolutionContext | null,
  allChunks: KnowledgeSearchResultItem[],
  aliasCollisionWarnings: ResolutionError[]
): IntentResolutionResult {
  const resolver = selectedContext?.resolver || new MultiDomainResolver();
  if (!selectedContext) {
    resolver.initializeFromKB(joinChunksInDocumentOrder(allChunks), catalogueTextOf(allChunks));
  }

  const { serviceType } = resolver.resolve(nlAlias);
  const domainKey = serviceType || (nlAlias ? nlAlias.toLowerCase().replace(/\s+/g, '-') : '');
  if (!domainKey) {
    return {
      resolved: false, refinementNeeded: true, operation,
      errors: [{ code: 'VALIDATION_FAILED', reason: 'DOMAIN_NOT_PROVIDED', message: 'Cannot determine which service this specification is for. Please specify the service type, e.g. "create an intent specification for surgical slice".', httpStatus: 422 }],
    };
  }

  const specTemplate = resolver.resolveSpecAuthoringTemplate(nlAlias);
  if (!specTemplate) {
    return {
      resolved: false, refinementNeeded: true, operation,
      errors: [{ code: 'SPEC_NOT_FOUND', reason: 'SPEC_TEMPLATE_NOT_FOUND', message: `No spec authoring template found for "${domainKey}" in the knowledge base.`, httpStatus: 404 }],
    };
  }

  const specKeyMatch = intent.match(SPEC_KEY_PATTERN);
  const nameMatch = intent.match(SPEC_NAME_PATTERN);
  const descriptionMatch = intent.match(SPEC_DESCRIPTION_PATTERN);

  const requestBody = buildSpecificationRequestBody({
    domainKey,
    specTemplate,
    nlpExtractedFields: {
      ...(specKeyMatch ? { specKey: specKeyMatch[1] } : {}),
      ...(nameMatch ? { name: nameMatch[1] } : {}),
      ...(descriptionMatch ? { description: descriptionMatch[1] } : {}),
    },
  });

  return {
    resolved: true,
    confidence: operation.confidence,
    operation,
    requestBody,
    ...(aliasCollisionWarnings.length ? { warnings: aliasCollisionWarnings } : {}),
  };
}

export async function intentRegexResolution(
  intent: string,
  submit: boolean | undefined,
  logger: Logger,
  requestId: string,
  policy: AmbiguityPolicy = getAmbiguityPolicy(),
  // Optional out-parameter: when a domain resolves, its own KB-declared
  // preferredAccessTechnology aliases are written to `.current` so the
  // caller (mergeAIandRegexResults, via doIntentResolution) can validate
  // AI's preference against the same domain regex resolved — this function
  // doesn't return domainContext directly to avoid changing its return
  // shape at every one of its many early-return failure paths, none of
  // which have a domain to report anyway.
  accessTechAliasesRef?: { current?: Record<string, string> },
  // Same pattern (PRD #60): lets mergeAIandRegexResults apply the same
  // KB-driven locationType/geographicScope correction regardless of which
  // path produced the final result, not just the branch where regex's
  // locationId already wins outright.
  locationSemanticsRef?: { current?: LocationSemanticsContext },
  // Same pattern again — mirrors accessTechAliasesRef exactly, so
  // reconcilePreferencesFromRegex can apply the same text-based
  // preferredAccessTechnologyExclusions check regardless of which path
  // (AI or regex) produced the candidate value being reconciled.
  accessTechExclusionsRef?: { current?: string[] },
  // Same pattern once more (OpenSpec change hold-spec-identity-outside-catalogue, issue #407, design D2): the specification
  // catalogue rows this pass parsed, the union over EVERY domain context, so the handler can check that the AI's specification
  // identity is one catalogue row. Like the three above it is set on every exit after the parse, the ambiguity return
  // included; unlike them it is the union over every domain context and never depends on the selected domain (which is null
  // when no domain matches). Left unset on an exit with no parse: no knowledge base chunk at all, or an exit before the search.
  // `domains` is the same rows grouped by domain, each with its service types (OpenSpec change
  // hold-service-type-outside-spec-domain, issue #430, design D3): written at the same site, so set and unset with `current`.
  specCatalogueRef?: { current?: readonly Specification[]; domains?: readonly SpecDomain[] }
): Promise<IntentResolutionResult> {
  logger.info('Using regex fallback resolution', { requestId });

  if (!intent || typeof intent !== 'string') {
    return buildRefinementResult(undefined, MISSING_INTENT_GUIDANCE);
  }

  // ── Operation Classification (always classify, even on resolution failure) ────
  // This is part of syntactic understanding and happens independently of whether
  // we can resolve entities from the KB. Out-of-scope operations (reads, deletes)
  // are detected and flagged so they don't flow through to dispatch.
  const operation = classifyOperation(intent);

  if (intent.trim().length < 5) {
    return { ...buildRefinementResult(undefined,
      'Your intent is too brief to resolve. Please specify at minimum: what service you need (e.g., "surgical slice"), where (e.g., "Sydney Hospital"), and any targets (e.g., "99.99% availability").'),
      operation,
    };
  }

  // ── A request no operation performs (issue #343) ──────────────────────
  // A delete that names a report or a specification: there is nothing to resolve and nothing to dispatch. The classifier's
  // reason says what was asked and is the guidance, so the caller is asked to rephrase instead of being sent through the
  // knowledge-base pipeline below, whose service and location questions do not apply. refinementNeeded keeps the M4 block's
  // generic OPERATION_UNDETERMINED guidance ("specify an explicit action") from replacing it: the caller did name one.
  if (isUnsupportedRequest(operation)) {
    return { ...buildRefinementResult(undefined, operation.confidenceReason ?? ''), operation };
  }

  // ── IntentSpecification draft activation (id-ms, authorSpecDraft) ──────
  // Activation is a fixed, domain-independent body (spec-body-builder.ts) —
  // unlike createSpecification below, it needs no KB search or domain
  // resolution at all, so this branches out before any of that runs.
  // Whether a draft id was actually extracted (operation.target.draftId)
  // is NOT checked here — handleResolveIntentTool's M4 renegotiation gate
  // is the single place that decides "not enough info to dispatch" for
  // this operation, the same way it already does for submitExistingDraft.
  if (operation.operation === 'authorSpecDraft') {
    return {
      resolved: true,
      confidence: operation.confidence,
      operation,
      requestBody: buildSpecActivationBody(),
    };
  }

  // ── Read/destructive operations (getIntent, listIntents, deleteIntent) ──
  // These carry only an explicit target id (already extracted by
  // classifyOperation above) — they build no create-body at all, so running
  // them through the KB-search/location-gate pipeline below (meant only for
  // createIntent/submitExistingDraft bodies) is both unnecessary and wrong: a
  // pure read like "check the status of intent <uuid>" was otherwise rejected
  // with a spurious LOCATION_NOT_PROVIDED error. Mirrors the dispatch gate's
  // own documented assumption (handleResolveIntentTool's M4 renegotiation
  // comment) that read/destructive operations never go through this pipeline.
  //
  // Guarded to genuinely read/destructive-*shaped* NLP only (bugfix 2026-07-27):
  // classifyOperation's READ_VERB regex matches generic phrasing like
  // "what is X" for ANY X, not just requests about this system's own
  // resources — an unconditional bypass here let nonsense ("what is the
  // weather in London today") resolve as a confident getIntent with no
  // signal check at all, since it skipped straight past the confidence-floor
  // gate below that would otherwise catch it. A getIntent/deleteIntent with
  // an explicit target id (the original bug's own motivating case) needs no
  // such check — the id alone is a strong, unambiguous signal. 'listIntents'
  // is only ever produced when PLURAL_OR_ALL matched a real domain-plural
  // noun (see classifyOperation), so it's an equally strong signal. A bare
  // 'getIntent'/'deleteIntent' with neither is too weak to trust blindly —
  // fall through to the same confidence-floor check every other intent gets
  // (harmless either way: getIntent/deleteIntent always requiresTarget, so
  // the M4 TARGET_ID_REQUIRED gate blocks dispatch downstream regardless of
  // what `resolved` ends up being here).
  if (operation.operationClass === 'destructive') {
    return { resolved: true, confidence: operation.confidence, operation };
  }
  if (operation.operationClass === 'read') {
    // Any id the dispatcher reads (targetIdOf), so a report read that names only its report id (target.id, issue #328) is asked
    // for its intent id by the M4 renegotiation instead of going through the knowledge-base pipeline.
    const hasTargetId = !!targetIdOf(operation.target);
    if (hasTargetId || operation.operation === 'listIntents') {
      return { resolved: true, confidence: operation.confidence, operation };
    }
  }

  const locationPhrase = extractLocationPhrase(intent);

  // ── KB search: config + spec catalogue ────────────────────────────────
  // Both use fixed queries — spec is service-dependent, not location-dependent.
  // Intent text in queries can poison semantic search for unknown locations.
  // Include the intent text in each query so the semantic search biases toward
  // the domain that is actually relevant (e.g. RAN energy chunks score higher
  // than surgical-slice chunks when the intent mentions "RAN energy").
  //
  // Limit raised 12 -> 40 (2026-07-18): with scoreThreshold:0 (manage-
  // knowledge.ts's searchKnowledgeBase never filters by score, only
  // truncates at `limit`), 12 sat right at the edge of the ~10 core files
  // (5 domains x {resolution-config.md, spec-identity-catalogue.md}) these
  // per-domain searches need full coverage of. Confirmed live: "...load
  // balancer... with 5G access" — 5G is a core identifying term for the
  // *mobile-connectivity* domain, not just an accessTechnology value inside
  // load-balancer's own config — intermittently outranked load-balancer's
  // spec-identity-catalogue.md chunk out of the top 12, so
  // buildDomainContexts never saw it and spec resolution failed with
  // SPEC_NOT_FOUND even though domain/operation classification succeeded.
  // Reproduced empirically: 2 of 5 identical requests hit exactly this
  // (same requestId pattern: regexReasons SPEC_NOT_FOUND). 40 comfortably
  // covers all current domains' files with real headroom; revisit if/when
  // "domain expansion" (roadmap) grows the KB enough to make even this
  // limit tight again — the durable fix would be domain-scoped retrieval
  // (search each candidate domain's own files directly, e.g. via uriFilter)
  // instead of one shared top-K across every domain at once.
  const [configResult, specResult, serviceTypesResult, locationResult] = await Promise.all([
    searchKnowledgeBase({ query: `resolution-config entityAliases defaults fieldPatterns ${intent}`, limit: 40 }),
    searchKnowledgeBase({ query: `spec identity catalogue intentSpecification specKey iri ${intent}`, limit: 40 }),
    searchKnowledgeBase({ query: `serviceTypes aliases ${intent}`, limit: 40 }),
    locationPhrase
      ? searchKnowledgeBase({ query: `locations entityAliases ${locationPhrase}`, limit: 40 })
      : Promise.resolve({ success: true, chunks: [], totalMatches: 0 }),
  ]);

  const allChunks = [
    ...(configResult.chunks || []),
    ...(specResult.chunks || []),
    ...(serviceTypesResult.chunks || []),
    ...(locationResult.chunks || []),
  ];
  if (!allChunks.length) {
    return { resolved: false, operation, errors: [{ code: 'VALIDATION_FAILED', reason: 'KB_UNAVAILABLE', message: 'Knowledge base returned no results.', httpStatus: 503 }] };
  }

  const allText = joinChunksInDocumentOrder(allChunks);
  const domainContexts = buildDomainContexts(allChunks);
  // Every domain's rows (design D2): a mixed-row triple spans domains, and a correct row of a domain other than the selected one
  // must match (selection reads only the service words and the specification patterns of the intent, so it picks a best match on
  // the ambiguity return too, and runs before the location check). The deterministic path's own parse, never the AI's text.
  if (specCatalogueRef) specCatalogueRef.current = domainContexts.flatMap((context) => context.resolver.getSpecifications());
  if (specCatalogueRef) specCatalogueRef.domains = specDomainsOf(domainContexts);
  const domainMatch = selectDomainContext(intent, domainContexts, policy, logger, requestId);
  const selectedContext = domainMatch?.context || null;
  if (accessTechAliasesRef) accessTechAliasesRef.current = selectedContext?.accessTechAliases;
  if (accessTechExclusionsRef) accessTechExclusionsRef.current = selectedContext?.accessTechExclusions;
  if (locationSemanticsRef) {
    locationSemanticsRef.current = selectedContext
      ? {
          locationTypesById: selectedContext.locationTypesById,
          locationGeoScopesById: selectedContext.locationGeoScopesById,
          defaults: selectedContext.defaults,
        }
      : undefined;
  }

  // ── KB hygiene: alias-disjointness ────────────────────────────────────
  // The same alias claimed by more than one domain is a configuration smell:
  // it forces every intent using that alias into the ambiguous path. Surfaced
  // as a non-fatal warning (the resolution still proceeds for unambiguous
  // intents). The detector is reusable and can also run at ingest time.
  // Two independent sources are checked: serviceTypes aliases and the spec
  // catalogue's Query Patterns (a separate KB data source, not covered by the
  // former).
  const aliasCollisionWarnings = [
    ...detectAliasCollisions(domainContexts).map((c) => aliasCollisionToWarning(c)),
    ...detectSpecPatternCollisions(domainContexts).map((c) => specPatternCollisionToWarning(c)),
  ];

  // ── Ambiguity check ───────────────────────────────────────────────────
  // Multiple domains matched with high confidence. Default: refine rather than
  // guess (II MS cannot recover intent from a structured request). The full
  // candidate set is returned so a caller can apply its own policy instead.
  if (domainMatch?.ambiguous) {
    const candidates = domainMatch.candidates;
    const serviceList = candidates.map((c) => c.serviceType).join(', ');
    return { ...buildRefinementResult(
      undefined,
      `Your intent matches multiple services (${serviceList}). ` +
      'Please specify which one you need.',
      {
        ambiguous: true,
        candidates,
        ...(aliasCollisionWarnings.length ? { warnings: aliasCollisionWarnings } : {}),
      }
    ), operation };
  }

  // ── IntentSpecification authoring (id-ms) ──────────────────────────────
  // A createSpecification intent has no location/targets/constraints — it
  // authors a NEW spec, it doesn't cite one from an Intent. Branch here
  // (domain resolution just above is shared; only body construction
  // diverges) so it never reaches the location gate below, which is
  // meaningless for spec authoring.
  if (operation.operation === 'createSpecification') {
    return buildSpecCreationResult(intent, operation, domainMatch?.alias || null, selectedContext, allChunks, aliasCollisionWarnings);
  }

  // ── Location from KB aliases ──────────────────────────────────────────
  const locationAliases = selectedContext?.locationAliases || parseLocationAliasesFromKB(allText);
  // ── Extract location phrase from NLP, then match against KB ──────────
  // Extract what comes after "in/at/near/on" or before "hospital/site/campus"
  let locationId = '';
  let locationMatched = false;
  let locationMatchQuality = 0;
  let locationStatus: LocationGroundingStatus = 'absent';

  if (locationPhrase) {
    // Only exact match against KB aliases — no substring fallback.
    // "western sydney" ≠ "sydney"
    const phraseLower = locationPhrase.toLowerCase();
    for (const [alias, id] of Object.entries(locationAliases)) {
      if (alias === phraseLower) {
        locationId = id; locationMatched = true; locationMatchQuality = 1.0; locationStatus = 'grounded';

        // Domain-aware disambiguation (PRD #58): a bare city alias (e.g.
        // "melbourne") can be declared on more than one location Type
        // (Hospital, Region, ...); the flat map above only ever picks one,
        // regardless of domain. If this alias is in the ambiguous group AND
        // the resolved domain has declared a defaultLocationType that
        // matches one of the candidates, use that instead. Otherwise fall
        // through to the flat map's value above, unchanged — fail-safe, not
        // a crash, for domains that haven't declared a default or whose
        // default doesn't apply to this alias's candidates.
        const ambiguousGroup = selectedContext?.ambiguousLocationAliases?.[phraseLower];
        const preferredType = selectedContext?.defaultLocationType;
        const disambiguatedId = ambiguousGroup && preferredType ? ambiguousGroup[preferredType] : undefined;
        if (disambiguatedId) {
          locationId = disambiguatedId;
        }

        break;
      }
    }
  }

  if (!locationMatched && !locationPhrase) {
    // Only block if NO location at all — unknown locations flow through to II MS
    return { resolved: false, refinementNeeded: true, operation, errors: [{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'No location was provided. Please specify where the service is needed (e.g., "in Sydney", "at Brisbane Hospital").', httpStatus: 422 }] };
  }

  if (!locationMatched && locationPhrase) {
    // Location extracted but not in KB aliases — preserve phrase text, II MS validates.
    // Confidence 0.85 because the phrase WAS extracted; verification is II MS's job.
    locationId = locationPhrase;
    locationMatchQuality = 0.85;
    locationStatus = 'unverified';
  }

  // ── Defaults from resolution-config ───────────────────────────────────
  const defaults = selectedContext?.defaults || parseDefaultsFromConfig(allText);
  // Carry KB-hygiene warnings through to the resolved result as well, so a
  // misconfigured catalogue is visible even when this particular intent happens
  // to resolve unambiguously.
  const warnings: ResolutionError[] = [...aliasCollisionWarnings];

  // ── Service type and spec resolution via MultiDomainResolver ──────────
  const resolver = selectedContext?.resolver || new MultiDomainResolver();
  if (!selectedContext) {
    resolver.initializeFromKB(allText, catalogueTextOf(allChunks));
  }
  const nlAlias = domainMatch?.alias || null;
  const domainSelectionConfidence = domainMatch?.confidence || 0;

  // Resolve service type and spec via registry
  const { serviceType: resolvedServiceType, spec, confidence: specConfidence } = resolver.resolve(nlAlias);

  const serviceType = resolvedServiceType || defaults.serviceType || '';
  const specId = spec?.specId || '';
  const specKey = spec?.specKey || '';
  const iri = spec?.iri || '';
  const specMatchQuality = specConfidence;

  // Service type entity confidence: separate from domain-selection confidence.
  // When domain is selected via spec match (0.95 due to -0.05 penalty), but the
  // service type IS resolved (via registry or defaults), treat as full confidence.
  // The -0.05 penalty is for cross-domain tiebreaking, not an uncertainty measure.
  const serviceMatchQuality = resolvedServiceType
    ? domainSelectionConfidence
    : (defaults.serviceType ? Math.min(1.0, domainSelectionConfidence + 0.05) : 0.0);

  // If no spec found via resolver, fail
  if (!specId) {
    return { resolved: false, refinementNeeded: true, operation, errors: [{ code: 'VALIDATION_FAILED', reason: 'SPEC_NOT_FOUND', message: 'No active IntentSpecification could be found matching the requested service context.', httpStatus: 422 }] };
  }

  if (!serviceType) {
    return { ...buildRefinementResult(undefined, 'Could not determine the requested service type. Please specify the service you need, for example "surgical slice", "load balancer", or "RAN energy".'), operation };
  }

  // ── Service class from NLP or config default (PRD #62: KB-driven, not
  // hardcoded — the old regex listed "silver"/"bronze" which appear nowhere
  // in real KB data, and missed "critical-iot", which does) ─────────────
  let serviceClass = '';
  const knownServiceClasses = selectedContext?.knownServiceClasses || parseServiceClassesFromKB(allText);
  if (knownServiceClasses.size > 0) {
    // Hyphens become a flexible [\s-]* separator so "critical gold" (space,
    // as a user might type it) still matches the KB's "critical-gold".
    const classPattern = Array.from(knownServiceClasses)
      .map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[\\s-]*'))
      .join('|');
    const classMatch = intent.match(new RegExp(`\\b(${classPattern})\\b`, 'i'));
    if (classMatch) serviceClass = classMatch[1].toLowerCase().replace(/\s+/g, '-');
  }
  if (!serviceClass) serviceClass = defaults.serviceClass;

  // ── Targets: NLP overrides, config defaults for rest ───────────────────
  const latencyMatch = intent.match(/(\d+)\s*ms/);
  const availabilityMatch = intent.match(
    /\bavailability\b\s*(?:>=|>|at least|minimum of)?\s*(\d+(?:\.\d+)?)\s*%?|(\d+(?:\.\d+)?)\s*%\s*availability\b/i
  );
  const jitterMatch = intent.match(/(\d+(?:\.\d+)?)\s*ms\s*jitter/);
  const packetLossMatch = intent.match(/(\d+(?:\.\d+)?)\s*%\s*packet\s*loss/);
  const fourNines = /\bfour\s*nines\b/i.test(intent);
  const fiveNines = /\bfive\s*nines\b/i.test(intent);
  const availabilityValue = availabilityMatch ? parseFloat(availabilityMatch[1] || availabilityMatch[2]) : defaults.minAvailabilityPercent;

  const targets: Record<string, number> = {
    maxLatencyMs: latencyMatch ? parseInt(latencyMatch[1]) : defaults.maxLatencyMs,
    maxJitterMs: jitterMatch ? parseFloat(jitterMatch[1]) : defaults.maxJitterMs,
    maxPacketLossPercent: packetLossMatch ? parseFloat(packetLossMatch[1]) : defaults.maxPacketLossPercent,
    minAvailabilityPercent: fiveNines ? 99.999 : fourNines ? 99.99 : availabilityValue,
  };

  // Qualitative target language ("high availability", "low latency", ...)
  // matches none of the numeric regexes above and silently falls through to
  // the domain's default — which is only actually "high" for some domains
  // (e.g. load-balancer/surgical-slice default to premium tier already; but
  // fixed/mobile-connectivity and ran-energy default to standard tier, so
  // "high availability" phrasing there would silently resolve to the
  // standard default with no signal that the qualifier was never parsed).
  // Also re-run at merge time (mergeAIandRegexResultsInner) against AI's
  // final targets — when AI succeeds it's authoritative and this regex-only
  // result is discarded, so a warning attached only here would be silently
  // lost for the common (AI-succeeds) case.
  warnings.push(...generateTargetQualifierWarnings(intent, targets));

  // ── Priority/redundancy/prefTech: NLP or config default (PRD #62:
  // KB-driven, not hardcoded — the old chain/regex missed real,
  // KB-declared phrases like "low"/"urgent" priority and "failover"/"dual
  // SIM"/"fault tolerance" redundancy) ───────────────────────────────────
  let priority = defaults.priority;
  {
    // "premium" appears in some domains' Priority Field Patterns bullet but
    // is never a real defaults.priority value anywhere (it's a serviceClass
    // value) — almost certainly a KB copy-paste artifact, not a genuine
    // priority. Excluded here rather than treated as valid.
    const priorityPhrases = (selectedContext?.priorityPhrases || parseFieldPatternPhrasesFromKB(allText, 'Priority'))
      .filter((phrase) => phrase !== 'premium');
    // Earliest match in the intent TEXT wins, not KB declaration order —
    // some domains list phrases in an order that would otherwise produce an
    // arbitrary precedence (e.g. fixed-connectivity lists "standard" before
    // "critical"), which has nothing to do with which one the user actually
    // meant to emphasize.
    let earliestIndex = Infinity;
    for (const phrase of priorityPhrases) {
      const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(`\\b${escaped}\\b`, 'i').exec(intent);
      if (match && match.index < earliestIndex) {
        earliestIndex = match.index;
        priority = phrase;
      }
    }
  }

  let redundancy = defaults.redundancyRequired;
  {
    const redundancyPhrases = selectedContext?.redundancyPhrases || parseFieldPatternPhrasesFromKB(allText, 'Redundancy');
    if (redundancyPhrases.some((phrase) => new RegExp(`\\b${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(intent))) {
      redundancy = true;
    }
  }

  // preferredAccessTechnology is a strict downstream enum, but the valid
  // values differ per domain (additionalProperties: false on each domain's
  // own schema) — normalize recognized synonyms to this domain's exact enum
  // value via the resolved domain's own KB-declared accessTechAliases;
  // anything else is omitted rather than passed through verbatim, since an
  // unrecognized string would fail downstream schema validation.
  const prefTech = extractAccessTechnology(intent, selectedContext?.accessTechAliases, selectedContext?.accessTechExclusions);

  // ── Confidence ────────────────────────────────────────────────────────
  const entityConfidence: EntityConfidence = {
    location: locationPhrase ? locationMatchQuality : 0.0,
    serviceType: serviceType ? serviceMatchQuality : 0.0,
    spec: specMatchQuality,
    locationStatus: locationPhrase ? locationStatus : 'absent',
  };
  const overallConfidence = Math.min(entityConfidence.location, entityConfidence.serviceType, entityConfidence.spec);
  const MIN_OVERALL_CONFIDENCE = 0.3;

  // Hard reject when all confidence dimensions are weak, even if a location
  // phrase was extracted. "weather in London" is not a valid intent even
  // though "London" is a valid location — the service type and spec are noise.
  if (overallConfidence < MIN_OVERALL_CONFIDENCE) {
    return { resolved: false, refinementNeeded: true, confidence: overallConfidence, entityConfidence, operation, errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: `Resolution confidence is ${(overallConfidence * 100).toFixed(0)}% — below the minimum of ${(MIN_OVERALL_CONFIDENCE * 100).toFixed(0)}%. Please rephrase with a clear service type, location, and targets.`, httpStatus: 422 }] };
  }

  // Allow moderately lower confidence if location phrase was extracted (even
  // if not in KB aliases). Unknown locations flow through to II MS for
  // validation. Only hard-block if location confidence is 0 (no phrase).
  if (overallConfidence < 0.95 && entityConfidence.locationStatus === 'absent') {
    return { resolved: false, refinementNeeded: true, confidence: overallConfidence, entityConfidence, operation, errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: `Resolution confidence is ${(overallConfidence * 100).toFixed(0)}% — below the 95% threshold.`, httpStatus: 422 }] };
  }

  // ── Draft detection ───────────────────────────────────────────────────
  // Precedence: an explicit `submit` overrides NLP inference in both directions;
  // when omitted, infer from NLP draft keywords (draft → false, else true).
  const nlpRequestsDraft = nlRequestsDraft(intent);
  const effectiveSubmit = submit !== undefined ? submit : !nlpRequestsDraft;
  // Surface (don't hide) the case where an explicit submit contradicts the NLP. The same builder is used
  // by handleResolveIntentTool's applySubmitOverrideWarning, which covers the paths this one does not reach.
  const submitOverride = buildSubmitOverrideWarning(intent, submit);
  if (submitOverride) warnings.push(submitOverride);

  // ── Location display names ────────────────────────────────────────────
  const locationNames: Record<string, string> = {};
  for (const [alias, id] of Object.entries(locationAliases)) {
    if (!locationNames[id] || alias.length > locationNames[id].length) {
      locationNames[id] = alias.charAt(0).toUpperCase() + alias.slice(1);
    }
  }
  const displayLocation = locationNames[locationId] || locationId;
  const locationSemantics = deriveLocationSemantics(
    locationId,
    selectedContext?.locationTypesById || parseLocationTypesFromKB(allText),
    selectedContext?.locationGeoScopesById || parseLocationGeographicScopeFromKB(allText),
    defaults
  );

  // ── Construct ─────────────────────────────────────────────────────────
  const requestBody: Record<string, unknown> = {
    name: `${displayLocation} ${serviceType || 'Service'} Intent`,
    humanExpression: intent,
    submit: effectiveSubmit,
    intentSpecification: { id: specId, specKey },
    expression: {
      '@type': 'JsonLdExpression',
      '@baseType': 'Expression',
      iri,
      expressionValue: {
        context: {
          targets,
          constraints: {
            location: {
              locationId: locationId || '',
              locationType: locationSemantics.locationType,
              geographicScope: locationSemantics.geographicScope,
            },
            serviceType: serviceType || '',
            serviceClass,
            priority,
            redundancyRequired: redundancy,
          },
          ...(prefTech ? { preferences: { preferredAccessTechnology: prefTech } } : {}),
        },
      },
    },
    priority,
    '@type': 'Intent',
    '@baseType': 'Entity',
  };

  return {
    resolved: true,
    confidence: overallConfidence,
    entityConfidence,
    ...(nlpRequestsDraft ? { draftDetectedInNLP: true } : {}),
    operation,
    requestBody,
    specification: { specId, specKey, expressionIri: iri, ...(spec?.activeVersion ? { activeVersion: spec.activeVersion } : {}) },
    constraints: { locationId: locationId || '', serviceType: serviceType || '', serviceClass, priority, redundancyRequired: redundancy },
    targets,
    ...(warnings.length ? { warnings } : {}),
  };
}

// ── Post-Resolution Location Gate ────────────────────────────────────────────

/**
 * If the AI path returned CONFIDENCE_TOO_LOW because of location, re-run
 * extraction in the fallback. The regex extraction may succeed where the
 * AI failed to find/use a location phrase. If a phrase IS extracted but
 * not in KB aliases, let it flow through to II MS.
 *
 * A re-run that resolves is not returned as it is: it is the deterministic half of a pair whose AI
 * half is `result`, so the pair goes through mergeAIandRegexResults and the caller gets what a
 * normal both-paths flow gives for it (OpenSpec change location-gate-rescue-keeps-merge-warnings):
 * AI_PATH_FAILED, LOCATION_NOT_GROUNDED for a location the knowledge base did not ground, and the
 * merge's other post-processing. Without that, a rescued ungrounded location was dispatch-ready.
 * `submit` is the caller's argument, never the AI's `requestBody.submit`. A re-run that does not
 * resolve is returned as it is: it is a specific deterministic finding, and the AI's
 * CONFIDENCE_TOO_LOW is what the gate has just second-guessed.
 */
async function applyLocationGate(
  result: IntentResolutionResult,
  intent: string,
  submit: boolean | undefined,
  logger: Logger,
  requestId: string
): Promise<IntentResolutionResult> {
  // Only intervene if the AI rejected due to confidence and location is 0
  if (result.resolved) return result;
  if (!result.errors?.some(e => e.reason === 'CONFIDENCE_TOO_LOW')) return result;
  // Deliberately numeric, not `entityConfidence?.locationStatus === 'absent'`.
  // This gate only fires when BOTH AI and regex failed to resolve and
  // mergeAIandRegexResults returned AI's raw, unreconciled failure object as-is
  // (reconcileLocationFromRegex never ran) — so `result.entityConfidence` here
  // is AI's own self-reported data, which never carries `locationStatus`
  // (only regex's KB-alias lookup ever sets that field). Swapping this to the
  // enum would make `undefined !== 'absent'` always true, permanently
  // disabling the rescue path below.
  if (result.entityConfidence?.location !== 0) return result;

  const phrase = extractLocationPhrase(intent);
  if (!phrase) return result; // genuinely no location

  logger.info('Post-resolution location gate: found unverified location phrase, flowing through', { requestId, phrase });

  // Re-run fallback — it will flow the unknown location through
  const rerun = await intentRegexResolution(intent, submit, logger, requestId);
  if (!rerun.resolved) return rerun;
  // The merge reads the AI-side reconciliation inputs (alias maps, location semantics) only when both
  // sides resolved, which this pair never is, so none is passed.
  return mergeAIandRegexResults(result, rerun, logger, requestId, undefined, undefined, intent);
}

// ── Audit Trail (PRD #40) ────────────────────────────────────────────────────

/** Maps an IntentResolutionResult (success or the INTERNAL_ERROR fallback) to
 *  the resolutions-table audit row. Pure — no DB access, easy to unit test. */
export function buildResolutionAuditData(
  requestId: string,
  intent: string,
  sessionId: string | undefined,
  result: IntentResolutionResult,
  resolutionPath: 'regex' | 'regex-fallback' | 'both' | null = null
): ResolutionAuditData {
  return {
    id: randomUUID(),
    request_id: requestId,
    session_id: sessionId ?? null,
    human_expression: intent,
    resolved: result.resolved,
    confidence: result.confidence ?? null,
    entity_confidence: result.entityConfidence ?? null,
    // No separate "domain key" is surfaced on IntentResolutionResult — the
    // resolved canonical serviceType (constraints.serviceType) is 1:1 with a
    // KB service domain (see solution brief's "Service Domain" concept), so
    // it doubles as the domain identifier here without touching the
    // resolution pipeline's internals for an audit-only field.
    // The six AI-written identifier columns are bounded (issues #449, #484): domain_key, spec_id, location_id and operation_name are btree-indexed, and a value over ~2.7 KB fails the insert, which loses the whole row (the write is fail-open).
    domain_key: boundedAuditIdentifier(result.constraints?.serviceType),
    // The stored spec id (the AI's when the AI path resolved it), bounded like the log line's id.
    spec_id: boundedSpecId(result.specification?.specId) ?? null,
    spec_key: boundedAuditIdentifier(result.specification?.specKey),
    location_id: boundedAuditIdentifier(result.constraints?.locationId),
    constraints: result.constraints ?? null,
    targets: result.targets ?? null,
    operation_service: boundedAuditIdentifier(result.operation?.service),
    operation_name: boundedAuditIdentifier(result.operation?.operation),
    operation_class: boundedAuditIdentifier(result.operation?.operationClass),
    resolution_path: resolutionPath,
    dispatch_ready: result.dispatch?.ready ?? null,
    request_body: result.requestBody ?? null,
    warnings: result.warnings ?? null,
    errors: result.errors ?? null,
    caller_id: getCurrentCallerId(),
  };
}

// ── Contradicted reading (OpenSpec changes hold-on-contradicted-verification, issue #347, and close-contradicted-reading-gaps,
// issues #378, #388, #391) ──

/** The fixed label of each compared field in the warnings' messages (design D4): a label, never a value. */
const CONTRADICTED_FIELD_LABELS = {
  specification: 'specification',
  serviceType: 'service type',
  operation: 'operation',
  location: 'location',
} as const satisfies Record<Exclude<keyof ResolutionVerification, 'overall'>, string>;

/** The fields whose contradiction withholds dispatch, in message order (design D1, D3). */
const HELD_READING_FIELDS = ['specification', 'serviceType'] as const;

/**
 * The fields whose contradiction only warns, in message order, each with the one warning that already reports the same
 * disagreement and so leaves it out of the advisory (design D1, D7). The location only: a contradicted operation is held by an
 * OPERATION_DIVERGENCE that refuses override (close-contradicted-reading-gaps, issue #378, design D1), never advised.
 */
const ADVISORY_READING_FIELDS = [{ field: 'location', reportedBy: 'LOCATION_DIVERGENCE' }] as const;

/** The first sentence of the contradiction warnings: fixed text and the labels of the contradicted fields, in order (design D4). */
function contradictedReadingSentence(labels: readonly string[]): string {
  return `The deterministic reading of the query contradicts the ${labels.join(' and ')} this result returns.`;
}

/**
 * The two checks the dispatch decision makes beside the per-field comparison (OpenSpec change close-contradicted-reading-gaps):
 * whether the deterministic classifier contradicts the returned operation (operationContradictedForDispatch, issue #378,
 * design D1), and which fields' request-body copies disagree with the result's own top level where the deterministic path has
 * no value for them (inconsistentBodyFieldsForDispatch, issue #388, design D3), and (OpenSpec change
 * hold-spec-identity-outside-catalogue, issue #407, design D1) whether the result's specification identity is no single row of
 * the specification catalogue, where the deterministic path has no specification (specNotInCatalogueForDispatch), and (OpenSpec
 * change hold-service-type-outside-spec-domain, issue #430, design D1) whether the result's service type is not one of the domain
 * of the catalogue row its specification names, where the deterministic path has no specification
 * (specServiceTypeDomainMismatchForDispatch; true only when a row matched, so never together with `specNotInCatalogue`). Field
 * names and a flag only, never a value. Every field is required, so no caller can leave a hold out without a compile error.
 */
export interface ReadingChecks {
  operationContradicted: boolean;
  inconsistentBodyFields: readonly BodyConsistencyField[];
  specNotInCatalogue: boolean;
  specServiceTypeDomainMismatch: boolean;
}

/**
 * The warnings the comparison of the returned reading adds (OpenSpec changes hold-on-contradicted-verification, issue #347,
 * design D1, D3, D4, D7, and close-contradicted-reading-gaps, issues #378, #388, design D1, D3, D4). A pure function of the
 * four states (none when there is no reading to compare), the two checks and the warnings the result already carries; it
 * changes none of them and returns what to add, in this order:
 *  - a contradicted specification or service type: one VERIFICATION_CONTRADICTED naming each, which withholds dispatch (it is
 *    in DISPATCH_GATING_WARNING_REASONS), refuses override (gatingWarningOffersOverride) and ends with its own closing sentence.
 *    The state is contradicted whether the top-level copy or a request-body copy (id, specKey, IRI, service type) differs:
 *    compareReading compares them all (issues #374, #391), and the message names the field, never the copy;
 *  - a request body whose copies of a field disagree with the result's own top level: one REQUEST_BODY_INCONSISTENT naming
 *    each field, which withholds dispatch, refuses override and ends with the specification and service type instruction;
 *  - a specification identity that is no single catalogue row, where the deterministic path has no specification (issue #407,
 *    design D1, D3): one SPEC_NOT_IN_CATALOGUE, which withholds dispatch, refuses override and ends with the same
 *    instruction. Its message is the fixed sentence "The specification this result returns does not match one entry of the
 *    specification catalogue." and the closing sentence: true whether or not a catalogue was loaded, and no value of the result;
 *  - a service type that is not one of the domain of the catalogue row the result names, where the deterministic path has no
 *    specification (issue #430, design D1): one SPEC_SERVICE_TYPE_DOMAIN_MISMATCH, which withholds dispatch, refuses override and
 *    ends with the same instruction. Its message is the fixed sentence "The service type this result returns does not belong to
 *    the domain of the specification it names." and the closing sentence: true whatever the values, and no value of the result;
 *  - a contradicted operation: one OPERATION_DIVERGENCE, unmarked, so it refuses override and ends with the operation re-send
 *    instruction; none when the result already carries an OPERATION_DIVERGENCE that refuses override (the merge's own, which
 *    reports the same disagreement). A marked one, which offers override, does not stop it;
 *  - a contradicted location: one VERIFICATION_CONTRADICTED_ADVISORY naming it, unless LOCATION_DIVERGENCE is already there.
 *    It does not gate and does not say dispatch is withheld.
 * `verified` and `unverified` add nothing. Each message is fixed text plus labels from CONTRADICTED_FIELD_LABELS: no value of
 * the result, so no AI-written text, can reach it.
 */
export function verificationContradictionWarnings(
  reading: ResolutionVerification | undefined,
  warnings: readonly ResolutionError[] | undefined,
  checks: ReadingChecks
): ResolutionError[] {
  const added: ResolutionError[] = [];
  const held = reading ? HELD_READING_FIELDS.filter((field) => reading[field] === 'contradicted').map((field) => CONTRADICTED_FIELD_LABELS[field]) : [];
  if (held.length > 0) {
    const hold: ResolutionError = { code: 'VALIDATION_WARNING', reason: 'VERIFICATION_CONTRADICTED', message: '', httpStatus: 200 };
    hold.message = contradictedReadingSentence(held) + withheldClosingSentence(hold, held.join(' and '));
    added.push(hold);
  }
  const inconsistent = (['specification', 'serviceType'] as const).filter((field) => checks.inconsistentBodyFields.includes(field)).map(
    (field) => CONTRADICTED_FIELD_LABELS[field]
  );
  if (inconsistent.length > 0) {
    const hold: ResolutionError = { code: 'VALIDATION_WARNING', reason: 'REQUEST_BODY_INCONSISTENT', message: '', httpStatus: 200 };
    const labels = inconsistent.join(' and ');
    hold.message = `The request body this result would dispatch does not carry the ${labels} this result returns.${withheldClosingSentence(hold, labels)}`;
    added.push(hold);
  }
  if (checks.specNotInCatalogue) {
    const hold: ResolutionError = { code: 'VALIDATION_WARNING', reason: 'SPEC_NOT_IN_CATALOGUE', message: '', httpStatus: 200 };
    hold.message = `The specification this result returns does not match one entry of the specification catalogue.${withheldClosingSentence(hold, CONTRADICTED_FIELD_LABELS.specification)}`;
    added.push(hold);
  }
  if (checks.specServiceTypeDomainMismatch) {
    const hold: ResolutionError = { code: 'VALIDATION_WARNING', reason: 'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH', message: '', httpStatus: 200 };
    hold.message = `The service type this result returns does not belong to the domain of the specification it names.${withheldClosingSentence(hold, CONTRADICTED_FIELD_LABELS.serviceType)}`;
    added.push(hold);
  }
  const operationReported = (warnings ?? []).some((warning) => warning.reason === 'OPERATION_DIVERGENCE' && !gatingWarningOffersOverride(warning));
  if (checks.operationContradicted && !operationReported) {
    const hold: ResolutionError = { code: 'VALIDATION_WARNING', reason: 'OPERATION_DIVERGENCE', message: '', httpStatus: 200 };
    hold.message = contradictedReadingSentence([CONTRADICTED_FIELD_LABELS.operation]) + withheldClosingSentence(hold, CONTRADICTED_FIELD_LABELS.operation);
    added.push(hold);
  }
  const reported = new Set((warnings ?? []).map((warning) => warning.reason));
  const advised = reading
    ? ADVISORY_READING_FIELDS.filter(({ field, reportedBy }) => reading[field] === 'contradicted' && !reported.has(reportedBy)).map(
        ({ field }) => CONTRADICTED_FIELD_LABELS[field]
      )
    : [];
  if (advised.length > 0) {
    added.push({ code: 'VALIDATION_WARNING', reason: 'VERIFICATION_CONTRADICTED_ADVISORY', message: contradictedReadingSentence(advised), httpStatus: 200 });
  }
  return added;
}

/**
 * Called once by handleResolveIntentTool, right after applyReasoningFields and before the M4 block (design D5), so every
 * result that gets a dispatch decision passes here: the gate sees the holds, and dispatchHoldsOf signs them on every M4 branch.
 * The comparison is recomputed (compareReadingForDispatch) from the reasoning context and the final result, never read from
 * `result.verification`, which the display step deletes when it throws; and it tests `resolved` as the gate does. The two
 * checks of close-contradicted-reading-gaps are computed here too, each with its own eligibility: the contradicted operation
 * (operationContradictedForDispatch) needs no reasoning block, so it runs where there is no reading to compare as well; the
 * request body (inconsistentBodyFieldsForDispatch) has the comparison's eligibility. So does the specification identity that is
 * no single catalogue row (specNotInCatalogueForDispatch, OpenSpec change hold-spec-identity-outside-catalogue, issue #407),
 * and the service type outside the domain of the catalogue row the specification names
 * (specServiceTypeDomainMismatchForDispatch, OpenSpec change hold-service-type-outside-spec-domain, issue #430), each
 * computed from the reasoning context and the final result, never from `result.verification`. The warnings are pushed after
 * applyReasoningFields' strips, so neither strip can drop them; an AI-written copy of any of these reasons was dropped at
 * ingress (SERVICE_OWNED_WARNING_REASONS). Nothing else on the result is changed. One info line names the reasons added, the
 * four states and the inconsistent fields, never a compared value.
 */
function applyVerificationContradictions(result: IntentResolutionResult, context: ReasoningContext, logger: Logger, requestId: string): void {
  const reading = compareReadingForDispatch(context, result);
  const checks: ReadingChecks = {
    operationContradicted: operationContradictedForDispatch(context, result),
    inconsistentBodyFields: inconsistentBodyFieldsForDispatch(context, result),
    specNotInCatalogue: specNotInCatalogueForDispatch(context, result),
    specServiceTypeDomainMismatch: specServiceTypeDomainMismatchForDispatch(context, result),
  };
  const added = verificationContradictionWarnings(reading, result.warnings, checks);
  for (const warning of added) pushWarning(result, warning);
  if (added.length > 0) {
    logger.info('Returned reading contradicted by the deterministic reading', {
      requestId,
      reasons: added.map((warning) => warning.reason),
      verification: reading,
      inconsistentFields: checks.inconsistentBodyFields,
    });
  }
}

// ── Tool Handler ─────────────────────────────────────────────────────────────

/**
 * Why the final dispatch gate withheld a result that was otherwise eligible (in scope and explicitly
 * defined). Fixed strings only: the structured log line carries one, never an AI-written value.
 */
export type DispatchWithheldReason = 'OPERATION_NOT_CATALOGUED' | 'RESULT_NOT_SETTLED' | 'OPERATION_CLASS_MISMATCH';

export interface DispatchGateDecision {
  dispatchable: boolean;
  /** The operation catalogue's safety class for the named operation; absent when it is not catalogued. */
  catalogueClass?: OperationClass;
  /** Set only for the reasons change fail-closed-dispatch-gate-on-unresolved-result added. */
  withheld?: DispatchWithheldReason;
}

const DISPATCHABLE_CLASSES: ReadonlySet<OperationClass> = new Set<OperationClass>(['create', 'conditional', 'read', 'destructive']);

/**
 * The final dispatch gate (change fail-closed-dispatch-gate-on-unresolved-result; OpenSpec requirement
 * "A result is dispatch-ready only when it is resolved and unambiguous, by the catalogue's class").
 *
 * A result is dispatchable only when, for EVERY operation class including read and destructive:
 *  - its operation is in scope and explicitly defined (`reason: 'defined'`), as before;
 *  - its operation is in the operation catalogue with a dispatchable safety class (an operation the catalogue
 *    does not contain, the 'unknown' sentinel included, never is);
 *  - it is `resolved`, not `refinementNeeded` and not `ambiguous` (truthiness, like `resolved` always was:
 *    the AI's JSON is not schema-validated);
 *  - the `operationClass` the result carries equals the catalogue's class. The class that decides everything
 *    here, and the read-versus-signed-token branch in the caller, is the catalogue's, never the label, which
 *    the AI writes. A disagreeing label is withheld rather than ignored so the gate can only withhold: every
 *    result it accepts has label == catalogue class, which the previous label-based gate accepted too and
 *    handled the same way. (Ignoring the label would turn "ready, no token" for a write the AI labelled
 *    `read` into "ready, with a token".) Real operations never disagree: the classifier derives the class from
 *    the catalogue, and a both-resolved merge takes the deterministic operation;
 *  - it carries no dispatch-gating warning (PRD #57: any AI/regex divergence requires override before
 *    dispatch; PRD #64: LOCATION_NOT_GROUNDED can fire even without disagreement; see
 *    DISPATCH_GATING_WARNING_REASONS), as before.
 *
 * Scope must be true twice: the `inScope` the result carries (a label the AI can write, which can therefore only
 * withhold) and the catalogue's `x-in-scope` for the named operation, which decides (OpenSpec
 * catalogue-decides-remaining-label-checks D2, issue #304). A catalogue that holds an operation out of scope is
 * withheld with no `withheld` reason, as a result labelled out of scope always was. The checks run in the order
 * above; the first failing one decides `withheld`, which is set only for the three reasons
 * fail-closed-dispatch-gate-on-unresolved-result added.
 *
 * A withhold by the catalogue's scope writes one info line with the request id and the operation, when `log` is given
 * (GitHub issue #326 item 3; OpenSpec settle-resolve-intent-open-questions D3). The operation is a catalogue operationId
 * here (getOperationMeta found it), not free text. A result labelled out of scope is withheld before the catalogue is read,
 * and is still not logged. Nothing else changes: no `withheld` reason, and the same decision with or without `log`.
 */
export function evaluateDispatchGate(
  result: IntentResolutionResult,
  log?: { logger: Logger; requestId: string }
): DispatchGateDecision {
  const operation = result.operation;
  if (!operation?.inScope || operation.reason !== 'defined') return { dispatchable: false };

  const meta = getOperationMeta(operation.operation);
  if (!meta) return { dispatchable: false, withheld: 'OPERATION_NOT_CATALOGUED' };
  const catalogueClass = meta.safetyClass;
  if (!meta.inScope) {
    log?.logger.info('Dispatch withheld: the catalogue holds the operation out of scope', { requestId: log.requestId, operation: operation.operation });
    return { dispatchable: false, catalogueClass };
  }
  if (!DISPATCHABLE_CLASSES.has(catalogueClass)) return { dispatchable: false, catalogueClass };

  if (!result.resolved || result.refinementNeeded || result.ambiguous) {
    return { dispatchable: false, catalogueClass, withheld: 'RESULT_NOT_SETTLED' };
  }
  if (operation.operationClass !== catalogueClass) {
    return { dispatchable: false, catalogueClass, withheld: 'OPERATION_CLASS_MISMATCH' };
  }

  const hasGatingWarning = (result.warnings ?? []).some((w) => DISPATCH_GATING_WARNING_REASONS.has(w.reason));
  if (hasGatingWarning) return { dispatchable: false, catalogueClass };

  return { dispatchable: true, catalogueClass };
}

/** One reason a result is withheld from dispatch, and whether dispatchIntent accepts override:true for it. */
export interface DispatchHold {
  reason: string;
  override: boolean;
}

/**
 * Every reason a result is withheld from dispatch, each with its override permission (OpenSpec change
 * sign-dispatch-verdict-and-single-use-tokens, issue #237 Phase 2, design D3). Each condition is checked on its own, not
 * only the first that fails, because one result can be both inferred (overridable) and unresolved (not). A ready result
 * has none. Signed into the dispatch verdict, so dispatchIntent reads the holds resolveIntent found, never the posted
 * warnings. Override is allowed only for an inferred operation (the use the `override` description names) and for the
 * gating warnings gatingWarningOffersOverride says offer it; every structural hold is refused. A not-ready result with
 * none of these conditions gets DISPATCH_WITHHELD, refused (fail closed). The same reason found twice keeps the stricter
 * permission.
 */
export function dispatchHoldsOf(result: IntentResolutionResult): DispatchHold[] {
  if (result.dispatch?.ready === true) return [];
  const holds = [...operationHoldsOf(result.operation), ...resultHoldsOf(result)];
  if (holds.length === 0) holds.push({ reason: 'DISPATCH_WITHHELD', override: false });

  const merged = new Map<string, boolean>();
  for (const { reason, override } of holds) merged.set(reason, (merged.get(reason) ?? true) && override);
  return [...merged].map(([reason, override]) => ({ reason, override }));
}

/** dispatchHoldsOf's holds of the operation: its name, its candidates, its catalogue entry, its target ids and its reason. */
function operationHoldsOf(operation: IntentResolutionResult['operation']): DispatchHold[] {
  const name: unknown = operation?.operation;
  if (!operation || typeof name !== 'string' || name === '') return [{ reason: 'OPERATION_MISSING', override: false }];

  const holds: DispatchHold[] = [];
  if (Array.isArray(operation.candidates) && operation.candidates.length > 0) holds.push({ reason: 'OPERATION_AMBIGUOUS', override: false });
  const meta = getOperationMeta(name as OperationClassification['operation']);
  if (name === 'unknown') holds.push({ reason: 'OPERATION_UNDETERMINED', override: false });
  else if (!meta) holds.push({ reason: 'OPERATION_NOT_CATALOGUED', override: false });
  if (meta) holds.push(...catalogueHoldsOf(name, operation, meta));
  if (operation.reason !== 'defined') holds.push({ reason: 'OPERATION_INFERRED', override: true });
  return holds;
}

/** dispatchHoldsOf's holds of a catalogued operation against its entry: scope, class and target id. None is overridable. */
function catalogueHoldsOf(name: string, operation: OperationClassification, meta: OperationMeta): DispatchHold[] {
  const reasons: string[] = [];
  if (!operation.inScope || !meta.inScope) reasons.push('OPERATION_OUT_OF_SCOPE');
  if (!DISPATCHABLE_CLASSES.has(meta.safetyClass)) reasons.push('OPERATION_NOT_DISPATCHABLE');
  if (operation.operationClass !== meta.safetyClass) reasons.push('OPERATION_CLASS_MISMATCH');
  if (targetIdPathProblem(name, operation.target)) reasons.push('INVALID_TARGET_ID');
  else if (targetIdMissing(name, operation.target)) reasons.push('TARGET_ID_REQUIRED');
  return reasons.map((reason) => ({ reason, override: false }));
}

/** dispatchHoldsOf's holds of the result around the operation: its flags and its dispatch-gating warnings. */
function resultHoldsOf(result: IntentResolutionResult): DispatchHold[] {
  const holds: DispatchHold[] = [];
  const warnings = result.warnings ?? [];
  if (!result.resolved) holds.push({ reason: 'RESULT_UNRESOLVED', override: false });
  if (result.refinementNeeded) holds.push({ reason: 'REFINEMENT_NEEDED', override: false });
  // The domain-ambiguity merge sets `ambiguous` beside its own warning, which offers an override (PRD #68): that warning is
  // the hold, so the flag is not counted a second time.
  if (result.ambiguous && !warnings.some((w) => w.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE')) {
    holds.push({ reason: 'RESULT_AMBIGUOUS', override: false });
  }
  for (const warning of warnings) {
    if (DISPATCH_GATING_WARNING_REASONS.has(warning.reason)) holds.push({ reason: warning.reason, override: gatingWarningOffersOverride(warning) });
  }
  return holds;
}

/** The holds as the verdict carries them: `withheld` and `noOverride` sorted, each reason once. */
function verdictHoldsOf(result: IntentResolutionResult): VerdictHolds {
  const holds = dispatchHoldsOf(result);
  return {
    ready: result.dispatch?.ready === true,
    withheld: holds.map((h) => h.reason).sort((a, b) => a.localeCompare(b)),
    noOverride: holds.filter((h) => !h.override).map((h) => h.reason).sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Sign the dispatch verdict of a gated result into `dispatch.verdict` (issue #237 Phase 2, design D1). Called once the
 * dispatch gate has decided, so it covers the final operation, target and request body. Returns the holds, which the
 * interpreted-query guidance reads. Without DISPATCH_TOKEN_SECRET no verdict is signed: the result carries none, one warn
 * line says so, and dispatchIntent refuses it (no class can be dispatched without the secret).
 */
function attachDispatchVerdict(result: IntentResolutionResult, logger: Logger, requestId: string): VerdictHolds {
  const holds = verdictHoldsOf(result);
  const dispatch = result.dispatch ?? { ready: false };
  const secret = verdictSecretOrUndefined(logger, requestId);
  result.dispatch = secret === undefined ? dispatch : { ...dispatch, verdict: signDispatchVerdict(result, holds, secret) };
  return holds;
}

/** DISPATCH_TOKEN_SECRET, or undefined and one warn line when it is not set (no verdict is then signed). */
function verdictSecretOrUndefined(logger: Logger, requestId: string): string | undefined {
  try {
    return getConfirmationSecret();
  } catch (error) {
    logger.warn('Dispatch verdict not signed: no result can be dispatched without the token secret', {
      requestId,
      errorClass: boundedErrorClass(error),
    });
    return undefined;
  }
}

/**
 * Whether an M4 "id required" renegotiation (TARGET_DRAFT_REQUIRED, TARGET_ID_REQUIRED) keeps the sentence already on the
 * result (OpenSpec keep-ambiguity-candidates-and-explanation, issue #294): the result is blocked for refinement
 * (`refinementNeeded` or `ambiguous`, the two flags the OPERATION_UNDETERMINED branch checks) and already carries a sentence.
 * `guidance` holds service text only at that point (an AI-written sentence is held aside, HELD_AI_GUIDANCE), so the kept
 * sentence is the service's, typically the domain-ambiguity sentence, which says what to clarify first. TARGET_DRAFT_REQUIRED
 * keeps it alone; TARGET_ID_REQUIRED (a read or delete, where the id alone settles the ambiguity) appends its id request to it
 * in the same `guidance` (issue #326 item 1). The renegotiation still sets `renegotiationNeeded`, `renegotiationReason` (which
 * id is missing) and `dispatch`. A blocked result with no sentence (a deterministic failure with `errors` only) and a result
 * that is not blocked get the id sentence alone, as before.
 */
/** TARGET_ID_REQUIRED's sentence: alone, or appended to a kept service sentence (keepsServiceGuidance). */
const TARGET_ID_GUIDANCE = 'Please provide the specific id (e.g. "intent int-1234") — this operation needs to know which resource to act on.';

function keepsServiceGuidance(result: IntentResolutionResult): boolean {
  return (!!result.refinementNeeded || !!result.ambiguous) && !!result.guidance;
}

/**
 * The end of the AI's guidance's hold (OpenSpec service-guidance-wins-over-ai-guidance, issue #270): called once, after the
 * last writer of a service sentence (applyInterpretedGuidance) and before the result is audited or serialised. The AI's
 * bounded sentence becomes `guidance` only if the service wrote none; the slot is removed either way. When a held sentence
 * is dropped because the service wrote its own, one log line says so, with neither text.
 */
export function releaseHeldAiGuidance(result: IntentResolutionResult, logger: Logger, requestId: string): void {
  const held = result[HELD_AI_GUIDANCE];
  if (held === undefined) return;
  delete result[HELD_AI_GUIDANCE];
  if (result.guidance) {
    logger.info('AI guidance not returned', { requestId, outcome: 'service-guidance-written' });
    return;
  }
  result.guidance = held;
}

export async function handleResolveIntentTool(
  args: ResolveIntentInput,
  nlpMs: NlpMs | null,
  logger: Logger,
  requestId: string
): Promise<McpToolResponse> {
  const { intent, submit, sessionId } = args;

  // Issue #318: an over-long intent is refused before anything reads it. The log line below, the AI, the knowledge-base
  // searches, humanExpression and the audit row all take the text as received, so none of them runs and its text is
  // not logged. The result is the API's "rephrase" error (design D4); a non-string intent keeps the missing-intent path.
  // Issue #345 (design D4): an over-long sessionId is refused the same way, at the same point, for the same sinks (it is
  // logged, echoed and stored in the indexed audit session_id column). It is never echoed or logged; its length is. When
  // both are too long, the result carries both errors, so the caller fixes both in one round trip.
  // Design D7 (audit M2): REST passes the raw body, so a sessionId can be any JSON value. One that is present and neither
  // a string nor null would skip the length check and reach the same sinks; it is refused here too (SESSION_ID_INVALID),
  // with only its type logged. An absent or null sessionId keeps today's handling.
  const intentTooLong = typeof intent === 'string' && intent.length > MAX_INTENT_LENGTH;
  const sessionIdTooLong = typeof sessionId === 'string' && sessionId.length > MAX_SESSION_ID_LENGTH;
  const sessionIdInvalid = sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string';
  if (intentTooLong || sessionIdTooLong || sessionIdInvalid) {
    const errors: ResolutionError[] = [];
    if (intentTooLong) {
      logger.warn('Intent rejected: too long', { requestId, intentLength: intent.length, maxLength: MAX_INTENT_LENGTH });
      errors.push({
        code: 'VALIDATION_FAILED',
        reason: 'INTENT_TOO_LONG',
        message: `The intent is ${intent.length} characters long; at most ${MAX_INTENT_LENGTH} are accepted. Please shorten it.`,
        httpStatus: 422,
      });
    }
    if (sessionIdTooLong) {
      logger.warn('Session id rejected: too long', { requestId, sessionIdLength: sessionId.length, maxLength: MAX_SESSION_ID_LENGTH });
      errors.push({
        code: 'VALIDATION_FAILED',
        reason: 'SESSION_ID_TOO_LONG',
        message: `The sessionId is ${sessionId.length} characters long; at most ${MAX_SESSION_ID_LENGTH} are accepted. Please use a shorter one.`,
        httpStatus: 422,
      });
    }
    if (sessionIdInvalid) {
      logger.warn('Session id rejected: not a string', { requestId, sessionIdType: jsonTypeOf(sessionId) });
      errors.push({ code: 'VALIDATION_FAILED', reason: 'SESSION_ID_INVALID', message: 'sessionId must be a string.', httpStatus: 422 });
    }
    return wrapMcpResponse({
      resolved: false,
      refinementNeeded: true,
      dispatch: { ready: false },
      errors,
      requestId,
      ...(typeof sessionId === 'string' && sessionId && !sessionIdTooLong ? { sessionId } : {}),
    } satisfies IntentResolutionResult);
  }

  const resolutionPathRef: ResolutionPathRef = {};
  const reasoningContext: ReasoningContext = {};

  logger.info('Resolving intent', { requestId, intent, submit, sessionId });

  try {
    const result = await doIntentResolution(intent, submit, nlpMs, logger, requestId, resolutionPathRef, reasoningContext);

    // Post-resolution gate: if AI blocked on location confidence, re-try with regex (the caller's submit, and a
    // re-run that resolves is merged with the AI's unresolved result like any other pair)
    const gatedResult = await applyLocationGate(result, intent, submit, logger, requestId);
    // The gate may replace the result with a fresh deterministic one: the reasoning statuses describe the
    // result the caller gets, so take the snapshot from that replacement (the AI outcome stays as recorded).
    if (gatedResult !== result && reasoningContext.aiOutcome) {
      reasoningContext.deterministic = snapshotDeterministic(gatedResult, namesLocation(intent));
    }

    // humanExpression must be a deterministic, verbatim echo of the caller's
    // raw intent. The AI prompt asks the model to "copy the user's original
    // NL verbatim", but that's a soft instruction — live testing found the
    // model paraphrasing/sanitizing content that looks like an XSS payload
    // instead of echoing it unchanged. The server already has the raw
    // intent string, so there's no reason to trust either path's copy of it.
    if (gatedResult.requestBody && typeof (gatedResult.requestBody as Record<string, unknown>).humanExpression === 'string') {
      (gatedResult.requestBody as Record<string, unknown>).humanExpression = intent;
    }

    // Defense-in-depth: drop any field with no slot in the downstream
    // additionalProperties:false schema. Must run before the confirmation
    // token below is signed. Three disjoint shapes: an Intent body (IC-MS),
    // an IntentSpecification draft body (ID-MS: createSpecification, replaceDraft), and the
    // authorSpecDraft activation body (ID-MS) — route to the matching
    // stripper. authorSpecDraft is skipped here: neither the Intent nor the
    // spec-creation allowlist has a slot for lifecycleStatus (it's
    // deliberately server-managed/forbidden on create), so running either
    // stripper here would silently empty the body instead of protecting it.
    // Its body is not stripped but replaced, by applySpecActivationBody
    // below: buildSpecActivationBody is a hardcoded, zero-input constant
    // ({lifecycleStatus: 'ACTIVE'}), which is true of the deterministic
    // path only (issue #256).
    // replaceDraft (the ID-MS PUT of a DRAFT IntentSpecification, issue #403) sends the same specification-draft shape as
    // createSpecification, so it goes to the specification stripper too: the Intent allowlist would drop every key of it.
    if (gatedResult.operation?.operation === 'createSpecification' || gatedResult.operation?.operation === 'replaceDraft') {
      stripUnknownSpecFields(gatedResult, logger, requestId);
    } else if (gatedResult.operation?.operation !== 'authorSpecDraft') {
      stripUnknownRequestFields(gatedResult, logger, requestId);
    }

    // The submit-override warning is the service's alone (OpenSpec service-own-submit-override-warning): the
    // deterministic path wrote it when it resolved, and this adds it when it did not (the AI-only result, which
    // used to rely on the AI having written it). Computed from the query as received and the caller's own
    // `submit`; due only for a resolved result with a boolean requestBody.submit; non-gating, so it cannot
    // change the dispatch decision below.
    // The caller's explicit submit is imposed first (issue #240 item 2, decided): a no-op on a body the deterministic path
    // wrote, and the AI's value replaced on a body it did not, so the warning below describes the body that results and
    // the confirmation token, signed later, is over that body.
    applyExplicitSubmit(gatedResult, submit, logger, requestId);
    applySubmitOverrideWarning(gatedResult, intent, submit, logger, requestId);

    // authorSpecDraft: the body is the service's constant on every path (the deterministic path's own, over the AI's
    // on a both-resolved or AI-only result). Written HERE, after applySubmitOverrideWarning and not at the strip
    // above, on purpose: that warning reads a boolean requestBody.submit, which on an AI-only activation can only be
    // the AI's, and replacing the body first would drop a warning (OpenSpec own-spec-activation-body-in-resolve-intent,
    // design D2). Still before everything else that reads the body: the reasoning step (only an Intent body's
    // preferences, for a display flag), the dispatch gate (no body) and the confirmation token.
    if (gatedResult.operation?.operation === 'authorSpecDraft') {
      applySpecActivationBody(gatedResult, logger, requestId);
    }

    // reasoning / verification / interpretedQuery / originalQuery / interpretedQueryVerified: set here by the service
    // from the paths' outcomes, never taken from the AI (applyReasoningFields clears whatever an AI JSON put there).
    // `verification` is the one step after the merge that compares the returned reading with the deterministic one,
    // field by field (OpenSpec change verify-ai-reading-per-field). The step is display only: nothing below reads the
    // `verification` key, and the only thing it can append to what the dispatch decision below reads is the non-gating
    // DETERMINISTIC_PATH_PARTIAL warning, which is not in DISPATCH_GATING_WARNING_REASONS. The verification
    // pass of the rewrite re-runs only the deterministic path, on the rewrite, with the same submit value.
    await applyReasoningFields(
      gatedResult,
      reasoningContext,
      intent,
      (text) => intentRegexResolution(text, submit, logger, requestId),
      logger,
      requestId
    );
    // The same comparison gates (OpenSpec change hold-on-contradicted-verification, issue #347, design D5): recomputed here,
    // outside the display step so no error in it can drop the hold, and before the M4 block so the gate and the verdict see
    // it. A contradicted specification or service type adds VERIFICATION_CONTRADICTED (withholds dispatch, no override); a
    // request body that does not carry its own result's specification or service type, where the deterministic path has none,
    // adds REQUEST_BODY_INCONSISTENT (no override, issue #388); a specification identity that is no single row of the catalogue
    // the deterministic path parsed, where it has no specification, adds SPEC_NOT_IN_CATALOGUE (no override, issue #407); a
    // service type that is not one of the domain of the catalogue row the specification names, where the deterministic path has
    // no specification, adds SPEC_SERVICE_TYPE_DOMAIN_MISMATCH (no override, issue #430); a
    // contradicted operation the merge did not report adds an
    // unmarked OPERATION_DIVERGENCE (no override, issue #378); a contradicted location not otherwise reported adds the
    // non-gating VERIFICATION_CONTRADICTED_ADVISORY (OpenSpec change close-contradicted-reading-gaps).
    applyVerificationContradictions(gatedResult, reasoningContext, logger, requestId);

    // Operation classification is now integrated into entity resolution:
    // Both AI and regex paths classify operation as part of their resolution.
    // Operation is included in gatedResult.operation from the unified resolution.
    logger.info('Operation classified', {
      requestId,
      operation: gatedResult.operation?.operation,
      operationClass: gatedResult.operation?.operationClass,
      inScope: gatedResult.operation?.inScope,
      confidence: gatedResult.operation?.confidence,
    });

    // M4: surface candidates when operation is ambiguous.
    // Guarded by !refinementNeeded && operation.candidates.length — the
    // `ambiguous` flag can already be true here (domainMatch.ambiguous, an
    // AI result independently flagging ambiguous:true, or PRD #68's
    // override-gated domain-ambiguity-divergence merge all run earlier), and
    // the resolveIntent output contract requires operationCandidates to be
    // populated whenever ambiguous:true and competing operations exist,
    // regardless of which path set the flag first. `dispatch`/`ambiguous`
    // are written idempotently, and `guidance` is only written when unset —
    // that preserves PRD #68's protection against this block's generic text
    // clobbering a more specific domain-ambiguity guidance already set
    // (confirmed live, CI 2026-07-28: "surgical slice with load balancing in
    // Sydney" intermittently lost its domain guidance to this block whenever
    // operation classification also happened to produce candidates for
    // unrelated reasons).
    if (!gatedResult.refinementNeeded && gatedResult.operation?.candidates?.length) {
      if (!gatedResult.dispatch || gatedResult.dispatch.ready !== false) {
        gatedResult.dispatch = { ready: false };
      }
      gatedResult.ambiguous = true;
      gatedResult.operationCandidates = gatedResult.operation.candidates.map((c: OperationCandidate) => ({
        operation: c.operation,
        reason: c.reason,
        confidence: c.confidence,
      }));
      if (!gatedResult.guidance) {
        gatedResult.guidance = `Ambiguous operation — please clarify: ${gatedResult.operation.candidates.map((c: OperationCandidate) => c.reason ?? c.operation).join('; ')}`;
      }
      logger.info('Dispatch blocked: ambiguous operation', { requestId, candidates: gatedResult.operation.candidates });
    // PRD #51: operation could not be determined at all (bare service-type
    // noun, no explicit verb — classifyOperation's 'unknown' sentinel).
    // Distinct from the ambiguous-candidates case above: there isn't a set
    // of competing operations to choose between, there's simply no verb to
    // go on. Surface this as its own renegotiation reason rather than
    // falling through silently to dispatch:false with no explanation.
    // Guarded by !refinementNeeded && !ambiguous: the missing-intent/
    // too-short-intent early-returns (doIntentResolution's
    // MISSING_INTENT_GUIDANCE path) ALSO use the 'unknown' sentinel for
    // their operation field, but they've already set refinementNeeded +
    // their own, more specific guidance before reaching this gate — this
    // branch must not clobber that. Same for PRD #68's domain-ambiguity-
    // divergence merge (ambiguous:true, refinementNeeded left falsy by
    // design) — a confidently-resolved-but-verbless intent (e.g. "surgical
    // slice with load balancing in Sydney") can legitimately reach here
    // with operation.operation:'unknown', and must keep its carried-over
    // domain guidance rather than being overwritten with the generic
    // OPERATION_UNDETERMINED text.
    } else if (gatedResult.operation?.operation === 'unknown' && !gatedResult.refinementNeeded && !gatedResult.ambiguous) {
      gatedResult.dispatch = { ready: false };
      gatedResult.renegotiationNeeded = true;
      gatedResult.renegotiationReason = 'OPERATION_UNDETERMINED';
      gatedResult.guidance = 'Could not determine what action to take. Please specify an explicit action, e.g. "create", "delete", "show".';
      logger.info('Dispatch blocked: operation could not be determined', { requestId });
    // M4: renegotiation — submitExistingDraft and authorSpecDraft both
    // require a target draft ID regardless of resolve state (neither
    // operation's body-builder needs the ID — activation's body is fixed
    // — but without an ID there's no valid path to PATCH).
    } else if (
      (gatedResult.operation?.operation === 'submitExistingDraft' || gatedResult.operation?.operation === 'authorSpecDraft') &&
      // "No draft id" is the dispatcher's reading of the target (targetIdOf), which fills {id} and {draftId} from id, draftId,
      // intentId or specId alike, so an id under another key is not asked for again (OpenSpec
      // one-target-id-rule-and-no-ai-location-check D1, issue #314).
      !targetIdOf(gatedResult.operation?.target)
    ) {
      gatedResult.dispatch = { ready: false };
      gatedResult.renegotiationNeeded = true;
      gatedResult.renegotiationReason = 'TARGET_DRAFT_REQUIRED';
      if (!keepsServiceGuidance(gatedResult)) {
        gatedResult.guidance = gatedResult.operation?.operation === 'authorSpecDraft'
          ? 'To activate a specification draft, please provide the draft ID (e.g. "submit spec draft ispec-001").'
          : 'To submit an existing draft, please provide the draft intent ID (e.g. "submit draft intent abc-123").';
      }
      logger.info('Dispatch blocked: renegotiation required (no draft ID)', { requestId });
    // Generalized M4 renegotiation: any in-scope, explicitly-stated operation that
    // operates on an existing resource (per catalogue x-requires-target) but has no
    // target id extracted from NLP. Without this, e.g. "what is the status of intent"
    // (no id) would build a getIntent request with a literal unresolved "{id}" path
    // segment, and "delete my draft" (no id) would dead-end at dispatchOperation's own
    // MISSING_TARGET_ID check one round-trip later than necessary. submitExistingDraft
    // is handled above (kept separate: distinct guidance copy, pre-existing tests pin
    // its exact renegotiationReason). Deliberately does NOT check `gatedResult.resolved`
    // — that flag reflects success of the CREATE-body entity-resolution pipeline
    // (location/spec lookup), which read/destructive operations never go through at
    // all (they only need an explicit target id, already have everything else they
    // need); requiring it here would make this branch permanently unreachable for them.
    // That is about this renegotiation branch only: the final dispatch gate below (evaluateDispatchGate)
    // requires `resolved`, and no `refinementNeeded`/`ambiguous`, for every class.
    //
    // Scope and class come from the catalogue entry of the operation, not from the `inScope` and `operationClass`
    // labels the result carries (an AI result writes both): a label the catalogue does not confirm must not switch
    // this renegotiation off (OpenSpec own-ai-claimed-fields-in-resolve-intent, D4). `reason: 'defined'` is still
    // the result's own, and the class set (read, destructive) is unchanged.
    } else if (
      gatedResult.operation?.reason === 'defined' &&
      getOperationMeta(gatedResult.operation.operation)?.inScope &&
      (catalogueClassName(gatedResult.operation) === 'read' || catalogueClassName(gatedResult.operation) === 'destructive') &&
      getOperationMeta(gatedResult.operation.operation)?.requiresTarget &&
      // "No id" is the dispatcher's own reading of the target, so a target that names its id under `id`, which an AI answer can
      // write and the shape check keeps, is not asked for one (issue #295). targetIdMissing equals !targetIdOf for every path with
      // one placeholder, and asks a report read for its intent id, and getIntentReport for its report id too (issue #328).
      targetIdMissing(gatedResult.operation.operation, gatedResult.operation.target)
    ) {
      gatedResult.dispatch = { ready: false };
      gatedResult.renegotiationNeeded = true;
      gatedResult.renegotiationReason = 'TARGET_ID_REQUIRED';
      // A read or delete: the id alone settles a deterministic ambiguity (OpenSpec keep-ambiguity-candidates-and-explanation,
      // P1/P2), so the kept service sentence is followed by the id request, as one guidance (issue #326 item 1).
      gatedResult.guidance = keepsServiceGuidance(gatedResult) ? `${gatedResult.guidance} ${TARGET_ID_GUIDANCE}` : TARGET_ID_GUIDANCE;
      logger.info('Dispatch blocked: renegotiation required (no target id)', { requestId, operation: gatedResult.operation.operation });
    } else {
      // Dispatch gate (M3, widened): for in-scope operations, generate a confirmation
      // token (writes/destructive) or mark ready with no token (reads never mutate, so
      // never need confirmation — design doc §6). Only dispatch if the operation is
      // EXPLICITLY stated (reason: "defined"), not inferred — inferred operations (bare
      // service type) need clarification before dispatch.
      // Policy (2026-07-11): NLP may dispatch every non-/hub IC-MS/ID-MS operation the
      // catalogue marks in-scope, not just Phase-1 writes — fine-grained per-caller
      // authorization is deferred to a future access-control layer.
      // Change fail-closed-dispatch-gate-on-unresolved-result: EVERY class additionally requires a
      // `resolved`, not `refinementNeeded`, not `ambiguous` result, and the class that decides the gate and
      // the read-versus-token branch below is the operation catalogue's class, not the result's own
      // `operationClass` label (a field of the AI's JSON). The read/destructive exemption from `resolved` is
      // gone: an unresolved result keeps the AI's complete operation object through the merge, and an
      // exempt class used to make it dispatch-ready beside `resolved: false`. The decision, including the
      // dispatch-gating warnings (PRD #57, PRD #64), is evaluateDispatchGate's.
      const decision = evaluateDispatchGate(gatedResult, { logger, requestId });
      if (decision.withheld) {
        // Fixed strings, a catalogue value and booleans only: nothing from the query or the AI.
        logger.info('Dispatch withheld by the fail-closed gate', {
          requestId,
          withheld: decision.withheld,
          catalogueClass: decision.catalogueClass ?? 'absent',
          resolved: !!gatedResult.resolved,
          refinementNeeded: !!gatedResult.refinementNeeded,
          ambiguous: !!gatedResult.ambiguous,
        });
      }

      if (decision.dispatchable && decision.catalogueClass === 'read') {
        gatedResult.dispatch = { ready: true };
        logger.info('Dispatch gate enabled (read — no confirmation needed)', {
          requestId,
          operation: gatedResult.operation?.operation,
        });
      } else if (decision.dispatchable && gatedResult.operation) {
        try {
          const secret = getConfirmationSecret();
          const confirmationBody = buildConfirmationBody(gatedResult.operation, gatedResult.requestBody);
          gatedResult.dispatch = {
            ready: true,
            confirmationToken: signConfirmation(confirmationBody, secret),
            confirmationBody,
          };
          logger.info('Dispatch gate enabled', {
            requestId,
            operation: gatedResult.operation.operation,
            operationClass: gatedResult.operation.operationClass,
          });
        } catch (error) {
          // No guessed cause in the text: a missing secret and a refused target id (TargetIdPathError) both land here, and the
          // error's class and message say which (issue #284).
          // Nothing thrown here today quotes a target id, but a future error could quote one the AI wrote or the caller posted,
          // and a name is writable, so both are bounded and redacted as dispatchIntent's matching warning is (issue #465, after
          // #424): one line, a credential shape redacted.
          logger.warn('Dispatch gate failed: the confirmation body could not be built or signed', {
            errorClass: boundedErrorClass(error),
            error: safeErrorText(error, MAX_LOGGED_ERROR_TEXT_LENGTH),
            requestId,
          });
          gatedResult.dispatch = { ready: false };
        }
      } else {
        gatedResult.dispatch = { ready: false };
      }
    }

    // The signed verdict covers the final decision: readiness, every hold and which of them refuse an override.
    const verdictHolds = attachDispatchVerdict(gatedResult, logger, requestId);

    // The proceed-or-re-send guidance for a rewrite sees the final dispatch decision: only when a
    // dispatch-gating warning is what withholds dispatch, and only where override:true is accepted. Since issue #237
    // Phase 2 that is the verdict's rule: when a hold refuses an override, the verified sentence ("dispatch with
    // override:true") is not written; the unverified one, which never mentions override, still is.
    const withheldByGate =
      gatedResult.dispatch?.ready === false && (gatedResult.warnings ?? []).some((w) => DISPATCH_GATING_WARNING_REASONS.has(w.reason));
    applyInterpretedGuidance(
      gatedResult,
      withheldByGate && (verdictHolds.noOverride.length === 0 || gatedResult.interpretedQueryVerified !== true)
    );
    // Last: every service sentence is written by now, so the AI's held guidance is returned only where the service wrote none.
    releaseHeldAiGuidance(gatedResult, logger, requestId);

    if (sessionId) gatedResult.sessionId = sessionId;
    gatedResult.requestId = requestId;

    logger.info('Resolution complete', { requestId, resolved: gatedResult.resolved, refinementNeeded: gatedResult.refinementNeeded, hasErrors: !!gatedResult.errors?.length });

    await auditResolution(buildResolutionAuditData(requestId, intent, sessionId, gatedResult, resolutionPathRef.current ?? null));

    return wrapMcpResponse(gatedResult);
  } catch (error) {
    // Issue #375: the caller (and the audit row, which GET /api/v1/nlp/audit/resolutions returns) gets a fixed message
    // naming the requestId; the exception's text is logged only.
    logUnexpectedError(logger, 'Intent resolution failed', error, { requestId });
    const errorResult: IntentResolutionResult = {
      resolved: false,
      requestId,
      errors: [{ code: 'INTERNAL_ERROR', reason: 'UNEXPECTED_ERROR', message: unexpectedErrorMessage('resolving the intent', requestId), httpStatus: 500 }],
    };
    await auditResolution(buildResolutionAuditData(requestId, intent, sessionId, errorResult, resolutionPathRef.current ?? null));
    return wrapMcpResponse(errorResult);
  }
}
