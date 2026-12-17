/**
 * Reasoning summary for resolveIntent (OpenSpec changes show-interpreted-query-and-reasoning-status,
 * warn-partial-deterministic-and-show-original-query and verify-ai-reading-per-field, capability
 * resolution-reasoning-summary).
 *
 * Five optional, additive fields are added to a resolveIntent result:
 *   - `interpretedQuery`: the AI path's rewrite of the whole query, kept only as safe display text;
 *   - `originalQuery`: the query as received, verbatim, set beside `interpretedQuery` (present exactly
 *     when it is) so a caller reads both readings side by side;
 *   - `interpretedQueryVerified`: whether one extra deterministic pass over the rewrite agrees with
 *     the returned result on operation, specification, location, targets, constraints and preferences;
 *   - `reasoning`: which resolution paths succeeded;
 *   - `verification`: per field (operation, service type, location, specification), whether the deterministic path
 *     confirms the reading the result returns (`verified`, `contradicted`, `unverified`), plus an overall state; only when
 *     the AI path resolved and the result is resolved (`buildVerification`).
 * All five are set here by the service from facts the service has. None is ever taken from the AI's
 * JSON (the AI's raw object IS the result object on AI-resolved paths, so `stripAiServiceFields`
 * removes the keys before anything else reads it, and `applyReasoningFields` clears them again before
 * writing the computed values). Displaying them changes neither `dispatch.ready`, the confirmation token,
 * nor any existing warning; `guidance` is the one existing field that may be written, and only when unset.
 *
 * The comparison behind `verification` does gate, but not through the field (OpenSpec change
 * hold-on-contradicted-verification, issue #347): the handler recomputes it after `applyReasoningFields`
 * (`compareReadingForDispatch`, the same `compareReading`) and adds VERIFICATION_CONTRADICTED, which withholds
 * dispatch, for a contradicted specification or service type, and the non-gating VERIFICATION_CONTRADICTED_ADVISORY
 * for a contradicted location (verificationContradictionWarnings in intent-resolution.ts). Two more checks gate
 * dispatch the same way (OpenSpec change close-contradicted-reading-gaps): a returned operation the deterministic
 * classifier contradicts (`operationContradictedForDispatch`, issue #378, design D1), which needs no reasoning block, so
 * it also covers read, destructive and specification-authoring operations, and adds an OPERATION_DIVERGENCE that refuses
 * override; and a request body that does not carry the identity its own result returns, where the deterministic path has
 * no value to compare it with (`inconsistentBodyFieldsForDispatch`, issue #388, design D3), which adds
 * REQUEST_BODY_INCONSISTENT. A third check closes the same gap for the identity itself (OpenSpec change
 * hold-spec-identity-outside-catalogue, issue #407, design D1): where the deterministic path has no specification, the
 * top-level specification id, key and IRI must together be one row of the specification catalogue the deterministic path
 * parsed (`specNotInCatalogueForDispatch`), else SPEC_NOT_IN_CATALOGUE is added. A fourth check closes the gap that one leaves
 * (OpenSpec change hold-service-type-outside-spec-domain, issue #430, design D1 to D3): when the triple IS one catalogue row, the
 * top-level service type must belong to the domain of a row those three values equal (`specServiceTypeDomainMismatchForDispatch`),
 * else SPEC_SERVICE_TYPE_DOMAIN_MISMATCH is added, so the two reasons never sit on one result.
 *
 * One non-gating warning is added as well: `DETERMINISTIC_PATH_PARTIAL`, appended to `warnings` when the
 * deterministic path resolved the query but only in part (`buildDeterministicPartialWarning`). It is not
 * in DISPATCH_GATING_WARNING_REASONS, so it cannot change the dispatch decision, and its message is a
 * static template over the three reasoning statuses: no query text and no AI text. The reason is owned
 * by the service the way the four fields are: a warning the AI writes with it is dropped (OpenSpec design
 * D8), so the result carries it only when the service adds it, and at most once.
 *
 * Every other warning reason the service computes is owned the same way (OpenSpec changes
 * drop-ai-forged-service-warning-reasons and service-own-submit-override-warning):
 * SERVICE_OWNED_WARNING_REASONS lists them, and a warning the AI writes with one of them is dropped from the
 * AI's JSON before the merge appends anything of the service's own, so the result carries such a reason only
 * when the service computed it. That includes NL_DRAFT_OVERRIDDEN (code SUBMIT_OVERRIDE), the report that an
 * explicit `submit: true` overrode a draft request in the text: the service writes it on every path
 * (applySubmitOverrideWarning in intent-resolution.ts) and the prompt no longer asks the AI for it. Warnings
 * the AI writes with any other reason (AI_SEMANTICALLY_REASONED, and reasons the service does not know) are
 * not affected.
 *
 * Pure functions with the deterministic resolver injected, so the logic is tested without a knowledge
 * base. The wiring (where the snapshot is taken, where the fields are applied) is in
 * intent-resolution.ts. Type-only imports from that module keep this one free of an import cycle.
 */
import type { Logger } from '../core/error-handling';
import { getOperationMeta } from './operation-catalogue';
import type { IntentResolutionResult, ResolutionError } from './intent-resolution';
import type { Specification } from './service-type-registry';

// The fields the AI-vs-deterministic divergence checks compare (reconcileTargetsFromRegex,
// reconcileConstraintsFromRegex, reconcilePreferencesFromRegex), shared with the verification below so
// a rewrite is never marked verified on a narrower comparison than the one that gates dispatch.
export const TARGETS_COMPARED_FIELDS = ['maxLatencyMs', 'minAvailabilityPercent', 'maxJitterMs', 'maxPacketLossPercent'] as const;
export const CONSTRAINTS_COMPARED_FIELDS = ['serviceClass', 'priority', 'redundancyRequired'] as const;
export const PREFERENCES_COMPARED_FIELDS = ['preferredAccessTechnology'] as const;

/** `requestBody.expression.expressionValue.context` as far as the compared preferences go. */
export type PreferencesContext = { preferences?: Partial<Record<(typeof PREFERENCES_COMPARED_FIELDS)[number], string>> };

export const SEMANTIC_AI_STATUSES = ['SUCCESS', 'FAILED', 'SKIPPED'] as const;
export const DETERMINISTIC_STATUSES = ['SUCCESS', 'FAILED'] as const;
export const OPERATION_STATUSES = ['MATCHED', 'DIVERGED'] as const;
export const SERVICE_TYPE_STATUSES = ['MATCHED', 'UNMATCHED'] as const;
export const LOCATION_STATUSES = ['GROUNDED', 'NOT_GROUNDED', 'ABSENT'] as const;

export interface ReasoningSummary {
  semanticAi: (typeof SEMANTIC_AI_STATUSES)[number];
  deterministic: (typeof DETERMINISTIC_STATUSES)[number];
  operation?: (typeof OPERATION_STATUSES)[number];
  serviceType: (typeof SERVICE_TYPE_STATUSES)[number];
  location: (typeof LOCATION_STATUSES)[number];
}

/**
 * The three states of the per-field verification (OpenSpec change verify-ai-reading-per-field, issue #236): the deterministic
 * path resolved the same value (`verified`), a different one (`contradicted`), or has no value for the field (`unverified`).
 */
export const VERIFICATION_STATES = ['verified', 'contradicted', 'unverified'] as const;
export type VerificationState = (typeof VERIFICATION_STATES)[number];

