/**
 * Operation Classifier (Phase 1 — goal-expression writes)
 *
 * Pure, deterministic NLP → operation classifier. This is the embryo of the
 * operation-first resolver contract (design doc §4): it names *which* IC-MS /
 * ID-MS operation a natural-language request is asking for, before any body is
 * built and before any dispatch exists. It has NO side effects and does NO
 * store lookups — it only extracts an explicit target id when the NLP states one
 * verbatim (design doc §7).
 *
 * Why a separate, deterministic module:
 *   - The dominant Phase-1 risk is operation-classification reliability
 *     (design doc §10). Isolating classification makes it independently
 *     testable and measurable (see eval/datasets/operation-classification.jsonl
 *     and src/evaluation/run-operation-classification.ts) BEFORE any dispatch
 *     code is written.
 *   - Conservative classification: a wrong *operation* has a larger blast
 *     radius than a wrong *parameter*. The single most dangerous confusion is
 *     classifying a "submit my existing draft" as a "create" — that POSTs a
 *     duplicate. So whenever an existing-draft reference is present we never
 *     fall through to createIntent, and genuinely ambiguous create-vs-submit
 *     phrasings are surfaced as `candidates` rather than guessed.
 *
 * Dispatch scope is catalogue-driven, not hardcoded here (operation-catalogue.ts,
 * catalogue/intent-operations.openapi.yaml's `x-in-scope` flag) — even the AI
 * path's own self-reported service/class/scope is discarded and re-derived
 * from the catalogue (see normalizeAIOperation's `make()` call below), so the
 * catalogue is the single source of truth regardless of classifier path. As of
 * the 2026-07-11 dispatch-gate policy (see intent-resolution.ts), it marks the
 * full non-/hub surface in scope, not just Phase-1 writes — but only 9 of the
 * 16 catalogued operations are actually *classifiable* today: the prompts name
 * createIntent/submitExistingDraft/getIntent/listIntents/deleteIntent (ic-ms)
 * and createSpecification/authorSpecDraft (id-ms), and the deterministic
 * classifier below also names the two report reads, getIntentReport and
 * listIntentReports (ic-ms, issue #328). So in practice: IC-MS
 * reaches its full create/conditional/read/destructive range, but ID-MS only
 * reaches create/conditional — no ID-MS read/destructive op is ever produced
 * (see the NOTE below on the other 7 catalogue entries). Reads and destructive
 * operations dispatch immediately with no confirmation token (they carry no
 * request body — see intent-resolution.ts's dispatch gate); only
 * create/conditional need a fully resolved body before they can dispatch.
 * Fine-grained per-caller authorization is deferred to a future
 * access-control layer.
 *
 * Operation *metadata* (service, safety class, scope, method/path) is NOT
 * hardcoded here — it is read from the OAS operation catalogue
 * (operation-catalogue.ts, PRD M2). This module owns only the NLP→operation
 * heuristic.
 */

import { boundAiText, MAX_AI_IDENTIFIER_LENGTH, MAX_AI_TEXT_LENGTH } from '../core/safe-error-text';
import { getOperationMeta, isCatalogued } from './operation-catalogue';

/** Operations the resolver can name. Current dispatchability is catalogue-driven
 *  (operation-catalogue.ts / catalogue/intent-operations.openapi.yaml's
 *  `x-in-scope` flag) — as of the 2026-07-11 policy this covers the full
 *  non-/hub IC-MS/ID-MS surface (creates, conditionals, reads, destructive),
 *  not just writes. In practice only the first 7 entries below and the two
 *  report reads are ever produced by a classifier — see the NOTE further down. */
export type IntentOperation =
  | 'createIntent'          // POST /intent                       (ic-ms, create)
  | 'submitExistingDraft'   // PATCH /intent/{id} If-Match        (ic-ms, conditional)
  | 'createSpecification'   // POST /intentSpecification          (id-ms, create)
  | 'authorSpecDraft'       // PUT/PATCH /intentSpecification/draft/{id} (id-ms, conditional)
  | 'getIntent'             // GET /intent/{id}                   (ic-ms, read — in scope)
  | 'listIntents'           // GET /intent                        (ic-ms, read — in scope)
  | 'deleteIntent'          // DELETE /intent/{id}                (ic-ms, destructive — in scope)
  // NOTE: replaceIntent/getIntentReport/listIntentReports/getDraft/
  // listSpecifications/deleteDraft/getSpecification/retireSpecification/
  // replaceDraft were previously reachable only via the manageIntent/
  // manageIntentSpecification tools (direct, non-NLP-classified operations).
  // Those tools were removed 2026-07-13 — consumers needing these IC-MS/ID-MS
  // operations now call IC-MS/ID-MS directly via the gateway, each with its
  // own per-user auth, rather than through nlp-ms as a structured proxy. The
  // operation entries below are kept in the catalogue as documentation of the
  // full IC-MS/ID-MS surface. The deterministic classifier names the two report
  // reads (issue #328: "show reports for intent int-1", "show report rep-2 of
  // intent int-1"); the other seven are never named by it. Each is still
  // reachable when the AI path names it (the code keeps any catalogued name)
  // or as a hand-posted result.
  | 'replaceIntent'         // PUT /intent/{id} If-Match          (ic-ms, conditional)
  | 'getIntentReport'       // GET /intent/{intentId}/intentReport/{id}  (ic-ms, read)
  | 'listIntentReports'     // GET /intent/{intentId}/intentReport       (ic-ms, read)
  | 'getDraft'              // GET /intentSpecification/draft/{draftId}  (id-ms, read)
  | 'listSpecifications'    // GET /intentSpecification                  (id-ms, read)
  | 'deleteDraft'           // DELETE /intentSpecification/draft/{draftId} If-Match (id-ms, destructive)
  | 'getSpecification'      // GET /intentSpecification/{id}             (id-ms, read)
  | 'retireSpecification'   // DELETE /intentSpecification/{id} If-Match (id-ms, destructive)
  | 'replaceDraft'          // PUT /intentSpecification/draft/{draftId} If-Match (id-ms, conditional)
  | 'unknown';              // could not classify (too vague / gibberish)

export type OperationClass = 'create' | 'conditional' | 'read' | 'destructive' | 'unknown';

/** A competing operation when classification is ambiguous. The resolver detects;
 *  the consumer decides (design doc §7). */
export interface OperationCandidate {
  operation: IntentOperation;
  confidence: number;
  reason?: string;
}

