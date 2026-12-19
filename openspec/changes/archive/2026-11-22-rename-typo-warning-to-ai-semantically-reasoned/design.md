## Context

See proposal.md - Why. Current state (line numbers are on main at 38b889f1; each was
checked by reading that revision):

- **No product code emits the warning.** `INPUT_TYPO_CORRECTED` appears in `src/` and
  `packages/` nowhere. The only product text that names it is
  `prompts/intent-resolution.md`: the instruction paragraph "Typo-corrected warning"
  (line 245), the last sentence of the "A fuzzy (0.85) location or service type
  resolves" rule (line 281), the worked example "On Typo Corrected (resolves, with a
  warning)" (lines 342-351, entry at 348 with message `Corrected 'laodbanse' to 'load
  balancer'.`) and the reason list in the entry-shape rule (line 356).
- **The AI receives the raw text, not a corrected one.** `doIntentResolution` only
  trims it (`const trimmedIntent = intent.trim()`, `src/tools/intent-resolution.ts:2051`)
  and passes that to the AI both in the system prompt (line 2089) and in the user
  message (line 2092). There is no earlier correction step.
- **The sanitizer is reason-agnostic.** `isWellFormedResolutionError` keeps an entry
  whose `code`, `reason` and `message` are strings and whose `httpStatus` is a number
  (lines 435-441), and `RESOLUTION_ERROR_SCHEMA` declares `reason: z.string()` (line 198;
  the comment at line 181 says it "is a plain string, not a runtime-validated enum").
  A new reason therefore needs no code.
- **The warning is not a gate.** `DISPATCH_GATING_WARNING_REASONS` (line 898) does not
  contain it, and gating reads `reason` (lines 1981 and 3853). The earlier change that
  introduced the warning (`fix-ai-typo-confidence-gate`, D3) kept it out of the set on
  purpose: an AI-written warning is optional and cannot be a gate. Renaming it cannot
  change `dispatch.ready`.
- **The audit trail persists it.** `buildResolutionAuditData` sets `warnings:
  result.warnings ?? null` (line 3672), `src/db/audit-repository.ts:75` inserts it as
  JSONB into `resolutions.warnings` (`migrations/001_create_resolutions_table.sql:23`),
  and the write is an INSERT only. The audit read side filters on session, spec, domain,
  operation, resolved and a date range, never on `warnings` (`ResolutionsQueryFilters`,
  `src/db/audit-query-service.ts:18`). Rows already written therefore keep
  `INPUT_TYPO_CORRECTED` and the "Corrected ..." message and are not migrated.
- **Other places that name the old reason** (all found with `git grep` on that
  revision): unit tests `intent-resolution-prompt-contract.test.ts` (lines 224-227,
  231-234, 253-260, 336-344), `intent-resolution-ai-warning-sanitization.test.ts` (126),
  `intent-resolution-ai-only-dispatch-gate.test.ts` (214, 262, 360, 734, 808) and
  `intent-resolution-divergence-gate.test.ts` (368-399); the user guide
  `docs/nlp-natural-language-guide.md` (96-97, 119, 124); three changelog fragments
  (`changelog.d/docs-typo-correction-guide.doc.md`,
  `changelog.d/fix-ai-typo-confidence-gate.bugfix.md`,
  `changelog.d/clarify-backfill-warning-requirement.misc.md`); and the requirement text of
  three main specs (below). The KB docs submodule `examples/knowledgebase/im` does not
  name it (a grep found nothing).
- **Spec text**: `ai-fuzzy-match-confidence-gate/spec.md:76-95` (requirement and two
  scenarios), `ai-error-entry-shape/spec.md:16` and `:34-38`,
  `ai-only-resolution-defaults-backfill/spec.md:111` and `:129-130`.

## Goals / Non-Goals

**Goals:**
- The warning is named for what happened: the reason is `AI_SEMANTICALLY_REASONED` and
  the message reads `AI semantically reasoned '<input term>' to '<resolved term>'.`
- The prompt no longer names the old reason anywhere, and a test proves it.