/** One state per compared field, and the overall state (`buildVerification`). Set by the service only. */
export interface ResolutionVerification {
  overall: VerificationState;
  operation: VerificationState;
  serviceType: VerificationState;
  location: VerificationState;
  specification: VerificationState;
}

/** What the AI path did: not run (no provider), rejected or failed, ran but unresolved, or resolved. */
export type AiOutcome = 'not-run' | 'failed' | 'unresolved' | 'resolved';

/**
 * A copy of the plain values of the deterministic result for the query as received, taken before the
 * merge can touch it. Each part is absent when the deterministic path stopped before establishing it.
 */
export interface DeterministicSnapshot {
  resolved: boolean;
  operation?: string;
  serviceTypeConfidence?: number;
  locationStatus?: NonNullable<IntentResolutionResult['entityConfidence']>['locationStatus'];
  /** Whether the query text names a location; the fallback for an absent `locationStatus`. */
  namesLocation: boolean;
  /**
   * The deterministic values the verification compares (`buildVerification`). Each is a non-empty string from a RESOLVED
   * result, else absent: a pass that did not complete is never evidence. The location id only when the knowledge base
   * grounded it: an unverified one is the phrase the user typed, kept for the downstream service to validate.
   */
  serviceType?: string;
  specId?: string;
  /**
   * The deterministic request body's `expression.iri`: the IRI of the specification the deterministic path chose, under the
   * same rule (OpenSpec change compare-request-body-ids-in-verification, issue #374, design D1, D5). Read from the body, not
   * looked up from `specId`, so the comparison is exact for that specification. The returned body's IRI is compared with it
   * only when it is present.
   */
  expressionIri?: string;
  /**
   * The deterministic request body's `intentSpecification.specKey`: the catalogue key of the specification the deterministic
   * path chose, under the same rule (OpenSpec change close-contradicted-reading-gaps, issue #391, design D2). Read from the
   * body, as the IRI is; the returned body's and top level's specKey are compared with it only when it is present.
   */
  specKey?: string;
  groundedLocationId?: string;
}

/**
 * Out-parameter written by doIntentResolution (same pattern and reason as ResolutionPathRef: that
 * function has many early returns) and read by the handler. Left unset on exits that carry no entity
 * resolution (missing or too-short input, a specification-authoring operation).
 */
export interface ReasoningContext {
  aiOutcome?: AiOutcome;
  /** The AI's raw `interpretedQuery`, unvalidated: it is sanitised before it can reach a result. */
  aiInterpretedQuery?: unknown;
  deterministic?: DeterministicSnapshot;
  /**
   * The specification catalogue rows the deterministic path parsed from the knowledge base for this request, from every domain
   * (OpenSpec change hold-spec-identity-outside-catalogue, issue #407, design D2): the evidence `specNotInCatalogue` compares
   * the AI's specification identity with. Absent when the deterministic path parsed no catalogue (no knowledge base chunk at
   * all, or an exit before the search), and then no row matches. The service's own parse, never AI text.
   */
  specCatalogue?: readonly Specification[];
  /**
   * The same catalogue grouped by domain, with each domain's service types (OpenSpec change hold-service-type-outside-spec-domain,
   * issue #430, design D3): the evidence `specServiceTypeDomainMismatch` pairs the AI's service type with the row it names. Written
   * at the site that writes `specCatalogue`, so it is present exactly when that is; absent for the same exits. The service's own
   * parse, never AI text.
   */
  specDomains?: readonly SpecDomain[];
}

/**
 * One knowledge-base domain as the deterministic path parsed it for a request: the chunks of one group (the name of each chunk's
 * uri parent directory, or one shared group for a uri with no directory), as `buildDomainContexts` groups them. `serviceTypes` are
 * the canonical service types the group's text declares plus its configured default service type when it has one, each exactly as
 * written (no case change, no trim); `rows` are the specification entries parsed from the group's text. No domain key is needed or
 * exposed: the check only asks whether one domain holds both a row and a service type.
 */
export interface SpecDomain {
  serviceTypes: readonly string[];
  rows: readonly Specification[];
}

/** Runs the deterministic path on a text without the AI path. */
export type DeterministicResolver = (text: string) => Promise<IntentResolutionResult>;

// ── Safe display text ────────────────────────────────────────────────────────

/**
 * Non-empty single line of at most 200 characters made only of letters, digits, spaces and
 * `. , % ' ’ - / ( ) & + : _ #`. It therefore holds no double quotation mark, backtick, angle bracket,
 * brace, square bracket or control character. It is the rule for the `interpretedQuery` field only:
 * `guidance` never carries this text. Anything else is omitted, never truncated or cleaned: a shortened
 * or edited rewrite could read as a different instruction.
 */