export interface OperationTarget {
  /**
   * An id under the dispatcher's first key (targetIdOf reads id, draftId, intentId, specId), and the report id of
   * getIntentReport, whose path `/intent/{intentId}/intentReport/{id}` takes it as {id}. An AI answer can write it, and the
   * deterministic classifier writes it for a report read (issue #328); resolveIntent's MCP output schema declares it.
   */
  id?: string;
  intentId?: string;
  draftId?: string;
  specId?: string;
}

export interface OperationClassification {
  service: 'ic-ms' | 'id-ms';
  operation: IntentOperation;
  operationClass: OperationClass;
  /** Whether this operation is currently dispatchable according to the catalogue. */
  inScope: boolean;
  /** 0–1 deterministic confidence. Explicit ids boost; ambiguity lowers. */
  confidence: number;
  /** Human-readable explanation of why confidence < 1.0 (e.g., "No explicit verb detected"). */
  confidenceReason?: string;
  /** Explicit id extracted verbatim from the NLP only (never a store lookup). */
  target?: OperationTarget;
  /** Competing operations when ambiguous (e.g. create vs submit-existing). */
  candidates?: OperationCandidate[];
  /** Machine reason. The deterministic classifier writes 'defined' (an explicit verb; the only value the dispatch gate opens
   *  for), 'inferred', 'unresolvable' (no operation could be read), 'too vague' (too short) and 'unsupported' (the request
   *  names an action no operation performs, such as deleting a report; issue #343, UNSUPPORTED_REQUEST_REASON). */
  reason?: string;
}

/**
 * The machine reason of a request the classifier understood but that no operation performs (issue #343): the `unknown`
 * operation, confidence 0, and a confidenceReason that says what was asked. Not an operation, so nothing can dispatch it.
 */
export const UNSUPPORTED_REQUEST_REASON = 'unsupported';

/** Is this the deterministic classification of a request no operation performs (see UNSUPPORTED_REQUEST_REASON)? */
export function isUnsupportedRequest(classification: OperationClassification | undefined): boolean {
  return classification?.operation === 'unknown' && classification.reason === UNSUPPORTED_REQUEST_REASON;
}

/**
 * An operation is valid if the catalogue (OAS) knows it, plus the `unknown`
 * sentinel which is intentionally not catalogued. The valid set + all per-op
 * metadata (service, safety class, scope) are catalogue-driven, not hardcoded
 * here (PRD M2).
 */
export function isValidOperation(op: string): op is IntentOperation {
  return op === 'unknown' || isCatalogued(op as IntentOperation);
}

/** A "write" is a create or conditional (mutating) op, per the catalogue. */
export function isWriteOperation(op: IntentOperation): boolean {
  const cls = getOperationMeta(op)?.safetyClass;
  return cls === 'create' || cls === 'conditional';
}

/**
 * Build a classification, deriving service / safety class / scope from the
 * catalogue so the classifier only owns the NLP→operation *heuristic*, never the
 * operation metadata. `unknown` (uncatalogued sentinel) falls back to a safe,
 * out-of-scope shape.
 */
function make(
  operation: IntentOperation,
  extra: { confidence: number; target?: OperationTarget; candidates?: OperationCandidate[]; reason?: string; confidenceReason?: string }
): OperationClassification {
  const meta = getOperationMeta(operation);
  return {
    service: meta?.service ?? 'ic-ms',
    operation,
    operationClass: meta?.safetyClass ?? 'unknown',
    inScope: meta?.inScope ?? false,
    confidence: extra.confidence,
    ...(extra.target ? { target: extra.target } : {}),
    ...(extra.candidates ? { candidates: extra.candidates } : {}),
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.confidenceReason ? { confidenceReason: extra.confidenceReason } : {}),
  };
}

// ── Signal regexes ───────────────────────────────────────────────────────────