**Non-Goals:**
- No change to when the AI emits the warning. The trigger (a term that was not an exact
  knowledge-base alias, resolved by inferring the intended term, that is, a misspelling)
  is unchanged and is not broadened to abbreviations, synonyms or anything else.
- No change to the typo examples, the strategy or the "CRITICAL RULE" in the prompt's
  "Typo & Misspelling Handling" section (lines 219-243), and none to the rule that a
  fuzzy 0.85 match resolves (line 281): only the sentence in it that names the warning
  changes.
- No change to `code: "VALIDATION_WARNING"`, `httpStatus: 200`, the non-gating
  behaviour, or dispatch gating.
- No change to `src/`: no code emits, validates or maps this reason.
- No code-side mapping from the old reason to the new one, and no alias.
- No rewrite of historical records: archived OpenSpec changes, `prds/done/`,
  `docs/CHANGELOG.md` and already-written audit rows keep the old reason.
- No rewording of spec prose that describes the behaviour rather than the warning
  ("typo correction", "the corrected term", the Purpose of
  `ai-fuzzy-match-confidence-gate`); see Risks.

## Decisions

**Rename the warning, keep it.** The user chose to keep the warning and give it an
honest name rather than drop it.
- Why: the warning's job (archived `fix-ai-typo-confidence-gate`, D3) is to tell the
  caller why the result carries a sub-1.0 confidence, and the user guide tells readers to
  check its message against what they meant. Only the name and message misdescribe the
  mechanism.
- Alternative considered: drop the warning entirely. Rejected by the user: the caller
  then has no signal that a term was inferred, and the guide and specs that describe it
  would have to be rewritten rather than renamed.
- Alternative considered: keep `INPUT_TYPO_CORRECTED` as it is. Rejected by the user:
  it keeps the claim that a correction step ran, which is false.

**Hard rename, no alias.** Only `AI_SEMANTICALLY_REASONED` is instructed.
- Why: this is how the earlier `REGEX_PATH_FAILED` rename was done. Here the AI writes
  the warning, so an alias would mean asking the model for two entries per misspelled
  intent, and every consumer that renders warnings would show two lines for one event.
- Alternative considered: instruct both reasons for a deprecation window. Rejected for
  that reason.

**The reason names what the AI did, the message shows the mapping.** `AI semantically
reasoned 'sydni' to 'Sydney'.` keeps the `'<input term>' to '<resolved term>'` shape of
the old message, so a reader or a consumer that parses the quoted terms is unaffected.
- Why: only the verb changes; the information is the same.

**Prompt-only change; the prompt is the single source of truth.** Because no code
references the reason, no code can normalise a stale one: if the model emitted
`INPUT_TYPO_CORRECTED` the sanitizer would pass it through unchanged.
- Why this matters: the only guard against the old name coming back is the prompt text
  and the tests over it. The prompt-contract tests are kept (their four assertions are
  structural) and renamed, and one new negative test asserts that the prompt no longer
  contains `INPUT_TYPO_CORRECTED`. That test is written first and must fail against
  today's prompt (RED).
- Alternative considered: add a code-side shim that rewrites the old reason to the new
  one. Rejected: it adds a dependency on a specific AI-written string to code that is
  deliberately reason-agnostic, and the hard rename is meant to retire the old name.

**Trigger unchanged and not broadened.** The new name sounds broader than "typo", so
the prompt paragraph keeps the existing trigger wording and its "do not add it when
every term matched exactly" rule.
- Why: broadening what the AI flags is a behaviour change that needs its own spec and
  measurement; this change is about the name.

**Requirement replaced (REMOVED + ADDED), not modified.** The title "Typo correction is
flagged with a non-gating warning" carries the framing being retired and a requirement
title cannot be renamed through MODIFIED. One title cannot be in both REMOVED and ADDED,
so the replacement has a new title. A scratch `openspec archive` confirmed the sync
leaves the new requirement in place, removes the old one and applies the two MODIFIED
blocks. The other two capabilities need only the reason swapped, so they are MODIFIED
with the full current requirement copied and only that value changed.
- The new requirement also states that the prompt does not name the retired reason.
  It is a testable statement of the hard rename, in the place where the earlier rename
  stated "the old reason SHALL NOT be emitted" (there it was code-enforced; here only the
  prompt can be).