const SAFE_DISPLAY_TEXT = /^[\p{L}\p{N} .,%'’\-/()&+:_#]{1,200}$/u;

export function isSafeDisplayText(value: unknown): value is string {
  return typeof value === 'string' && SAFE_DISPLAY_TEXT.test(value) && value.trim().length > 0;
}

const foldForComparison = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The AI's raw rewrite, kept only when it is safe display text that differs from the query as
 * received (equal after trimming, collapsing whitespace and ignoring case counts as the same).
 */
export function sanitizeInterpretedQuery(raw: unknown, receivedQuery: string): string | undefined {
  if (!isSafeDisplayText(raw)) return undefined;
  if (foldForComparison(raw) === foldForComparison(receivedQuery)) return undefined;
  return raw;
}

// ── Trust boundary ───────────────────────────────────────────────────────────

const DETERMINISTIC_PATH_FAILED_REASON = 'DETERMINISTIC_PATH_FAILED';
/** Service-owned: only `buildDeterministicPartialWarning` produces it; the strip drops an AI-written one. */
const DETERMINISTIC_PATH_PARTIAL_REASON = 'DETERMINISTIC_PATH_PARTIAL';

/**
 * Every `warnings[].reason` the service computes itself, from facts the AI cannot see (the deterministic
 * path's result, the knowledge base, the merge branch), and never asks the AI to write (OpenSpec change
 * drop-ai-forged-service-warning-reasons, design D1; evidence in its design.md). A warning the AI writes
 * with one of them can only be an attempt to speak as the service, so it is dropped from the AI's JSON.
 * Matching is on the exact reason string.
 *
 * Deliberately NOT here: AI_SEMANTICALLY_REASONED (the prompt instructs the AI to write it). The override
 * report NL_DRAFT_OVERRIDDEN joined the set in service-own-submit-override-warning (design D4), once the
 * service computed it on every path and the prompt stopped asking the AI for it. Ownership is decided on the
 * reason alone, never the `code`: an AI entry with code SUBMIT_OVERRIDE, or reason SUBMIT_OVERRIDE (the old
 * prompt's name for the report), and any other reason is an unknown-reason note and passes through (design
 * D5). Adding a service warning reason elsewhere means adding it here: a unit test scans intent-resolution.ts
 * and fails on an unclassified reason, with no exemption list.
 */
export const SERVICE_OWNED_WARNING_REASONS: ReadonlySet<string> = new Set([
  // Dispatch-gating (DISPATCH_GATING_WARNING_REASONS in intent-resolution.ts).
  'OPERATION_DIVERGENCE',
  'LOCATION_DIVERGENCE',
  'PREFERENCE_DIVERGENCE',
  'TARGETS_DIVERGENCE',
  'CONSTRAINTS_DIVERGENCE',
  'DOMAIN_AMBIGUITY_DIVERGENCE',
  'LOCATION_NOT_GROUNDED',
  'AI_ONLY_UNCORROBORATED',
  // Non-gating: severity refinements, path status notes and knowledge-base hygiene.
  'AI_VALUE_UNCORROBORATED',
  'TARGET_QUALIFIER_UNPARSED',
  DETERMINISTIC_PATH_FAILED_REASON,
  'AI_PATH_FAILED',
  DETERMINISTIC_PATH_PARTIAL_REASON,
  'ALIAS_COLLISION',
  'SPEC_PATTERN_COLLISION',
  // The submit-override report (code SUBMIT_OVERRIDE): written by the service alone, on every path.
  'NL_DRAFT_OVERRIDDEN',
  // The per-field comparison of the returned reading (OpenSpec change hold-on-contradicted-verification, issue #347,
  // design D6): the hold on a contradicted specification or service type (dispatch-gating), and the advisory on a
  // contradicted location (non-gating; the operation since close-contradicted-reading-gaps, issue #378, is held by an
  // OPERATION_DIVERGENCE instead). Owned so the AI can neither forge the advisory nor pre-empt the hold. Not in POST_MERGE_WARNING_REASONS: the handler pushes both after applyReasoningFields' strips.
  'VERIFICATION_CONTRADICTED',
  'VERIFICATION_CONTRADICTED_ADVISORY',
  // A request body that does not carry the identity its own result returns, where the deterministic path has no value to
  // compare it with (OpenSpec change close-contradicted-reading-gaps, issue #388, design D5): dispatch-gating and refusing
  // override. Owned for the same reason, and likewise not in POST_MERGE_WARNING_REASONS: the handler pushes it after
  // applyReasoningFields' strips.
  'REQUEST_BODY_INCONSISTENT',
  // A specification identity (id, key and IRI) that is no single row of the specification catalogue, where the deterministic
  // path has no specification to compare it with (OpenSpec change hold-spec-identity-outside-catalogue, issue #407, design
  // D3): dispatch-gating and refusing override, like the entry above. Owned so the AI can neither forge nor pre-empt it, and
  // likewise not in POST_MERGE_WARNING_REASONS: the handler pushes it after applyReasoningFields' strips.
  'SPEC_NOT_IN_CATALOGUE',
  // A service type that is not one of the domain of the catalogue row the same result names, where the deterministic path has no
  // specification to compare it with (OpenSpec change hold-service-type-outside-spec-domain, issue #430, design D1): dispatch-gating
  // and refusing override, like the entry above, and mutually exclusive with it (it runs only when a row matched). Owned so the AI
  // can neither forge nor pre-empt it, and likewise not in POST_MERGE_WARNING_REASONS: the handler pushes it after
  // applyReasoningFields' strips.
  'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH',
]);

/**
 * The part of SERVICE_OWNED_WARNING_REASONS the service has not yet appended when `applyReasoningFields`
 * runs: only DETERMINISTIC_PATH_PARTIAL, which that function appends itself. The final result already holds
 * the service's own warnings of every other reason (the merge pushed them, and the handler added the
 * override report), so a strip of the final result must use this set, never the full one, or it would delete
 * the service's own gating warnings and its own override report (design D4).
 */
export const POST_MERGE_WARNING_REASONS: ReadonlySet<string> = new Set([DETERMINISTIC_PATH_PARTIAL_REASON]);

/** How many AI-written warnings were dropped, by reason; empty when none were. The keys are set members, never AI text. */
export type DroppedWarnings = Record<string, number>;

/**
 * The AI's parsed JSON is not a separate object from the result: the merge returns it and mutates it.
 * So the AI can write any key, including the five this module owns, and any `warnings[]` entry,
 * including one with a reason the service computes (SERVICE_OWNED_WARNING_REASONS: status notes and
 * divergence flags that the AI has no legitimate way to produce). Remove all of that in place; the caller
 * reads the raw `interpretedQuery` first if it wants to sanitise it.
 *
 * `warnings` is edited in place when it is an array, so its identity and the identity and order of the
 * entries that stay are kept: an entry is dropped only when it is an object whose `reason` is exactly a
 * member of `warningReasons`, whatever its message or shape, and entries that are not objects or carry any
 * other reason are never touched. The key is deleted when entries were dropped and none are left (an array
 * that was already empty stays as it is).
 *
 * `warningReasons` is the set to apply, and the caller must choose it for what it holds. The default, the
 * full set, is for the AI's own JSON, before the merge appends any warning of the service's. A result the
 * merge has already run over carries the service's own warnings, so it takes POST_MERGE_WARNING_REASONS.
 *
 * The top-level `operationCandidates` is the service's too: the one writer is the M4 block of
 * handleResolveIntentTool, which builds it from `operation.candidates` and only for an ambiguous operation
 * (OpenSpec strip-ai-operation-candidates-in-resolve-intent, issue #239 channel 6). The key is deleted under
 * every `warningReasons`, whatever its shape, because it is never read. That makes ORDER matter, the same way
 * the choice of set does: a strip of the final result that ran AFTER the M4 block would delete the service's own
 * list. Both strips run before it today (`applyReasoningFields`, called once per request, precedes M4), and
 * anything that writes the key must stay after that call.
 *
 * Returns how many warnings were dropped, per reason, so a caller that has a logger can say so. The reason
 * and the count are all a log line may carry: never the dropped entry or any part of it. Nothing is returned
 * or logged for a dropped `operationCandidates`: its content is the AI's text.
 */
export function stripAiServiceFields(aiJson: unknown, warningReasons: ReadonlySet<string> = SERVICE_OWNED_WARNING_REASONS): DroppedWarnings {
  if (typeof aiJson !== 'object' || aiJson === null || Array.isArray(aiJson)) return {};
  const target = aiJson as Record<string, unknown>;
  delete target.interpretedQuery;
  delete target.originalQuery;
  delete target.interpretedQueryVerified;
  delete target.reasoning;
  delete target.verification;
  delete target.operationCandidates;
  return dropServiceOwnedWarnings(target, warningReasons);
}

/** The reason of an entry that is an object carrying exactly one of `reasons`; undefined for anything else. */
function serviceOwnedReasonOf(entry: unknown, reasons: ReadonlySet<string>): string | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const reason = (entry as { reason?: unknown }).reason;
  return typeof reason === 'string' && reasons.has(reason) ? reason : undefined;
}

function dropServiceOwnedWarnings(target: Record<string, unknown>, reasons: ReadonlySet<string>): DroppedWarnings {
  const dropped: DroppedWarnings = {};
  const warnings = target.warnings;
  if (!Array.isArray(warnings)) return dropped;
  const kept: unknown[] = [];
  for (const entry of warnings) {
    const reason = serviceOwnedReasonOf(entry, reasons);
    if (reason === undefined) kept.push(entry);
    else dropped[reason] = (dropped[reason] ?? 0) + 1;
  }
  if (kept.length === warnings.length) return dropped;
  warnings.length = 0;
  for (const entry of kept) warnings.push(entry);
  if (kept.length === 0) delete target.warnings;
  return dropped;
}

/**
 * Says service-owned warnings were dropped from the AI's output: one line per reason, with the reason name
 * and the number, and nothing of the entries (their text is what an AI would use to speak as the service).
 * The reason is a member of the set that matched, never a string the AI wrote. Silent when nothing was
 * dropped. The existing log for malformed `warnings` entries prints them; this one must not.
 */
export function logDroppedServiceWarnings(logger: Logger, requestId: string, dropped: DroppedWarnings): void {
  for (const [reason, count] of Object.entries(dropped)) {
    if (count > 0) {
      logger.warn('AI wrote a warning with a service-owned reason — dropping it', { requestId, reason, dropped: count });
    }
  }
}