const CREATE_VERB = /\b(create|provision|deploy|make|set\s*up|spin\s*up|stand\s*up|build|add|request|need|want|new)\b/i;
const CREATE_AS_DRAFT = /\b(draft|save\s+as\s+draft|as\s+a?\s*draft)\b/i;
const SUBMIT_VERB = /\b(submit|admit|acknowledge|activate|enact|approve|promote|finali[sz]e)\b/i;
const READ_VERB = /\b(show|list|get|display|fetch|view|retrieve|find|search|look\s*up|what(?:'?s| is| are)|how many|status\s+of|check\s+status)\b/i;
const DELETE_VERB = /\b(delete|remove|cancel|deactivate|destroy|tear\s*down|withdraw|purge|drop)\b/i;
const SPEC_SIGNAL = /\b(intent\s+spec(?:ification)?|specification|spec\s+(?:for|template))\b/i;
const PLURAL_OR_ALL = /\b(all|every|my|list|intents|drafts|specs|specifications)\b/i;

/** The noun that makes a read a report read (issue #328): "report(s)", "intent report(s)", "intentReport(s)". Not "reporting". */
const REPORT_NOUN = /\b(?:intent\s*)?reports?\b/i;

/**
 * What a delete can name that no operation the classifier names deletes (issue #343). deleteIntent deletes an intent. The
 * catalogue's IC-MS surface has no operation that deletes a report, and the ID-MS operations that delete or retire a
 * specification (deleteDraft, retireSpecification) are never named by a classifier (see the NOTE on IntentOperation). A delete
 * that names one of these is therefore never read as deleteIntent of the intent it mentions.
 *
 * Each noun is matched wherever it stands between two characters that are not letters or digits, so any punctuation joins a
 * compound that names it ("intent-report", "intent.report", "weekly_report", "q3-report"; reviews CR-001 and CR-003), and so
 * does a report or specification id written onto the noun ("report-7", "spec.v1"). A longer word does not ("reporting",
 * "special", "ispec", "respec", "report2go"), and a full stop after it ends the sentence. The optional "intent" prefix reads
 * "intentReport" and "intentSpecification" as the noun. The id the delete targets is taken out of the text before these are
 * matched (classifyOperation), so "delete intent report-7" and "delete intent q3-report" still delete that intent.
 */
const UNDELETABLE_NOUNS: ReadonlyArray<{ noun: string; pattern: RegExp }> = [
  { noun: 'report', pattern: /(?<![\p{L}\p{N}])(?:intent)?reports?(?![\p{L}\p{N}])/iu },
  { noun: 'specification', pattern: /(?<![\p{L}\p{N}])(?:intent)?spec(?:ification)?s?(?![\p{L}\p{N}])/iu },
];

/**
 * A delete that names something no operation deletes (UNDELETABLE_NOUNS): the `unknown` operation, which nothing dispatches,
 * with no target, so no id it mentions reaches a later step. The reason is service text only: it names the noun from the list
 * above and repeats nothing the user typed.
 */
function undeletableDelete(noun: string): OperationClassification {
  return make('unknown', {
    confidence: 0.0,
    reason: UNSUPPORTED_REQUEST_REASON,
    confidenceReason:
      `Asked to delete a ${noun}, which cannot be dispatched: no operation this service resolves deletes a ${noun}. ` +
      'To delete an intent, name only the intent, for example "delete intent int-1234".',
  });
}

/** Determiner that points at a specific *existing* thing (vs "a/an/new"). */
const DEFINITE_REF = /\b(my|the|that|this|existing|pending|saved)\b/i;

/** Strip emoji and other non-ASCII visual characters to enable regex matching. */
function stripEmoji(text: string): string {
  return text.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '').trim();
}

/**
 * Extract an explicit id token following a noun ("draft 77", "intent int-9",
 * "spec ispec-edge-001"). Conservative: only accepts tokens that *look* like
 * ids (contain a digit, a known id prefix, or a UUID head) so service phrases
 * like "draft surgical-slice" are not mistaken for an id. The token is at least
 * three characters and does not end in `.`: a sentence's full stop ("cancel
 * intent int-123.") is not part of the id, while a `.` inside it ("ispec.v1")
 * is (issue #284). The noun is matched in any case, and the id comes back in the
 * case of the text it is read from: classifyOperation passes the text as the
 * user typed it, so "get intent INT-ABC123" names `INT-ABC123` (issue #343; the
 * IC-MS/ID-MS contract types every id as a plain string, and the stub IC-MS
 * issues report ids such as `IR-<uuid>-001`).
 */
function extractIdAfter(text: string, noun: string): string | null {
  return extractIdMatchAfter(text, noun)?.id ?? null;
}

/** The one pattern of "a noun, then a token that may be its id": group 1 is the token, before looksLikeId has judged it. */
function idAfterNounPattern(noun: string, flags: string): RegExp {
  return new RegExp(String.raw`\b${noun}\b\s+(?:id\s+|number\s+|#\s*)?["']?([a-z0-9][\w.-]+[\w-])["']?`, flags);
}

/** Does a token that follows an id noun look like an id: it has a digit, a known id prefix or a UUID head (extractIdAfter's bar). */
function looksLikeId(token: string): boolean {
  return (
    /[0-9]/.test(token) ||
    /^(ispec|intent|int|draft|spec|id)[-_]/i.test(token) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(token)
  );
}

/** An id extractIdAfter read, and where it stands in the text: `text.slice(start, end) === id`. */
interface ExtractedId {
  id: string;
  start: number;
  end: number;
}

/**
 * extractIdAfter with the position of the id it read, so a caller can take out that one occurrence and no other text that
 * happens to be the same (review CR-002 of issue #343: "delete intent intent-report and delete its intent-report rep-2").
 */
function extractIdMatchAfter(text: string, noun: string): ExtractedId | null {
  const m = text.match(idAfterNounPattern(noun, 'i'));
  if (!m || m.index === undefined) return null;
  const tok = m[1];
  if (!looksLikeId(tok)) return null;
  // The token ends the match, or is followed only by its closing quote, so its last occurrence in the match is the token.
  const start = m.index + m[0].lastIndexOf(tok);
  return { id: tok, start, end: start + tok.length };
}

/**
 * Does the NLP reference an *existing* draft (vs "draft a new X", where "draft"
 * is a create verb)? True when a definite/possessive determiner sits near the
 * noun "draft", or an explicit draft id is present, or the speaker says they
 * created/saved it earlier.
 */
function hasExistingDraftRef(lower: string): boolean {
  if (extractIdAfter(lower, 'draft') !== null) return true;
  if (/\b(my|the|that|this|existing|pending|saved)\b[^.]{0,40}?\bdraft\b/.test(lower)) return true;
  if (/\bdraft\b[^.]{0,40}?\bi\s+(created|saved|made|started|drafted)\b/.test(lower)) return true;
  return false;
}

/** The nouns the classifier reads a target id after (a report id is not the target of a conditional operation). */
const TARGET_ID_NOUNS = ['intent', 'draft', 'spec', 'specification'] as const;

/**
 * Every target id the request text types (OpenSpec change hold-ai-invented-id-on-domain-ambiguity, design D2; issue #471): each id
 * extractIdAfter's rules read after the noun `intent`, `draft`, `spec` or `specification`, at **every** occurrence (the classifier
 * reads the first of a noun only, which is right for its one-operation decision), exactly as typed: whole token, case kept, emoji
 * stripped as the classifier strips them. A report id (the noun `report`) is not a target of any conditional operation and is not read.
 * Pure and deterministic, and the only input is the user's text: resolveIntent compares an id the AI chose with this set to decide
 * whether the user named it, so nothing the AI wrote can add an id to it. Anything that is not a string reads as no ids.
 */
export function extractTypedTargetIds(intentRaw: string): ReadonlySet<string> {
  const ids = new Set<string>();
  if (typeof intentRaw !== 'string') return ids;
  const text = stripEmoji(intentRaw);
  for (const noun of TARGET_ID_NOUNS) {
    for (const match of text.matchAll(idAfterNounPattern(noun, 'gi'))) {
      if (looksLikeId(match[1])) ids.add(match[1]);
    }
  }
  return ids;
}

/**
 * Every id the request text types after the noun `draft`, at every occurrence, as extractTypedTargetIds reads them (whole token, case kept,
 * emoji stripped) but for that one noun (review CR-003 of PR #494). A `replaceDraft` addresses a draft, so only an id typed as a draft id
 * is the user's for it: an id after `intent`, `spec` or `specification` names another resource. extractTypedTargetIds is unchanged, and
 * the rule of issue #471 for every other conditional operation still reads all four nouns. Pure and deterministic, the user's text only.
 */
export function extractTypedDraftIds(intentRaw: string): ReadonlySet<string> {
  const ids = new Set<string>();
  if (typeof intentRaw !== 'string') return ids;
  for (const match of stripEmoji(intentRaw).matchAll(idAfterNounPattern('draft', 'gi'))) {
    if (looksLikeId(match[1])) ids.add(match[1]);
  }
  return ids;
}

// ── Classifier ───────────────────────────────────────────────────────────────

/**
 * Classify a natural-language request into a single IC-MS / ID-MS operation.
 * Pure and deterministic. Order matters — most-specific / most-dangerous first.
 */
export function classifyOperation(intentRaw: string): OperationClassification {
  const intent = (intentRaw || '').trim();
  const lower = intent.toLowerCase();
  // Strip emoji for regex matching (they break word boundaries)
  const cleanedIntent = stripEmoji(intent);
  const cleanedLower = stripEmoji(lower);

  if (intent.length < 5) {
    return make('unknown', { confidence: 0.0, reason: 'too vague', confidenceReason: 'Intent too short — please provide at least 5 characters' });
  }

  const isSpec = SPEC_SIGNAL.test(cleanedIntent);

  const hasCreate = CREATE_VERB.test(cleanedIntent) || CREATE_AS_DRAFT.test(cleanedIntent);
  const hasSubmit = SUBMIT_VERB.test(cleanedIntent);
  const hasRead = READ_VERB.test(cleanedIntent);
  const hasDelete = DELETE_VERB.test(cleanedIntent);
  const existingDraft = hasExistingDraftRef(cleanedLower);

  // A genuine create *verb* (provision/create/deploy/new…) — not the bare noun
  // "draft" — is what should exempt the read/delete branches. Using `hasCreate`
  // (which includes CREATE_AS_DRAFT) would let the noun "draft" in
  // "remove draft 77" masquerade as a create and leak a destructive op through
  // as a write (a false-proceed).
  const hasCreateVerb = CREATE_VERB.test(cleanedIntent);

  // 1. Destructive. Extract a target id the same way submitExistingDraft does
  //    ("draft" first, then "intent") — without this, deleteIntent could never
  //    be dispatched (dispatchDestructive requires target.intentId) and every
  //    classification would dead-end in renegotiation regardless of phrasing.
  //    Ids are read from the text as typed, never the lowercased copy, so they
  //    keep their case (issue #343).
  if (hasDelete && !hasCreateVerb) {
    // 1a. A delete that names a report or a specification asks for something no
    //     operation deletes. Before issue #343 it took the id after "intent" and
    //     became deleteIntent of the whole intent at confidence 1 ("delete report
    //     rep-2 of intent int-1"). Any mention counts, wherever it stands: "delete
    //     intent int-1 report rep-2" names the report too, and guessing which of
    //     the two was meant could delete more than was asked. The id the delete
    //     would target is taken out of the text first, so it is never read as the
    //     noun ("delete intent q3-report" deletes intent q3-report). Only that one
    //     occurrence is taken out (review CR-002): the same text elsewhere in the
    //     sentence is still read ("delete intent intent-report and its
    //     intent-report rep-2" names a report).
    const extracted = extractIdMatchAfter(cleanedIntent, 'draft') || extractIdMatchAfter(cleanedIntent, 'intent');
    const targetId = extracted?.id ?? null;
    const withoutTargetId = extracted
      ? `${cleanedIntent.slice(0, extracted.start)} ${cleanedIntent.slice(extracted.end)}`
      : cleanedIntent;
    const undeletable = UNDELETABLE_NOUNS.find(({ pattern }) => pattern.test(withoutTargetId));
    if (undeletable) return undeletableDelete(undeletable.noun);
    return make('deleteIntent', { confidence: 1.0, reason: 'defined', ...(targetId ? { target: { intentId: targetId } } : {}) });
  }

  // 1b. Contradictory verbs (both a create verb AND a delete verb present,
  //     e.g. "create delete lb in sydney"). The `!hasCreateVerb` guard above
  //     means a create verb always exempts the destructive branch — correct
  //     for "remove draft 77" (no genuine delete intent), but silently wrong
  //     here: two genuine, opposite verbs were both matched, and picking
  //     createIntent unconditionally with confidence 1.0 discarded the delete
  //     verb with no signal at all. Surface both rather than guess, same
  //     pattern as the submit-vs-create ambiguity below.
  if (hasCreateVerb && hasDelete) {
    return make('createIntent', {
      confidence: 0.5,
      reason: 'inferred',
      confidenceReason: 'Both a create verb and a delete verb were detected — could be createIntent or deleteIntent, requires clarification',
      candidates: [
        { operation: 'createIntent', confidence: 0.5, reason: 'create verb detected' },
        { operation: 'deleteIntent', confidence: 0.5, reason: 'delete verb also detected' },
      ],
    });
  }

  // 2. Read. getIntent needs its target id actually carried through (previously
  //    extractIdAfter was only used to decide listIntents-vs-getIntent; the id
  //    itself was discarded, which was harmless while reads were out of scope
  //    but would have produced a request with a literal unresolved "{id}" path
  //    segment once dispatchable).
  if (hasRead && !hasCreateVerb && !hasSubmit && !hasDelete) {
    // 2a. A read that names reports reads the reports of one intent (issue #328), never the intent itself.
    if (REPORT_NOUN.test(cleanedIntent)) return classifyReportRead(cleanedIntent);
    const intentId = extractIdAfter(cleanedIntent, 'intent');
    const op: IntentOperation = PLURAL_OR_ALL.test(cleanedIntent) && !intentId ? 'listIntents' : 'getIntent';
    return make(op, { confidence: 1.0, reason: 'defined', ...(intentId ? { target: { intentId } } : {}) });
  }

  // 3. IntentSpecification authoring (id-ms).
  if (isSpec) {
    const specId = extractIdAfter(cleanedIntent, 'spec') || extractIdAfter(cleanedIntent, 'specification') || extractIdAfter(cleanedIntent, 'draft');
    if (hasSubmit && (existingDraft || specId)) {
      // reason: 'defined' only when a draftId was actually extracted. The
      // activation body (buildSpecActivationBody, spec-draft-activation
      // PRD) is fixed/domain-independent, so once we know WHICH draft to
      // PATCH there's enough information to dispatch safely. Without a
      // draftId there's no valid PATCH path to build — leave reason unset
      // so the M4 renegotiation guard in handleResolveIntentTool asks for
      // the missing id instead of the dispatch gate opening on an
      // incomplete target.
      return make('authorSpecDraft', {
        confidence: specId ? 0.9 : 0.7,
        ...(specId ? { target: { draftId: specId }, reason: 'defined' } : {}),
      });
    }
    // reason: 'defined' — explicit spec-authoring language (SPEC_SIGNAL) was
    // matched, same footing as the explicit createIntent branch below. Without
    // this, handleResolveIntentTool's dispatch gate (which requires
    // reason === 'defined') can never open for createSpecification.
    return make('createSpecification', { confidence: 0.85, reason: 'defined' });
  }

  // 4. Submit an existing draft (the duplicate-hazard cell — be conservative).
  if (existingDraft) {
    const draftId = extractIdAfter(cleanedIntent, 'draft') || extractIdAfter(cleanedIntent, 'intent');
    return make('submitExistingDraft', { confidence: draftId ? 0.95 : 0.85, ...(draftId ? { target: { draftId } } : {}) });
  }

  if (hasSubmit) {
    // Submit verb but no existing-draft reference.
    if (hasCreate || /\bnew\b/i.test(cleanedIntent)) {
      // "submit a new surgical slice" → create then acknowledge (submit:true).
      return make('createIntent', { confidence: 0.8 });
    }
    if (DEFINITE_REF.test(cleanedIntent)) {
      // "submit the surgical slice" — could be admit-existing or create+ack.
      // Genuinely ambiguous: surface both rather than risk a duplicate create.
      return make('submitExistingDraft', {
        confidence: 0.5,
        reason: 'inferred',
        confidenceReason: 'Could be submitExistingDraft (admit existing) or createIntent (create new) — requires clarification',
        candidates: [
          { operation: 'submitExistingDraft', confidence: 0.5, reason: 'definite reference to a service, no explicit draft' },
          { operation: 'createIntent', confidence: 0.5, reason: 'could be create-then-acknowledge' },
        ],
      });
    }
    // Bare "submit surgical slice" → lean create-then-acknowledge.
    return make('createIntent', { confidence: 0.7, reason: 'inferred', confidenceReason: 'Submit verb detected but reference to service unclear (could be create-then-acknowledge)' });
  }

  // 5. Create intent (the established single-operation behaviour).
  if (hasCreate) {
    return make('createIntent', { confidence: 1.0, reason: 'defined' });
  }

  // 6. A bare service description with no explicit verb (e.g. "surgical
  //    slice in Sydney" — no "create"/"delete"/"show"/etc.) cannot be
  //    reliably classified: it could equally mean create, show, or update.
  //    PRD #51: previously this branch *guessed* createIntent at 0.6
  //    confidence — a guess presented as a specific answer, with no
  //    ambiguous/candidates signal the way the genuinely-multi-way-ambiguous
  //    "submit the X" case above has. Falling through to the existing
  //    'unknown'/'unresolvable' catch-all below is correct: operation-type
  //    and submit/lifecycle-state must stay orthogonal, independently
  //    determined concerns — submit's presence must never be used to
  //    resolve this ambiguity either, since that would couple operation
  //    classification to a field that's only meaningful for createIntent
  //    today, breaking the moment any other operation gains a lifecycle
  //    concept.

  return make('unknown', { confidence: 0.0, reason: 'unresolvable', confidenceReason: 'Cannot determine operation — please use an explicit verb like "create", "delete", "show", etc.' });
}

/**
 * A read that names reports (OpenSpec change dispatch-fail-closed-and-report-reads, issue #328): getIntentReport when the text
 * names a report id after "report" ("report rep-2 of intent int-1"), else listIntentReports ("reports for intent int-1"). The
 * intent id is the id after "intent" once the report noun is read as one word, so "intent report rep-2 for intent int-1" does not
 * stop at "intent report" (extractIdAfter reads only the first occurrence of its noun). The report id goes under `target.id`, the
 * name of its placeholder in `/intent/{intentId}/intentReport/{id}`. Ids follow extractIdAfter's rules. An id the text does not
 * state is left out, so the M4 renegotiation asks for it and the read is never dispatch-ready without it. The text is the one
 * the user typed, so both ids keep their case (issue #343); the nouns are matched in any case.
 */
function classifyReportRead(typed: string): OperationClassification {
  const text = typed.replace(/\bintent\s*(reports?)\b/gi, '$1');
  const intentId = extractIdAfter(text, 'intent');
  const reportId = extractIdAfter(text, 'report');
  const target: OperationTarget = { ...(intentId ? { intentId } : {}), ...(reportId ? { id: reportId } : {}) };
  return make(reportId ? 'getIntentReport' : 'listIntentReports', {
    confidence: 1.0,
    reason: 'defined',
    ...(Object.keys(target).length ? { target } : {}),
  });
}

// ── AI-output normalisation + reconciliation ─────────────────────────────────

function cleanTarget(t: unknown): OperationTarget | undefined {
  if (!t || typeof t !== 'object') return undefined;
  const o = t as Record<string, unknown>;
  const out: OperationTarget = {};
  // `id` too: OperationTarget declares it (the dispatcher's first key, getIntentReport's report id; issue #328, review CR-001).
  if (typeof o.id === 'string' && o.id) out.id = o.id;
  if (typeof o.intentId === 'string' && o.intentId) out.intentId = o.intentId;
  if (typeof o.draftId === 'string' && o.draftId) out.draftId = o.draftId;
  if (typeof o.specId === 'string' && o.specId) out.specId = o.specId;
  return Object.keys(out).length ? out : undefined;
}

/**
 * The most competing operations a result keeps. The prompt offers the model seven operations (the deterministic classifier names
 * nine, see the NOTE above), so an honest list does not reach eight; the deterministic classifier writes two. The count matters
 * because a candidate's `reason` is bounded per entry, and `guidance`, the response and the log carry every entry (OpenSpec
 * change bound-ai-candidate-reasons-in-resolve-intent, D3).
 */
export const MAX_OPERATION_CANDIDATES = 8;

/** What `boundOperationCandidates` made of a list, with counts of what it changed (never the text). */
export interface BoundedOperationCandidates {
  candidates: OperationCandidate[];
  /** How many entries were cut from the end of the list (past MAX_OPERATION_CANDIDATES). */
  entriesDropped: number;
  /** How many kept entries had their `reason` rewritten or removed. */
  reasonsChanged: number;
}

/**
 * One candidate with its `reason` bounded, or the same object when nothing needs to change. A string reason goes through
 * `boundAiText` with MAX_AI_TEXT_LENGTH (one line, best-effort credential masking, at most 500 characters in total); a reason
 * that is not a string, or is empty after that, is removed, so a guidance that joins `reason ?? operation` names the
 * operation instead of a blank or `[object Object]`. An entry that is not an object is returned as it is.
 */
function boundCandidateReason(entry: OperationCandidate): OperationCandidate {
  if (!entry || typeof entry !== 'object' || !('reason' in entry)) return entry;
  const reason: unknown = entry.reason;
  if (reason === undefined) return entry;
  const bounded = typeof reason === 'string' ? boundAiText(reason, MAX_AI_TEXT_LENGTH) : '';
  if (bounded.length > 0 && bounded === reason) return entry;
  if (bounded.length > 0) return { ...entry, reason: bounded };
  const withoutReason: OperationCandidate = { ...entry };
  delete withoutReason.reason;
  return withoutReason;
}

/**
 * Bound what an AI model wrote into an operation's `candidates` before a caller or a log sees it (OpenSpec change
 * bound-ai-candidate-reasons-in-resolve-intent, GitHub issue #257): at most MAX_OPERATION_CANDIDATES entries are kept, from
 * the front, and each kept entry's `reason` is bounded as `boundCandidateReason` says. `operation`, `confidence`, any other
 * key and the order are not touched. It never throws on what a model wrote: a non-object entry is kept as it is.
 *
 * A reason the service itself writes (the deterministic classifier's, the longest is 50 characters) is one line and has no
 * credential-shaped content, so it comes back as the same entry; so does an honest short reason of the AI's. When nothing
 * changes the same array comes back, so a caller that has nothing to cut does not copy the result.
 */
export function boundOperationCandidates(candidates: OperationCandidate[]): BoundedOperationCandidates {
  const kept = candidates.length > MAX_OPERATION_CANDIDATES ? candidates.slice(0, MAX_OPERATION_CANDIDATES) : candidates;
  let reasonsChanged = 0;
  const bounded = kept.map((entry) => {
    const next = boundCandidateReason(entry);
    if (next !== entry) reasonsChanged += 1;
    return next;
  });
  const entriesDropped = candidates.length - kept.length;
  return { candidates: entriesDropped === 0 && reasonsChanged === 0 ? candidates : bounded, entriesDropped, reasonsChanged };
}

/** What `sanitizeAiOperationCandidates` made of a model's `candidates` value, with counts of what it changed (never the text). */
export interface SanitizedOperationCandidates extends Omit<BoundedOperationCandidates, 'candidates'> {
  /** The list to keep, or undefined when the value was not an array (the caller then removes the key). */
  candidates: OperationCandidate[] | undefined;
  /** True when the value was not an array. */
  notAList: boolean;
  /** How many entries the shape check removed: not an object, `operation` not one isValidOperation accepts, `confidence` not from 0 to 1. */
  entriesInvalid: number;
  /** How many kept entries lost a key other than operation, confidence and reason. */
  entriesTrimmed: number;
  /** True when every entry of a non-empty list was removed and the stand-in took their place. */
  standIn: boolean;
}

const CANDIDATE_KEYS: ReadonlySet<string> = new Set(['operation', 'confidence', 'reason']);

/**
 * A confidence as the types and the prompt describe every one the AI writes: a number from 0 to 1. One range for a domain
 * candidate's (issue #303), the overall one and each entity's (issue #313, OpenSpec check-ai-confidence-numbers-at-ingress D2),
 * and the operation's and each operation candidate's (issue #327, OpenSpec trim-ai-answer-to-contract D1). It lives here, not
 * in intent-resolution.ts, because that file imports this one. The range excludes NaN and both infinities (every comparison
 * with NaN is false). A number outside it is replaced or removed by each check, never clamped.
 */
export function isConfidenceInRange(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

/**
 * The one entry that takes the place of a non-empty AI list the shape check emptied, all of it service text: the classifier's
 * own `unknown` sentinel (never catalogued, so nothing can dispatch it), no confidence, and a fixed reason. It keeps the list
 * non-empty, which is what the M4 block, dispatchIntent's override refusal and the reasoning summary decide on (OpenSpec change
 * validate-ai-operation-candidates-in-resolve-intent, D3).
 */
function unrecognisedCandidate(): OperationCandidate {
  return { operation: 'unknown', confidence: 0, reason: 'competing operation not recognised' };
}

/**
 * One entry of a model's list as the service may return it, or undefined when it must be removed: it must be an object whose
 * `operation` is one isValidOperation accepts (a catalogued operation or the `unknown` sentinel) and whose `confidence` is a
 * number from 0 to 1 (isConfidenceInRange; issue #327). A kept entry carries only `operation`, `confidence` and `reason` (the
 * reason is left to boundCandidateReason); one that has no other key is returned as the same object.
 */
function shapeCandidate(entry: unknown): OperationCandidate | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const fields = entry as Record<string, unknown>;
  const { operation, confidence } = fields;
  if (typeof operation !== 'string' || !isValidOperation(operation)) return undefined;
  if (!isConfidenceInRange(confidence)) return undefined;
  if (Object.keys(fields).every((key) => CANDIDATE_KEYS.has(key))) return entry as OperationCandidate;
  const kept: OperationCandidate = { operation, confidence };
  if (Object.prototype.hasOwnProperty.call(fields, 'reason')) kept.reason = fields.reason as string;
  return kept;
}

/**
 * The one pass an AI-written `operation.candidates` value gets before a caller or a log sees it (OpenSpec change
 * validate-ai-operation-candidates-in-resolve-intent, GitHub issue #265): a value that is not an array is no list at all; an
 * entry that is not a well-shaped candidate is removed (shapeCandidate); a non-empty list that loses every entry gets the one
 * stand-in entry instead, so it stays non-empty; then boundOperationCandidates bounds each reason and keeps at most
 * MAX_OPERATION_CANDIDATES. The check runs before the cap, so valid entries behind invalid ones are kept.
 *
 * Whether the result is a non-empty array is therefore whatever it was for the value given (a non-array was never one), which
 * is what keeps every dispatch decision unchanged. A list in the shape the prompt asks for, and every candidate the service
 * writes, comes back as the same array. It never throws on what a model wrote and never writes to its input.
 */
export function sanitizeAiOperationCandidates(raw: unknown): SanitizedOperationCandidates {
  if (!Array.isArray(raw)) {
    return { candidates: undefined, notAList: true, entriesInvalid: 0, entriesTrimmed: 0, standIn: false, entriesDropped: 0, reasonsChanged: 0 };
  }
  let entriesInvalid = 0;
  let entriesTrimmed = 0;
  const shaped: OperationCandidate[] = [];
  for (const entry of raw as unknown[]) {
    const kept = shapeCandidate(entry);
    if (!kept) entriesInvalid += 1;
    else {
      if (kept !== entry) entriesTrimmed += 1;
      shaped.push(kept);
    }
  }
  const standIn = raw.length > 0 && shaped.length === 0;
  if (standIn) shaped.push(unrecognisedCandidate());
  const unchanged = entriesInvalid === 0 && entriesTrimmed === 0;
  const bounded = boundOperationCandidates(unchanged ? (raw as OperationCandidate[]) : shaped);
  return { ...bounded, notAList: false, entriesInvalid, entriesTrimmed, standIn };
}

// ── The AI's top-level operation object ─────────────────────────────────────

/** What checkAiOperationObject did to one field. */
export type AiOperationFieldOutcome = 'replaced' | 'bounded' | 'removed' | 'trimmed';

/** What checkAiOperationObject made of an AI-written operation object: field names, outcomes, types and a count, never a value. */
export interface CheckedAiOperation {
  /** The object as the service may return it: the same object when nothing changed. */
  operation: OperationClassification;
  /** Each field the check changed, with what it did and the type it received (`null`, `array` or `typeof`). */
  fields: Record<string, { outcome: AiOperationFieldOutcome; receivedType: string }>;
  /** Keys removed because they are not the object's own, on the object and on its target (a malformed value is in `fields`). */
  keysRemoved: number;
}

/** The keys of OperationClassification. `candidates` is passed through for sanitizeAiOperationCandidates. */
const OPERATION_OBJECT_KEYS: ReadonlySet<string> = new Set([
  'service', 'operation', 'operationClass', 'inScope', 'confidence', 'confidenceReason', 'target', 'candidates', 'reason',
]);

// Every value OperationClass allows, keyed by the type itself: adding or removing a member of that type is a compile error here
// until this table follows it.
const OPERATION_CLASS_VALUES: Record<OperationClass, true> = { create: true, conditional: true, read: true, destructive: true, unknown: true };

/** The keys a target id is read from: targetIdOf (operation-dispatcher.ts) reads `id` first, then these three. */
const TARGET_ID_KEYS: ReadonlySet<string> = new Set(['id', 'intentId', 'draftId', 'specId']);

/**
 * The shape of a target id the service lets through: the deterministic extractor's character set (extractIdAfter above), case
 * kept, without its minimum length or its "looks like an id" test. Every character is unreserved in a URL path segment and the
 * first cannot be `.`, so the id fills the catalogue's path template as one segment and is never `.` or `..`. Like the
 * extractor, the last character cannot be `.` either: an AI that copies "int-123." from a sentence has copied its full stop,
 * and the id is refused rather than cut (a cut id would name another resource). A `.` inside the id is kept (issue #295).
 */
const TARGET_ID_SHAPE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** The type of a value as the check's log lines name it. */
function receivedTypeOf(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

/** For the incomplete-operation warning: the received type of the object and of the three fields that check reads. */
export function operationObjectTypes(raw: unknown): Record<'object' | 'operation' | 'operationClass' | 'inScope', string> {
  const fields: Record<string, unknown> = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    object: receivedTypeOf(raw),
    operation: receivedTypeOf(fields.operation),
    operationClass: receivedTypeOf(fields.operationClass),
    inScope: receivedTypeOf(fields.inScope),
  };
}

function isWellShapedTargetId(value: unknown): boolean {
  return typeof value === 'string' && value.length <= MAX_AI_IDENTIFIER_LENGTH && TARGET_ID_SHAPE.test(value);
}

/**
 * The target as the service may return it (`undefined`: remove it), what was done to it, and how many keys it lost that are
 * not ids. An id is validated, never cut or masked: a rewritten id would name another resource. `null` (absent to every reader)
 * is left as it is; a target left with no id that has a value is removed.
 */
function checkTarget(raw: unknown): { target: unknown; outcome?: AiOperationFieldOutcome; keysRemoved: number } {
  if (raw === undefined || raw === null) return { target: raw, keysRemoved: 0 };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { target: undefined, outcome: 'removed', keysRemoved: 0 };
  const ids = raw as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  let changed = false;
  let keysRemoved = 0;
  for (const key of Object.keys(ids)) {
    const value = ids[key];
    if (!TARGET_ID_KEYS.has(key)) keysRemoved += 1;
    else if (value === null || value === undefined || isWellShapedTargetId(value)) kept[key] = value;
    else changed = true;
  }
  if (!changed && keysRemoved === 0) return { target: raw, keysRemoved: 0 };
  const hasId = Object.values(kept).some((value) => value !== null && value !== undefined);
  return hasId ? { target: kept, outcome: 'trimmed', keysRemoved } : { target: undefined, outcome: 'removed', keysRemoved };
}

/**
 * The one pass an AI-written top-level `operation` value gets in validateAIResolvedResult (OpenSpec changes
 * check-ai-operation-object-in-resolve-intent, GitHub issue #271, and keep-ai-operation-on-broken-core-fields, issue #275). The
 * object is kept, never treated as absent: that hands a both-resolved result to the deterministic operation and can release a
 * divergence hold (#271 design D2; #275 probed it for `operation`, `operationClass` and `inScope`).
 *
 * - A broken required field gets the service's own value, whatever its type: an `operation` that is not a catalogued operation
 *   or the sentinel becomes `unknown` (D3); an `operationClass` outside OperationClass becomes `unknown`, never the catalogue's
 *   class, which would pass a check a wrong label fails; an `inScope` that is not a boolean becomes the catalogue's scope for
 *   the operation as checked, false for one it does not hold, which is make()'s value and decides as the honest answer does
 *   (#275 D3); a `service` other than ic-ms/id-ms becomes the one make() writes for the operation; a `confidence` that is not a
 *   number from 0 to 1 (isConfidenceInRange) becomes 0, which its two readers already read a missing one as (D2), so
 *   dispatchIntent refuses an override for it; never clamped (issue #327, OpenSpec trim-ai-answer-to-contract D2).
 * - A value that is not an object (a string, a number, an array) is checked as an object with no fields, so it becomes the
 *   service's `unknown` operation; its characters or entries are never read as keys (#275 D4).
 * - `reason` is a machine reason and two gates compare it with 'defined' exactly, so it is kept only if the identifier bound
 *   leaves it unchanged, and otherwise removed, never rewritten: a trimmed ' defined ' would forge the gate's value (D4).
 * - `confidenceReason` is prose: bounded with boundAiText(MAX_AI_TEXT_LENGTH), removed if not a string or empty after (D5).
 * - `target`: see checkTarget (D6). `null` in an optional field is left; any other key is removed (D7).
 *
 * An object in the prompt's shape, and every object the deterministic classifier writes, comes back as the same object. It
 * never throws on what a model wrote and never writes to its input.
 */
export function checkAiOperationObject(raw: OperationClassification): CheckedAiOperation {
  const value: unknown = raw;
  const source: Record<string, unknown> = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const next: Record<string, unknown> = {};
  const fields: CheckedAiOperation['fields'] = {};
  let keysRemoved = 0;
  for (const key of Object.keys(source)) {
    if (OPERATION_OBJECT_KEYS.has(key)) next[key] = source[key];
    else keysRemoved += 1;
  }
  const record = (field: string, outcome: AiOperationFieldOutcome): void => {
    fields[field] = { outcome, receivedType: receivedTypeOf(source[field]) };
  };
  const replace = (field: string, value: unknown): void => {
    next[field] = value;
    record(field, 'replaced');
  };
  const remove = (field: string): void => {
    delete next[field];
    record(field, 'removed');
  };

  const named = source.operation;
  const operation: IntentOperation = typeof named === 'string' && isValidOperation(named) ? named : 'unknown';
  if (operation !== named) replace('operation', operation);

  const operationClass = source.operationClass;
  if (typeof operationClass !== 'string' || !hasOwn(OPERATION_CLASS_VALUES, operationClass)) replace('operationClass', 'unknown');

  if (typeof source.inScope !== 'boolean') replace('inScope', getOperationMeta(operation)?.inScope ?? false);

  if (source.service !== 'ic-ms' && source.service !== 'id-ms') replace('service', getOperationMeta(operation)?.service ?? 'ic-ms');

  const confidence = source.confidence;
  if (!isConfidenceInRange(confidence)) replace('confidence', 0);

  const reason = source.reason;
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || boundAiText(reason, MAX_AI_IDENTIFIER_LENGTH) !== reason)) {
    remove('reason');
  }

  const confidenceReason = source.confidenceReason;
  if (confidenceReason !== undefined && confidenceReason !== null) {
    const bounded = typeof confidenceReason === 'string' ? boundAiText(confidenceReason, MAX_AI_TEXT_LENGTH) : '';
    if (!bounded) remove('confidenceReason');
    else if (bounded !== confidenceReason) {
      next.confidenceReason = bounded;
      record('confidenceReason', 'bounded');
    }
  }

  const checkedTarget = checkTarget(source.target);
  keysRemoved += checkedTarget.keysRemoved;
  if (checkedTarget.outcome) {
    if (checkedTarget.target === undefined) delete next.target;
    else next.target = checkedTarget.target;
    record('target', checkedTarget.outcome);
  }

  if (Object.keys(fields).length === 0 && keysRemoved === 0) return { operation: raw, fields, keysRemoved };
  return { operation: next as unknown as OperationClassification, fields, keysRemoved };
}