**Docs: edit the captured response in place, no re-capture.** In
`docs/nlp-natural-language-guide.md` the captured response (lines 96-97) takes the new
reason, and its message becomes `AI semantically reasoned 'lonch' to 'launch', 'laodbanse'
to 'load balancer', and 'Sydni' to 'Sydney'.`; the bullet (line 124) is renamed and keeps
"informational", "check it matches what you meant" and "the AI writes it so it can be
absent", and adds that it is not verified against the knowledge base; the caption (line
119) says that the warning's name and message were edited after the capture.
- Why: the user chose editing over a live re-capture. This extends the stated deviation
  from the execute-then-document rule in `docs/CLAUDE.md` that the other wording change
  in the same PR already needs, and it is flagged in the PR. The model writes the
  message, so a fresh capture would differ from the edited text anyway.

**Changelog fragment type is `breaking`.** A consumer matching on the old reason
silently stops matching. The fragment says that, that there is no alias, and that old
audit rows keep the old reason.

## Risks / Trade-offs

- [The prompt change shifts AI integration results] → run only the AI integration files
  that read `confidence`, `errors[0]` or `warnings`, one feature at a time, before merge:
  at minimum `intent-edge-cases-1` (the only file with misspelled inputs such as
  `surgicle`, `laodbanse` and `sydni`), `intent-edge-cases-2`, `intent-resolution-7` and
  `intent-resolution-4`. A prompt change can break an AI integration file that was not
  run locally.
- [The new name sounds broader than "typo" and the model emits it for non-misspelling
  inferences such as an abbreviation or a synonym] → the prompt keeps the original
  trigger wording and the "do not add when every term matched exactly" rule, and the
  warning is informational and non-gating, so over-emission costs a line in `warnings[]`
  and no dispatch decision.
- [A consumer or UI keyed on `INPUT_TYPO_CORRECTED` silently stops matching] → the old
  reason was never in a tagged release (introduced 2026-11-21, newest tag 2026-07-25), so
  only consumers of `main` or the dev cluster can be affected; no in-repo consumer reads
  the reason (only tests, updated here); the PR description calls out the rename.
- [Audit trail holds two reasons for the same condition across time] → no in-repo code
  queries audit rows by warning reason; historical rows are not migrated; the PR
  description tells anyone querying history to match both values.
- [Stale unreleased changelog fragments name the old warning:
  `docs-typo-correction-guide.doc.md`, `fix-ai-typo-confidence-gate.bugfix.md` and
  `clarify-backfill-warning-requirement.misc.md`] → checked: `towncrier` consumes
  `changelog.d` at release (`.github/workflows/release.yml`), and all three fragments
  are newer than the newest tag, so they are unreleased. Each is amended to the new name
  so the release notes do not describe a reason that no longer exists. No new `breaking`
  fragment is added, because the old name was never published.
- [Spec and guide prose still says "typo correction" and "the corrected term" next to a
  warning that no longer says "corrected"] → left on purpose: that prose describes what
  the AI resolved, not the warning's name, and rewording it is a separate, larger edit.
  Revisit if it confuses readers.
- [The edited captured response in the guide is not a real capture] → the caption says so
  and the PR flags the deviation.

**Failure mode considered:** the model keeps writing the old reason (from habit or a
stale prompt in a deployed pod). The sanitizer would pass it through, so a response
could carry `INPUT_TYPO_CORRECTED` after this change. Nothing in code can detect that by
design. The prompt-contract negative test prevents the prompt itself from naming it, the
AI integration run in the verification step shows that misspelled inputs still resolve
(no integration test asserts `AI_SEMANTICALLY_REASONED` or its absence, so it does not
show that the model writes the new warning; the optional live spot-check in task 6.6
does), and a stale pod resolves by redeploying the new prompt, as with any prompt change.

## Migration Plan

No data migration and no deploy ordering: the change is prompt text, docs and specs, and
the response path is stateless. Rollback is reverting the commit; audit rows written in
the interim carry the new reason and are harmless. Rows written before the change keep
the old reason and are not migrated.