// ── Reasoning summary ────────────────────────────────────────────────────────

/** A non-empty string, or undefined for anything else. */
const nonEmptyString = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/**
 * The value at `path` inside `value`, read only through objects that are not null and not arrays; undefined as soon as a step
 * is anything else. It never throws, whatever JSON `value` is: an AI-written request body is not schema-checked (issue #374,
 * design D5).
 */
function valueAt(value: unknown, path: readonly string[]): unknown {
  let node = value;
  for (const key of path) {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/** Where a request body carries its own copy of the specification id, specKey and IRI, and of the service type. */
const BODY_SPEC_ID_PATH = ['intentSpecification', 'id'] as const;
const BODY_SPEC_KEY_PATH = ['intentSpecification', 'specKey'] as const;
const BODY_IRI_PATH = ['expression', 'iri'] as const;
const BODY_SERVICE_TYPE_PATH = ['expression', 'expressionValue', 'context', 'constraints', 'serviceType'] as const;

export function snapshotDeterministic(result: IntentResolutionResult, namesLocation: boolean): DeterministicSnapshot {
  const serviceTypeConfidence = result.entityConfidence?.serviceType;
  const resolved = result.resolved === true;
  const locationStatus = result.entityConfidence?.locationStatus;
  return {
    resolved,
    operation: result.operation?.operation,
    serviceTypeConfidence: typeof serviceTypeConfidence === 'number' ? serviceTypeConfidence : undefined,
    locationStatus,
    namesLocation,
    serviceType: resolved ? nonEmptyString(result.constraints?.serviceType) : undefined,
    specId: resolved ? nonEmptyString(result.specification?.specId) : undefined,
    expressionIri: resolved ? nonEmptyString(valueAt(result.requestBody, BODY_IRI_PATH)) : undefined,
    specKey: resolved ? nonEmptyString(valueAt(result.requestBody, BODY_SPEC_KEY_PATH)) : undefined,
    groundedLocationId: resolved && locationStatus === 'grounded' ? nonEmptyString(result.constraints?.locationId) : undefined,
  };
}

/**
 * Operations that author or edit a specification: they carry no entity resolution, so no reasoning block, and no Intent body, so
 * none of the comparisons of an Intent body's identity copies. `replaceDraft` is one (issue #403): its body is a specification-draft
 * body, which carries no `intentSpecification`, `expression.iri` or context `serviceType` to compare.
 *
 * Exported for validateAIResolvedResult (issue #493): the top-level `specification` and `constraints.serviceType` of an AI answer are
 * read, after its ingress, by the comparisons this set skips and by nothing else that decides a hold or a dispatch, so an answer for
 * one of these operations needs neither. One definition, so a comparison that starts to run for one of them also ends its exemption.
 */
export const SPECIFICATION_AUTHORING_OPERATIONS: ReadonlySet<string> = new Set(['createSpecification', 'authorSpecDraft', 'replaceDraft']);

function locationStatusOf(snapshot: DeterministicSnapshot): ReasoningSummary['location'] {
  switch (snapshot.locationStatus) {
    case 'grounded':
      return 'GROUNDED';
    case 'unverified':
      return 'NOT_GROUNDED';
    case 'absent':
      return 'ABSENT';
    default:
      // The deterministic path stopped before establishing a status: read the text, failing closed
      // (a named location that was never verified is not grounded).
      return snapshot.namesLocation ? 'NOT_GROUNDED' : 'ABSENT';
  }
}

/**
 * Whether the returned operation is one that carries no entity resolution because it only reads or deletes. The class
 * is the one the operation catalogue gives the operation, never the `operationClass` label on the returned object: an AI
 * operation kept with a broken class carries the label `unknown` whatever its operation is (OpenSpec changes
 * check-ai-operation-object-in-resolve-intent and keep-ai-operation-on-broken-core-fields), and a label is the caller's
 * text where the catalogue is the service's. The label decides only for an operation the catalogue does not hold
 * (`unknown`, whatever else), where it is all there is. For every result the service writes honestly the two are the same
 * value, so nothing changes for them (OpenSpec change summary-uses-catalogue-class-and-dry-run-status, issue #285).
 */
function isReadOrDestructive(operation: string, label: string): boolean {
  const operationClass = getOperationMeta(operation as Parameters<typeof getOperationMeta>[0])?.safetyClass ?? label;
  return operationClass === 'read' || operationClass === 'destructive';
}

/**
 * Which resolution paths succeeded (design Decision 2). Returns undefined when the intent did not go
 * through entity resolution: no snapshot (missing or too-short input), a read or destructive operation
 * (by the catalogue class of the operation, `isReadOrDestructive`), or the authoring of a specification.
 */
export function buildReasoningSummary(
  aiOutcome: AiOutcome,
  snapshot: DeterministicSnapshot | undefined,
  finalResult: IntentResolutionResult
): ReasoningSummary | undefined {
  if (!snapshot) return undefined;
  const returnedOperation = finalResult.operation;
  if (returnedOperation) {
    const { operationClass, operation } = returnedOperation;
    if (isReadOrDestructive(operation, operationClass) || SPECIFICATION_AUTHORING_OPERATIONS.has(operation)) return undefined;
  }

  const semanticAi: ReasoningSummary['semanticAi'] = aiOutcome === 'not-run' ? 'SKIPPED' : aiOutcome === 'resolved' ? 'SUCCESS' : 'FAILED';
  // MATCHED needs a determined deterministic operation: 'unknown' is what the classifier returns when it
  // finds no verb, and two 'unknown's must not count as agreeing. An absent one fails closed too.
  const deterministicOperation = snapshot.operation;
  const operation: ReasoningSummary['operation'] = returnedOperation
    ? deterministicOperation !== undefined && deterministicOperation !== 'unknown' && deterministicOperation === returnedOperation.operation
      ? 'MATCHED'
      : 'DIVERGED'
    : undefined;
  // Above 0 counts a partial alias (0.7) as matched; absent (the path stopped first) is unmatched.
  const serviceType: ReasoningSummary['serviceType'] = (snapshot.serviceTypeConfidence ?? 0) > 0 ? 'MATCHED' : 'UNMATCHED';
  const location = locationStatusOf(snapshot);
  const deterministic: ReasoningSummary['deterministic'] =
    snapshot.resolved && operation === 'MATCHED' && serviceType === 'MATCHED' && location === 'GROUNDED' ? 'SUCCESS' : 'FAILED';

  return { semanticAi, deterministic, ...(operation ? { operation } : {}), serviceType, location };
}

// ── Partial deterministic resolution ─────────────────────────────────────────

/**
 * The warning that names a deterministic path which resolved the query only in part (OpenSpec change
 * warn-partial-deterministic-and-show-original-query, design D2 to D5). Returned, never pushed: this
 * module cannot import the private `pushWarning` without an import cycle, so the caller appends it.
 *
 * Built only when ALL hold: the final result is resolved, the deterministic result for the query as
 * received was resolved, `reasoning.deterministic` is FAILED (an operation DIVERGED, a service type
 * UNMATCHED or a location not GROUNDED), and DETERMINISTIC_PATH_FAILED is not already on the result
 * (that reason means the deterministic path resolved nothing; the two never appear together). With no
 * reasoning block or no snapshot there is nothing to call partial.
 *
 * Non-gating by design: it is not in DISPATCH_GATING_WARNING_REASONS and its message does not say
 * dispatch is withheld. The message is a static template over the three status enums the service
 * computed, so no character of the query and none of the AI's output can reach it.
 */
export function buildDeterministicPartialWarning(
  reasoning: ReasoningSummary | undefined,
  snapshot: DeterministicSnapshot | undefined,
  result: IntentResolutionResult
): ResolutionError | undefined {
  if (!reasoning || !snapshot) return undefined;
  if (result.resolved !== true || !snapshot.resolved) return undefined;
  if (reasoning.deterministic !== 'FAILED') return undefined;
  if (result.warnings?.some((warning) => warning.reason === DETERMINISTIC_PATH_FAILED_REASON)) return undefined;
  return {
    code: 'VALIDATION_WARNING',
    reason: DETERMINISTIC_PATH_PARTIAL_REASON,
    message: `Deterministic resolution only partly succeeded (operation: ${reasoning.operation ?? 'not determined'}, service type: ${reasoning.serviceType}, location: ${reasoning.location}); it did not confirm this result on its own.`,
    httpStatus: 200,
  };
}

// ── Per-field verification of the returned reading ───────────────────────────

/** One field: no deterministic value is `unverified`; otherwise the same string is `verified`, anything else `contradicted`. */
function fieldState(returned: unknown, deterministic: string | undefined): VerificationState {
  if (deterministic === undefined) return 'unverified';
  return returned === deterministic ? 'verified' : 'contradicted';
}

/**
 * One field the result carries in several places (issue #374, design D1, D2): no deterministic value for the field is
 * `unverified`, whatever the copies; otherwise `verified` when every copy is the same string as the deterministic value it is
 * compared with, and `contradicted` when any is not. A pair whose deterministic value is absent is not compared (the IRI, when
 * the deterministic body carries none).
 */
function copiesState(deterministic: string | undefined, copies: ReadonlyArray<readonly [returned: unknown, deterministic: string | undefined]>): VerificationState {
  if (deterministic === undefined) return 'unverified';
  const compared = copies.filter(([, value]) => value !== undefined);
  return compared.every(([returned, value]) => returned === value) ? 'verified' : 'contradicted';
}

/**
 * The per-field verification (OpenSpec change verify-ai-reading-per-field, issue #236, design D2 to D5): the reading the
 * result returns, after the merge, compared field by field with the deterministic result for the query as received.
 *
 *   operation      `operation.operation`        the classifier's operation, resolved or not; none when absent or `unknown`
 *   serviceType    `constraints.serviceType`    the deterministic `constraints.serviceType` (resolved results only)
 *                  `requestBody.expression.expressionValue.context.constraints.serviceType`   the same
 *   location       `constraints.locationId`     the deterministic one, only when the knowledge base grounded it
 *   specification  `specification.specId`       the deterministic `specification.specId` (resolved results only)
 *                  `requestBody.intentSpecification.id`                                       the same
 *                  `requestBody.expression.iri`   the deterministic `requestBody.expression.iri`, only when it has one
 *                  `specification.specKey`      the deterministic `requestBody.intentSpecification.specKey`, only when it
 *                  `requestBody.intentSpecification.specKey`    has one (issue #391, design D2)
 *
 * Every copy of the service type and the specification that the request body carries is compared, as well as the top-level
 * one (OpenSpec change compare-request-body-ids-in-verification, issue #374, design D1): the body is what the signed verdict
 * binds and dispatchIntent sends, and on an AI path it is the AI's own JSON, which nothing syncs with the top level. Exact
 * string equality: the values are identifiers. The returned side is strict: a missing, empty or non-string copy, or one under
 * a parent that is not an object, against a deterministic value is `contradicted` (design D2). A field with no deterministic
 * value is `unverified` whatever its copies (design D4). `overall` is `contradicted` when any field is, `verified` when all
 * four are, otherwise `unverified`.
 *
 * Returns undefined unless the result carries `reasoning` (so went through entity resolution), the AI path resolved
 * (`semanticAi` SUCCESS) and the result is resolved (`resolved === true`). With no AI, or an AI path that failed, the result
 * is the deterministic one and there is no AI reading to verify; an unresolved result is not a reading to act on (design D5).
 * Once eligible, the object is `compareReading(snapshot, result)`.
 *
 * The displayed field is never read by the dispatch decision, the M4 block or dispatchIntent. Whether a field is
 * contradicted does gate since issue #347 (OpenSpec change hold-on-contradicted-verification, design D5), through the same
 * `compareReading`, recomputed by `compareReadingForDispatch` after this step: a throw in the display step deletes the key,
 * and must not drop the hold.
 */
export function buildVerification(
  reasoning: ReasoningSummary | undefined,
  snapshot: DeterministicSnapshot | undefined,
  result: IntentResolutionResult
): ResolutionVerification | undefined {
  if (!hasResolvedAiReading(reasoning, snapshot) || result.resolved !== true) return undefined;
  return compareReading(snapshot, result);
}

/** Eligibility shared by buildVerification and compareReadingForDispatch, apart from how `resolved` is tested. */
function hasResolvedAiReading(reasoning: ReasoningSummary | undefined, snapshot: DeterministicSnapshot | undefined): snapshot is DeterministicSnapshot {
  return reasoning !== undefined && snapshot !== undefined && reasoning.semanticAi === 'SUCCESS';
}

/**
 * The operation field (the table above): the returned `operation.operation` against the classifier's operation, which is no
 * value when absent, empty or `unknown`. Shared by compareReading and operationContradictedForDispatch (OpenSpec change
 * close-contradicted-reading-gaps, issue #378, design D1), so the displayed `verification.operation` is `contradicted`
 * exactly where that hold fires, wherever the verification exists. Pure.
 */
export function compareOperation(snapshot: DeterministicSnapshot, result: IntentResolutionResult): VerificationState {
  const deterministicOperation = snapshot.operation === 'unknown' ? undefined : nonEmptyString(snapshot.operation);
  return fieldState(result.operation?.operation, deterministicOperation);
}

/**
 * The four field comparisons and the overall state (the table above), with no eligibility check (OpenSpec change
 * hold-on-contradicted-verification, design D5). The service type and the specification are compared in every copy the
 * result carries, the top-level one and those in the request body (issue #374, design D1, D2, D5), the specKey included
 * (issue #391, design D2): the body is read defensively (valueAt), so no JSON shape of it can throw, and a copy it does not
 * carry as a string is a difference. Pure: it reads the snapshot and the result and changes neither, and does no I/O and no
 * logging. Both the displayed `verification` (buildVerification) and the hold (compareReadingForDispatch) come from it, so
 * they cannot disagree on a field (design D3); the operation field is compareOperation, the same test the operation hold uses.
 */
export function compareReading(snapshot: DeterministicSnapshot, result: IntentResolutionResult): ResolutionVerification {
  const body: unknown = result.requestBody;
  const fields = {
    operation: compareOperation(snapshot, result),
    serviceType: copiesState(snapshot.serviceType, [
      [result.constraints?.serviceType, snapshot.serviceType],
      [valueAt(body, BODY_SERVICE_TYPE_PATH), snapshot.serviceType],
    ]),
    location: fieldState(result.constraints?.locationId, snapshot.groundedLocationId),
    specification: copiesState(snapshot.specId, [
      [result.specification?.specId, snapshot.specId],
      [valueAt(body, BODY_SPEC_ID_PATH), snapshot.specId],
      [valueAt(body, BODY_IRI_PATH), snapshot.expressionIri],
      [result.specification?.specKey, snapshot.specKey],
      [valueAt(body, BODY_SPEC_KEY_PATH), snapshot.specKey],
    ]),
  };
  const states = Object.values(fields);
  const overall: VerificationState = states.includes('contradicted')
    ? 'contradicted'
    : states.every((state) => state === 'verified') ? 'verified' : 'unverified';
  return { overall, ...fields };
}

/**
 * The comparison the dispatch decision acts on (OpenSpec change hold-on-contradicted-verification, issue #347, design D5):
 * recomputed from the reasoning context and the final result, never read from `result.verification`, which the display step
 * deletes when it throws. Eligible as buildVerification is (an entity-resolution result whose AI path resolved), except that
 * `resolved` is tested as evaluateDispatchGate tests it, truthy, so a truthy non-boolean `resolved` the gate would pass is
 * still compared, though it carries no displayed `verification`. Then the same compareReading. Undefined when there is no AI
 * reading to compare (no AI outcome recorded, no snapshot, no reasoning block, an AI path that did not resolve) or the result
 * is not resolved. Pure: buildReasoningSummary and compareReading do no I/O and no logging, and the result is neither changed
 * nor copied. A throw here (a catalogue failure inside buildReasoningSummary) reaches the handler's catch: no dispatch.
 */
export function compareReadingForDispatch(context: ReasoningContext, result: IntentResolutionResult): ResolutionVerification | undefined {
  const snapshot = dispatchReadingSnapshot(context, result);
  return snapshot ? compareReading(snapshot, result) : undefined;
}

/** compareReadingForDispatch's eligibility: the snapshot to compare with, or undefined when there is no AI reading to compare. */
function dispatchReadingSnapshot(context: ReasoningContext, result: IntentResolutionResult): DeterministicSnapshot | undefined {
  const { aiOutcome, deterministic } = context;
  if (aiOutcome === undefined) return undefined;
  const reasoning = buildReasoningSummary(aiOutcome, deterministic, result);
  if (!hasResolvedAiReading(reasoning, deterministic) || !result.resolved) return undefined;
  return deterministic;
}

/**
 * Whether the deterministic classifier contradicts the operation the result returns, for the dispatch decision (OpenSpec
 * change close-contradicted-reading-gaps, issue #378, design D1). True only when ALL hold: the AI path resolved, a snapshot of
 * the deterministic result was taken, the result is resolved as evaluateDispatchGate tests it (truthy), and compareOperation
 * is `contradicted` (the classifier has a concrete operation, not absent, empty or `unknown`, and the returned one is anything
 * else). Unlike compareReadingForDispatch it needs no reasoning block: a read, destructive or specification-authoring
 * operation carries none, and the operation is the field that decides what is sent. The deterministic result need not have
 * resolved: the classifier's operation is evidence on its own. Pure: it reads the context and the result and changes neither.
 */
export function operationContradictedForDispatch(context: ReasoningContext, result: IntentResolutionResult): boolean {
  const { aiOutcome, deterministic } = context;
  if (aiOutcome !== 'resolved' || deterministic === undefined || !result.resolved) return false;
  return compareOperation(deterministic, result) === 'contradicted';
}

/** A field whose request-body copies inconsistentBodyFields compares with the result's own top level. */
export type BodyConsistencyField = 'specification' | 'serviceType';

/** Each request-body copy and the top-level value it must equal, per field (issue #388, design D3). */
const BODY_CONSISTENCY_PAIRS: ReadonlyArray<{ field: BodyConsistencyField; body: readonly string[]; top: readonly string[] }> = [
  { field: 'specification', body: BODY_SPEC_ID_PATH, top: ['specification', 'specId'] },
  { field: 'specification', body: BODY_SPEC_KEY_PATH, top: ['specification', 'specKey'] },
  { field: 'specification', body: BODY_IRI_PATH, top: ['specification', 'expressionIri'] },
  { field: 'serviceType', body: BODY_SERVICE_TYPE_PATH, top: ['constraints', 'serviceType'] },
];

/** A pair agrees only when both copies are the same non-empty string. */
const sameNonEmptyString = (left: unknown, right: unknown): boolean => nonEmptyString(left) !== undefined && left === right;

/**
 * The fields whose request-body copies disagree with the result's own top level, where the deterministic path has no value
 * for the field (OpenSpec change close-contradicted-reading-gaps, issue #388, design D3), in the order specification, service
 * type. A field is compared only when `snapshot.specId` (the specification) or `snapshot.serviceType` (the service type) is
 * undefined, whatever `snapshot.resolved` says: a field with a deterministic value is compareReading's. It is then named when
 * any of its pairs is not the same non-empty string on both sides:
 *
 *   specification  `requestBody.intentSpecification.id`        `specification.specId`
 *                  `requestBody.intentSpecification.specKey`   `specification.specKey`
 *                  `requestBody.expression.iri`                 `specification.expressionIri`
 *   serviceType    `requestBody.expression.expressionValue.context.constraints.serviceType`   `constraints.serviceType`
 *
 * Both sides are read with valueAt, so no JSON shape of the AI's body or top level can throw; a missing, empty or non-string
 * copy, or one under a parent that is not an object, is a difference. Pure: no I/O, no logging, and nothing is changed.
 */
export function inconsistentBodyFields(snapshot: DeterministicSnapshot, result: IntentResolutionResult): BodyConsistencyField[] {
  const compared: Record<BodyConsistencyField, boolean> = {
    specification: snapshot.specId === undefined,
    serviceType: snapshot.serviceType === undefined,
  };
  const fields: BodyConsistencyField[] = [];
  for (const { field, body, top } of BODY_CONSISTENCY_PAIRS) {
    if (!compared[field] || fields.includes(field)) continue;
    if (!sameNonEmptyString(valueAt(result.requestBody, body), valueAt(result, top))) fields.push(field);
  }
  return fields;
}

/**
 * inconsistentBodyFields for the dispatch decision (issue #388, design D3), with compareReadingForDispatch's eligibility: an
 * entity-resolution result whose AI path resolved and that the gate treats as resolved. Not eligible: none. A read, destructive
 * or specification-authoring operation carries no reasoning block, so it is never compared: it sends no Intent body.
 */
export function inconsistentBodyFieldsForDispatch(context: ReasoningContext, result: IntentResolutionResult): BodyConsistencyField[] {
  const snapshot = dispatchReadingSnapshot(context, result);
  return snapshot ? inconsistentBodyFields(snapshot, result) : [];
}

/**
 * Whether the result's specification identity is no single row of the specification catalogue, where the deterministic path has
 * no specification to compare it with (OpenSpec change hold-spec-identity-outside-catalogue, issue #407, design D1). The
 * per-field verification compares the identity only against a deterministic value, and inconsistentBodyFields only compares
 * each body copy with the result's own top level, so a triple that mixes catalogue rows, or no row has, written the same in
 * both places, was compared with nothing.
 *
 * Compared only when `snapshot.specId` is undefined, whatever `snapshot.resolved` says (a field with a deterministic value is
 * compareReading's). Then the TOP-LEVEL `specification.specId`, `specification.specKey` and `specification.expressionIri` must
 * equal ONE row's `specId`, `specKey` and `iri`, all three, by `===` on strings: no trimming, no change of case (the rule of
 * issues #374 and #391 for the same values, and IC-MS authorises by the exact specKey). True, held, when none does. A missing,
 * empty or non-string value, a `specification` that is not an object, and values taken from two rows are each a difference
 * of this function (it does not throw on any of them). Through the handler, though, a missing or empty (any falsy) `specId` and
 * a non-object `specification` never reach it: its ingress (validateAIResolvedResult) drops that answer as
 * INCOMPLETE_AI_RESPONSE first, so those shapes are reachable only by calling the function directly; a missing, empty or
 * non-string `specKey` or `expressionIri`, and a truthy non-string `specId`, do reach it. An absent or empty catalogue has no
 * row to match, so it is held too. The request body is not compared: a body copy that differs from the top level is
 * inconsistentBodyFields' (so one result may carry both holds), and one that equals it is then the top-level triple.
 *
 * The top level is read with valueAt, so no JSON shape can throw. Pure: no I/O, no logging, and no value of the result or the
 * rows is returned (a boolean), so none can reach a message.
 */
export function specNotInCatalogue(snapshot: DeterministicSnapshot, result: IntentResolutionResult, catalogue: readonly Specification[] | undefined): boolean {
  if (snapshot.specId !== undefined) return false;
  const specId = nonEmptyString(valueAt(result, ['specification', 'specId']));
  const specKey = nonEmptyString(valueAt(result, ['specification', 'specKey']));
  const iri = nonEmptyString(valueAt(result, ['specification', 'expressionIri']));
  if (specId === undefined || specKey === undefined || iri === undefined) return true;
  return !(catalogue ?? []).some((row) => row.specId === specId && row.specKey === specKey && row.iri === iri);
}

/**
 * specNotInCatalogue for the dispatch decision (issue #407, design D1), with the eligibility of inconsistentBodyFieldsForDispatch
 * (dispatchReadingSnapshot): an entity-resolution result whose AI path resolved and that the gate treats as resolved, compared
 * with the rows the deterministic path parsed (`context.specCatalogue`). Not eligible: false. A read, destructive or
 * specification-authoring operation carries no reasoning block, so it is never checked: it sends no Intent body. A result
 * both paths resolved with a specification is not checked either: compareReading compares it, and a differing triple is
 * VERIFICATION_CONTRADICTED.
 */
export function specNotInCatalogueForDispatch(context: ReasoningContext, result: IntentResolutionResult): boolean {
  const snapshot = dispatchReadingSnapshot(context, result);
  return snapshot ? specNotInCatalogue(snapshot, result, context.specCatalogue) : false;
}

/**
 * Whether the result's service type does not belong to the domain of the catalogue row its specification names, where the
 * deterministic path has no specification to compare it with (OpenSpec change hold-service-type-outside-spec-domain, issue #430,
 * design D2). specNotInCatalogue only asks that the triple be one row, and the per-field verification only compares the service
 * type with a deterministic value, so a row of one domain paired with a service type of another, written the same in both copies,
 * was compared with nothing.
 *
 * Compared only when `snapshot.specId` is undefined, whatever `snapshot.resolved` says (a field with a deterministic value is
 * compareReading's), and only when the TOP-LEVEL `specification.specId`, `specification.specKey` and `specification.expressionIri`
 * ARE one row of `catalogue` (all three, `===` on strings): where none is, SPEC_NOT_IN_CATALOGUE holds the result, and this
 * returns false so the two reasons never sit on one result. A missing, empty or non-string value of the triple, and an absent or
 * empty catalogue, therefore return false too.
 *
 * Then the result is held (true) unless SOME domain holds both that row, by the same `===` on the three values, and the result's
 * top-level `constraints.serviceType` among its `serviceTypes`, by `===` as well: no trimming, no change of case, no alias
 * resolution (the rule of issues #374, #391 and #407 for the same kind of value). The pairing is one domain's: a row of one
 * domain with a service type only another declares is held, a service type that several domains declare or a row that several
 * hold needs no special case, and a domain that holds the row without the type does not become one that has it. A missing,
 * empty or non-string service type, and a `constraints` that is not an object, are each a difference of this function (it does not
 * throw on any of them). Through the handler a missing or empty (any falsy) service type never reaches it: its ingress
 * (validateAIResolvedResult) drops that answer as INCOMPLETE_AI_RESPONSE first; a truthy non-string one does reach it. If a row
 * matched but `domains` is absent or empty, the result is held (fail closed): the two are written at the same site, so it
 * happens only for a hand-built context.
 *
 * The request body is not compared: a body copy that differs from the top level is inconsistentBodyFields' (so one result may
 * carry both holds). The top level is read with valueAt, so no JSON shape can throw. Pure: no I/O, no logging, and no value of the
 * result or the domains is returned (a boolean), so none can reach a message.
 */
export function specServiceTypeDomainMismatch(
  snapshot: DeterministicSnapshot,
  result: IntentResolutionResult,
  catalogue: readonly Specification[] | undefined,
  domains: readonly SpecDomain[] | undefined
): boolean {
  if (snapshot.specId !== undefined) return false;
  const specId = nonEmptyString(valueAt(result, ['specification', 'specId']));
  const specKey = nonEmptyString(valueAt(result, ['specification', 'specKey']));
  const iri = nonEmptyString(valueAt(result, ['specification', 'expressionIri']));
  if (specId === undefined || specKey === undefined || iri === undefined) return false;
  const isNamedRow = (row: Specification): boolean => row.specId === specId && row.specKey === specKey && row.iri === iri;
  if (!(catalogue ?? []).some(isNamedRow)) return false;
  const serviceType = nonEmptyString(valueAt(result, ['constraints', 'serviceType']));
  if (serviceType === undefined) return true;
  return !(domains ?? []).some((domain) => domain.rows.some(isNamedRow) && domain.serviceTypes.includes(serviceType));
}

/**
 * specServiceTypeDomainMismatch for the dispatch decision (issue #430, design D3), with the eligibility of
 * specNotInCatalogueForDispatch (dispatchReadingSnapshot): an entity-resolution result whose AI path resolved and that the gate
 * treats as resolved, compared with the rows and the per-domain data the deterministic path parsed (`context.specCatalogue` and
 * `context.specDomains`). Not eligible: false. A read, destructive or specification-authoring operation carries no reasoning
 * block, so it is never checked: it sends no Intent body. A result both paths resolved with a specification is not checked
 * either: compareReading compares its service type, and a differing one is VERIFICATION_CONTRADICTED.
 */
export function specServiceTypeDomainMismatchForDispatch(context: ReasoningContext, result: IntentResolutionResult): boolean {
  const snapshot = dispatchReadingSnapshot(context, result);
  return snapshot ? specServiceTypeDomainMismatch(snapshot, result, context.specCatalogue, context.specDomains) : false;
}

// ── Verification of the rewrite ──────────────────────────────────────────────

const preferencesOf = (result: IntentResolutionResult): PreferencesContext['preferences'] =>
  (result.requestBody as { expression?: { expressionValue?: { context?: PreferencesContext } } } | undefined)?.expression?.expressionValue?.context?.preferences;

/**
 * Whether the deterministic result of the rewrite (`candidate`) agrees with the returned result: it
 * resolved, grounded its location, and has the same operation (a determined one), specification,
 * location, and the same value for every compared target, constraint and preference. Strict: a value
 * present on one side only is a difference, which can only turn "proceed" into "re-send".
 */
export function compareForVerification(candidate: IntentResolutionResult, finalResult: IntentResolutionResult): boolean {
  if (!candidate.resolved) return false;
  if (candidate.entityConfidence?.locationStatus !== 'grounded') return false;

  const operation = candidate.operation?.operation;
  if (!operation || operation === 'unknown' || operation !== finalResult.operation?.operation) return false;

  const specId = candidate.specification?.specId;
  if (!specId || specId !== finalResult.specification?.specId) return false;

  const locationId = candidate.constraints?.locationId;
  if (!locationId || locationId !== finalResult.constraints?.locationId) return false;

  if (TARGETS_COMPARED_FIELDS.some((field) => candidate.targets?.[field] !== finalResult.targets?.[field])) return false;
  if (CONSTRAINTS_COMPARED_FIELDS.some((field) => candidate.constraints?.[field] !== finalResult.constraints?.[field])) return false;
  const candidatePreferences = preferencesOf(candidate);
  const finalPreferences = preferencesOf(finalResult);
  return !PREFERENCES_COMPARED_FIELDS.some((field) => candidatePreferences?.[field] !== finalPreferences?.[field]);
}

/**
 * One deterministic pass over the rewrite, compared with the returned result. Never throws: any
 * failure (a knowledge base that cannot be read, say) is "not verified", and the request goes on.
 */
export async function verifyInterpretedQuery(
  rewrite: string,
  finalResult: IntentResolutionResult,
  resolveDeterministic: DeterministicResolver,
  logger: Logger,
  requestId: string
): Promise<boolean> {
  try {
    return compareForVerification(await resolveDeterministic(rewrite.trim()), finalResult);
  } catch (error) {
    // The rewrite itself is not logged.
    logger.warn('Interpreted query could not be verified deterministically; reporting it as not verified', {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// ── Guidance ─────────────────────────────────────────────────────────────────

/**
 * The two sentences fixed by the spec (resolution-reasoning-summary). They are constants, identical for
 * every query and every rewrite: no character of the received query and none of the AI's output may
 * reach `guidance`, which a calling agent is likely to read as the service's own instruction. The
 * rewrite is available to the caller only as the `interpretedQuery` field. The unverified sentence
 * never mentions override:true.
 */
const VERIFIED_GUIDANCE =
  'Your query was semantically reasoned to the reading in interpretedQuery, which also resolves deterministically. Proceed with it (dispatch with override:true), or re-send the query.';
const UNVERIFIED_GUIDANCE =
  'Your query was semantically reasoned to a different reading, but that reading could not be verified deterministically. Please re-send the query.';

export function buildInterpretedGuidance(verified: boolean): string {
  return verified ? VERIFIED_GUIDANCE : UNVERIFIED_GUIDANCE;
}

/**
 * Whether dispatchIntent would accept override:true for this operation: the two conditions it rejects
 * on (src/tools/dispatch-intent.ts), operation confidence 0 (undefined reads as 0) or a non-empty list
 * of candidate operations. A result with no operation is rejected there as well (NO_OPERATION).
 */
function overrideCanLiftDispatch(result: IntentResolutionResult): boolean {
  const operation = result.operation;
  if (!operation) return false;
  if ((operation.confidence ?? 0) === 0) return false;
  return !(Array.isArray(operation.candidates) && operation.candidates.length > 0);
}

/**
 * Called after the dispatch decision. `withheldByGate` is true when dispatch is not ready because a
 * dispatch-gating warning withholds it. Writes one of the two fixed sentences only for a result that has
 * a rewrite and whose operation `override:true` can lift, and never over existing guidance. It reads
 * neither the received query nor the rewrite's text, only whether a rewrite exists and was verified.
 */
export function applyInterpretedGuidance(result: IntentResolutionResult, withheldByGate: boolean): void {
  if (!withheldByGate || result.guidance || result.interpretedQuery === undefined) return;
  if (!overrideCanLiftDispatch(result)) return;
  result.guidance = buildInterpretedGuidance(result.interpretedQueryVerified === true);
}

// ── Wiring entry point ───────────────────────────────────────────────────────

/**
 * Writes `reasoning`, `verification`, `interpretedQuery`, `originalQuery` and `interpretedQueryVerified` onto the
 * final result, and appends the non-gating DETERMINISTIC_PATH_PARTIAL warning when it applies. Clears the five
 * keys and any AI-written DETERMINISTIC_PATH_PARTIAL warning first, so nothing the AI put there can
 * survive whichever path produced the result, and the only such warning left is the one added below.
 *
 * Only POST_MERGE_WARNING_REASONS is stripped here, not the full set of service-owned reasons: this runs
 * on the final result, which by now legitimately carries the service's own warnings of every other reason.
 * The AI's warnings under those were dropped earlier, on the AI's JSON, before the merge (validateAIResolvedResult).
 *
 * Display only: on any error the five keys are omitted and the request goes on. So nothing that gates is decided
 * here. The hold on a contradicted specification or service type, and the advisory on a contradicted location
 * (OpenSpec change hold-on-contradicted-verification, issue #347), are added by the handler after this returns, from
 * compareReadingForDispatch, which recomputes the comparison and never reads `verification`. So are the holds of
 * close-contradicted-reading-gaps: the OPERATION_DIVERGENCE on a contradicted operation the merge did not report
 * (operationContradictedForDispatch, issue #378), REQUEST_BODY_INCONSISTENT (inconsistentBodyFieldsForDispatch, #388),
 * SPEC_NOT_IN_CATALOGUE (specNotInCatalogueForDispatch, #407) and SPEC_SERVICE_TYPE_DOMAIN_MISMATCH
 * (specServiceTypeDomainMismatchForDispatch, #430).
 */
export async function applyReasoningFields(
  result: IntentResolutionResult,
  context: ReasoningContext,
  receivedQuery: string,
  resolveDeterministic: DeterministicResolver,
  logger: Logger,
  requestId: string
): Promise<void> {
  logDroppedServiceWarnings(logger, requestId, stripAiServiceFields(result, POST_MERGE_WARNING_REASONS));

  const aiOutcome = context.aiOutcome;
  if (aiOutcome === undefined) return;

  // Display-only additions must never turn a good resolution into an error: whatever goes wrong
  // here, the fields are omitted and the request goes on.
  try {
    const reasoning = buildReasoningSummary(aiOutcome, context.deterministic, result);
    if (reasoning) result.reasoning = reasoning;
    // The one verification step after the merge (design D1): the returned reading against the deterministic snapshot.
    const verification = buildVerification(reasoning, context.deterministic, result);
    if (verification) result.verification = verification;
    // Computed here, appended as the last statement below: a failure in between is caught, strips the
    // fields, and so can never leave the warning behind without the reasoning it describes.
    const partialWarning = buildDeterministicPartialWarning(reasoning, context.deterministic, result);

    // A rewrite exists only when the AI path ran and resolved. The query as received is set in the same
    // block, verbatim and straight from the argument (never from the AI), so the two always appear together.
    if (aiOutcome === 'resolved') {
      const rewrite = sanitizeInterpretedQuery(context.aiInterpretedQuery, receivedQuery);
      if (rewrite !== undefined) {
        result.interpretedQuery = rewrite;
        result.originalQuery = receivedQuery;
        result.interpretedQueryVerified = await verifyInterpretedQuery(rewrite, result, resolveDeterministic, logger, requestId);
      }
    }

    // Statuses and flags only: no query text, and no value the verification compared.
    logger.info('Reasoning summary recorded', {
      requestId,
      reasoning: result.reasoning,
      verification: result.verification,
      hasInterpretedQuery: result.interpretedQuery !== undefined,
      interpretedQueryVerified: result.interpretedQueryVerified,
      deterministicPartialWarned: partialWarning !== undefined,
    });

    if (partialWarning) {
      if (!result.warnings) result.warnings = [];
      result.warnings.push(partialWarning);
    }
  } catch (error) {
    stripAiServiceFields(result, POST_MERGE_WARNING_REASONS);
    logger.warn('Reasoning summary could not be computed; omitting it', {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