/**
 * Coerce a model's JSON into a trusted OperationClassification. Returns null if
 * the operation is missing or outside the catalogued set — we never trust a
 * free-text operation. Service / class / scope are derived from the catalogue
 * (not from what the model claimed) so the model cannot mark a read as a
 * writable op.
 */
export function normalizeAIOperation(raw: unknown): OperationClassification | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const op = o.operation;
  if (typeof op !== 'string' || !isValidOperation(op)) return null;
  const operation = op as IntentOperation;

  const confidence = typeof o.confidence === 'number' && o.confidence >= 0 && o.confidence <= 1 ? o.confidence : 0.5;

  // The reason text is the model's: bound it, and the number of entries, here too (boundOperationCandidates).
  const candidates = Array.isArray(o.candidates)
    ? boundOperationCandidates(
        o.candidates
          .map((c) => (c && typeof c === 'object' ? c as Record<string, unknown> : null))
          .filter((c): c is Record<string, unknown> => !!c && typeof c.operation === 'string' && isValidOperation(c.operation as string))
          .map((c) => ({ operation: c.operation as IntentOperation, confidence: typeof c.confidence === 'number' ? c.confidence : 0.5, ...(typeof c.reason === 'string' ? { reason: c.reason } : {}) }))
      ).candidates
    : undefined;

  // make() derives service/class/scope from the catalogue, ignoring whatever
  // the model claimed for those fields.
  return make(operation, {
    confidence,
    ...(cleanTarget(o.target) ? { target: cleanTarget(o.target) } : {}),
    ...(candidates && candidates.length ? { candidates } : {}),
    ...(typeof o.reason === 'string' ? { reason: o.reason } : {}),
  });
}

