## Why

When a misspelled service type or location resolves, the AI adds a warning
`{ "code": "VALIDATION_WARNING", "reason": "INPUT_TYPO_CORRECTED", "message":
"Corrected 'sydni' to 'Sydney'.", "httpStatus": 200 }`. "Corrected" reads as if
a correction step ran on the input before the AI saw it. None does: the AI
receives the text as typed and reasons to the intended term itself. The
warning is also not produced by any code; only the prompt asks the model for
it. Name it for what happened: the AI semantically reasoned from the term as
typed to the term it resolved.

## What Changes

- **BREAKING**: the warning's `reason` is renamed from `INPUT_TYPO_CORRECTED`
  to `AI_SEMANTICALLY_REASONED`, and its `message` from
  `Corrected '<input term>' to '<resolved term>'.` to
  `AI semantically reasoned '<input term>' to '<resolved term>'.` The new
  entry is `{ "code": "VALIDATION_WARNING", "reason":
  "AI_SEMANTICALLY_REASONED", "message": "AI semantically reasoned 'sydni' to
  'Sydney'.", "httpStatus": 200 }`. Hard rename: the old reason is not emitted
  alongside the new one and no alias is kept.
- Nothing else about the warning changes. It is still written by the AI (so a
  result can occasionally come back without it), still informational, still
  not verified against the knowledge base, still non-gating, and `code` and
  `httpStatus` are as before.
- The trigger is unchanged and not broadened: the AI adds it when a term in
  the intent was not an exact knowledge-base alias and it resolved the intent
  by inferring the intended term (a misspelling).
- The prompt `prompts/intent-resolution.md` is the only place that names the
  warning in the product, so it is the only product change: the instruction
  paragraph (line 245), the sentence at the end of the resolve-or-refuse rule
  (line 281), the worked example (lines 342-351) and the reason list in the
  entry-shape rule (line 356). No `src/` change: the sanitizer keeps any
  well-formed AI warning whatever its `reason`.
- The user guide section that shows and explains the warning
  (`docs/nlp-natural-language-guide.md`) is updated to the new name and
  message.
- Spec text that names the old reason or example is updated in three
  capabilities (below). Archived OpenSpec changes and `prds/done/` are left
  as they are.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `ai-fuzzy-match-confidence-gate`: the "Typo correction is flagged with a
  non-gating warning" requirement names the old reason in its text and
  scenarios and calls the warning a correction. It is replaced by an
  equivalent requirement, "A semantically reasoned resolution is flagged with a
  non-gating warning", using the new reason (REMOVED + ADDED, because a
  requirement title cannot be renamed through MODIFIED and one title cannot be
  in both REMOVED and ADDED). The new requirement also states that the prompt
  no longer names the retired reason.
- `ai-error-entry-shape`: the first requirement's example reason list and the
  "Warning in the canonical shape is preserved" scenario use the new reason
  (MODIFIED).
- `ai-only-resolution-defaults-backfill`: "Backfill adds no warning beyond
  DETERMINISTIC_PATH_FAILED" names the AI's own warning as its example, in its
  text and in one scenario; both use the new reason (MODIFIED).

## Impact

- **Prompt**: `prompts/intent-resolution.md` lines 245, 281, 342-351, 356.
  Because this is a prompt change it can shift AI results; see design.md Risks.
- **Code**: none in `src/`.
- **API contract**: REST `POST /api/v1/nlp/resolutions` and the MCP
  `resolveIntent` tool return the new reason and message in `warnings[]` when
  the AI writes the warning. Tool input/output schemas are unchanged (`reason`
  and `message` are plain strings). Any consumer that matches on
  `INPUT_TYPO_CORRECTED` must switch to `AI_SEMANTICALLY_REASONED`.
- **Tests**: the prompt-contract test and the fixtures that carry the old
  reason in `intent-resolution-ai-warning-sanitization`,
  `intent-resolution-ai-only-dispatch-gate` and
  `intent-resolution-divergence-gate`; plus a new negative prompt-contract
  assertion that the prompt no longer names the old reason.
- **Docs**: `docs/nlp-natural-language-guide.md` (captured response, the
  bullet that explains it, and the caption that says what was edited after the
  capture).
- **Audit trail**: `resolutions.warnings` already holds the old reason and
  message for rows written before this change; those rows are not migrated.
- **Release notes**: no new fragment. `INPUT_TYPO_CORRECTED` was introduced on
  2026-11-21 (commit `31e8fac0`, PR #156) and no tag contains it (newest tag
  2026-07-25), so it was never published. A `breaking` fragment would tell
  readers about a rename of something they never had. The three unreleased
  fragments that name it (`docs-typo-correction-guide.doc.md`,
  `fix-ai-typo-confidence-gate.bugfix.md`,
  `clarify-backfill-warning-requirement.misc.md`) are amended to the new name
  instead, so the release notes describe the warning as it ships. The rename
  only affects consumers of `main` or the dev cluster, and the PR description
  says so.