function pickTarget(a?: OperationTarget, b?: OperationTarget): OperationTarget | undefined {
  if (a && Object.keys(a).length) return a;
  if (b && Object.keys(b).length) return b;
  return undefined;
}

/** Pick the safer operation when the two classifiers disagree (see reconcile). */
function chooseConservative(ai: OperationClassification, det: OperationClassification): OperationClassification {
  // Don't write when one side reads this as a read/delete.
  if (!ai.inScope && det.inScope) return ai;
  if (!det.inScope && ai.inScope) return det;
  // Both writable: never pick a create over a submit-existing (duplicate hazard).
  if (ai.operation === 'submitExistingDraft') return ai;
  if (det.operation === 'submitExistingDraft') return det;
  // Otherwise fall back to the deterministic safety net.
  return det;
}

/**
 * Reconcile the AI classification (primary, nuanced, typo-tolerant) with the
 * deterministic classifier (the conservative safety net). Conservative
 * classification is the whole point (design doc §3, §10): we never let a single
 * path silently turn a "submit my existing draft" into a create, and any genuine
 * disagreement is surfaced as `candidates` rather than guessed.
 */
export function reconcileOperation(
  ai: OperationClassification | null,
  det: OperationClassification
): OperationClassification {
  if (!ai) return det;

  // Typo / parse recovery: when one side can't tell, trust the other.
  if (det.operation === 'unknown' && ai.operation !== 'unknown') {
    return { ...ai, reason: ai.reason, target: pickTarget(ai.target, det.target) };
  }
  if (ai.operation === 'unknown' && det.operation !== 'unknown') {
    return { ...det, reason: det.reason, target: pickTarget(det.target, ai.target) };
  }

  // Agreement: take AI (calibrated confidence, candidates), merge the id and reason.
  if (ai.operation === det.operation) {
    // Force confidence to deterministic's value when they agree
    // Deterministic is authoritative for reason (defined/inferred/unresolvable)
    return { ...ai, confidence: det.confidence, reason: det.reason, target: pickTarget(ai.target, det.target) };
  }

  // Disagreement: pick the safer op and surface both — never silently enact a
  // write the safety net disagrees with.
  const conservative = chooseConservative(ai, det);
  const seen = new Set<IntentOperation>();
  const candidates = [
    { operation: ai.operation, confidence: ai.confidence, reason: 'AI classification' },
    { operation: det.operation, confidence: det.confidence, reason: 'deterministic classification' },
  ].filter((c) => (seen.has(c.operation) ? false : (seen.add(c.operation), true)));

  // Trust deterministic at extremes (1.0 explicit, 0.0 unresolvable) even in disagreement
  const finalConfidence = det.confidence === 1.0 || det.confidence === 0.0
    ? det.confidence
    : Math.min(Math.max(ai.confidence, det.confidence), 0.9);  // Cap intermediate disagreement at 0.9

  return {
    ...conservative,
    confidence: finalConfidence,
    reason: 'inferred',
    confidenceReason: 'AI and deterministic classifiers disagree — multiple interpretations possible',
    candidates,
    target: pickTarget(ai.target, det.target),
  };
}
