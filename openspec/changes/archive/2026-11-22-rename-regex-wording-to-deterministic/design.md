## Context

See proposal.md - Why. Current state (line numbers are `src/tools/intent-resolution.ts`
on main at 38b889f1 unless another file is named; each was checked by reading that
revision):

- Fourteen message strings (eleven distinct texts: lines 874 and 953, and 1769,
  2136 and 2161, repeat the same text) across thirteen warning sites call the
  non-AI path "regex". Twelve sites use `pushWarning(...)` and one pushes directly onto
  `aiResult.warnings` (`OPERATION_DIVERGENCE`, line 1898):

  | Line | `reason` | Old text | New text |
  |---|---|---|---|
  | 694 | `LOCATION_DIVERGENCE` | `AI and regex disagreed on location; regex's location ("<regex id>") was used instead of AI's ("<AI id>").` | `AI and deterministic resolution disagreed on location; the deterministic location ("<det id>") was used instead of AI's ("<AI id>").` |
  | 695 | `LOCATION_DIVERGENCE` | `AI and regex disagreed on location; AI's value was kept ("<AI id>"), but regex independently computed a different value ("<regex id>").` | `AI and deterministic resolution disagreed on location; AI's value was kept ("<AI id>"), but the deterministic path independently computed a different value ("<det id>").` |
  | 860 | `TARGETS_DIVERGENCE` | `AI and regex disagreed on targets (<fields>). AI values returned as authoritative.` | `AI and deterministic resolution disagreed on targets (<fields>). AI values returned as authoritative.` |
  | 874 | `AI_VALUE_UNCORROBORATED` | `AI's value for <fields> matches neither regex's resolved value nor the system's fallback default — treat with extra caution before overriding.` | `... matches neither the deterministic path's resolved value nor the system's fallback default — ...` |
  | 941 | `CONSTRAINTS_DIVERGENCE` | `AI and regex disagreed on constraints (<fields>). AI values returned as authoritative.` | `AI and deterministic resolution disagreed on constraints (<fields>). ...` |
  | 953 | `AI_VALUE_UNCORROBORATED` | same text as 874 (constraints path) | same as 874 |
  | 1150 | `PREFERENCE_DIVERGENCE` | `AI and regex disagreed on preferredAccessTechnology (both valid for <serviceType>); AI's value ("<AI>") was kept (soft preference), but regex independently computed "<regex>".` | `AI and deterministic resolution disagreed on preferredAccessTechnology (both valid for <serviceType>); AI's value ("<AI>") was kept (soft preference), but the deterministic path independently computed "<det>".` |
  | 1171 | `PREFERENCE_DIVERGENCE` | `AI's preferredAccessTechnology ("<AI>") is not valid for <serviceType>; regex's value ("<regex>") was used instead.` | `... ; the deterministic path's value ("<det>") was used instead.` |
  | 1198 | `PREFERENCE_DIVERGENCE` | `... is not valid for <serviceType> and regex had no fallback value — it was removed.` | `... and the deterministic path had no fallback value — it was removed.` |
  | 1593 | `DOMAIN_AMBIGUITY_DIVERGENCE` | `${aiAmbiguous ? 'AI' : 'Regex'} flagged competing services (...), but ${aiAmbiguous ? 'regex' : 'AI'} resolved confidently to "..." ...` | `'Regex'` becomes `'Deterministic resolution'` and `'regex'` becomes `'deterministic resolution'` |
  | 1769, 2136, 2161 | `AI_PATH_FAILED` | `AI resolution failed (<reason>); this result is from the deterministic regex path only.` | `... this result is from the deterministic path only.` |
  | 1898 | `OPERATION_DIVERGENCE` | `AI and regex operations differ. AI operation returned as authoritative.` | `AI and deterministic operations differ. AI operation returned as authoritative.` |

  Line 1754 (`DETERMINISTIC_PATH_FAILED`) already says "Deterministic resolution
  failed" and is not touched. The exact new templates are the ones in the delta
  spec's ADDED requirement. The wording for the three `PREFERENCE_DIVERGENCE`
  messages follows the same pattern as the location messages; it is a judgment
  call, not a quote from an earlier decision.
- A message is a plain string. `RESOLUTION_ERROR_SCHEMA` declares `message:
  z.string()` (line 199) and the sanitizer `isWellFormedResolutionError` checks only
  that it is a string (lines 435-441).
- Nothing reads a warning's message programmatically. Dispatch gating reads
  `reason`: `DISPATCH_GATING_WARNING_REASONS.has(w.reason)` (lines 1981 and 3853).
  A grep of `src/` and `packages/` for `.message` string matching finds only
  unrelated error handling (`src/core/session-utils.ts`, `src/core/error-handling.ts`),
  none on `warnings[]`.
- The audit trail persists the full `warnings[]` array, message text included:
  `buildResolutionAuditData` sets `warnings: result.warnings ?? null` (line 3672),
  `src/db/audit-repository.ts:75` inserts it as JSONB into `resolutions.warnings`
  (`migrations/001_create_resolutions_table.sql:23`), and the write is an INSERT
  only. The audit read side filters on session, spec, domain, operation, resolved
  and a date range, never on `warnings` (`ResolutionsQueryFilters`,
  `src/db/audit-query-service.ts:18`). Rows already written therefore keep the old
  message text and are not migrated.
- One model-facing line also says "regex": `prompts/intent-resolution.md:37`
  ("Numeric values from regex", in the table of what to extract from the intent).
- The main spec `intent-divergence-corroboration` describes the non-AI path as
  "regex" at lines 5, 20, 25, 27, 32, 34, 40, 42, 43, 48, 66 and 72, and the
  scenario title at line 25 ("matches neither regex-resolved value nor hardcoded
  fallback default") is close to the shipped `AI_VALUE_UNCORROBORATED` message.
  No spec quotes any other message above.

## Goals / Non-Goals

**Goals:**
- No `warnings[].message` that `resolveIntent` builds while reconciling the two paths
  calls the non-AI path "regex"; it says "deterministic" instead, with the same
  structure and interpolated values as before.
- The wording is pinned by tests and by a spec requirement, so it cannot silently drift
  back.

**Non-Goals:**
- No change to any warning `reason`, `code` or `httpStatus`, to when a warning is
  emitted, to dispatch gating, or to any interpolated value.
- No rename of internal identifiers (`intentRegexResolution`,
  `mergeAIandRegexResults`, `mergeAIandRegexResultsInner`, `regexResult`,
  `reconcile*FromRegex`). Different blast radius and no consumer benefit.
- No change to logger text (for example `'AI and regex disagree on targets'`): logs are
  operator-facing, not part of the response contract.
- No change to code comments.
- No change to the `resolution_path` values `'regex'`, `'regex-fallback'` and `'both'`
  (`src/db/audit-types.ts:27-31`). They are a persisted enum in the audit trail; the
  user docs that describe them (`docs/nlp-dev-cluster-commands.md:1435-1438`) stay.
- No rewrite of historical records: archived OpenSpec changes, `prds/done/`,
  `docs/CHANGELOG.md`, the existing changelog fragments (`changelog.d/64.bugfix.md`,
  `changelog.d/68-domain-ambiguity-override-gate.feature.md` quote the old text as
  release notes of what those PRs did), `docs/analysis/*` (internals, by function
  name) and already-written audit rows.
- No change to real regex code, and none to the prose other in-flight OpenSpec
  changes use for the path (`fix-empty-preferences-passthrough`,
  `copilot-gpt6-responses-routing`): that is not response text.
- No change to the `examples/knowledgebase/im` submodule in this PR (see Decisions).

## Decisions

**Rewrite the noun phrase that names the path; keep everything else.** Each message
keeps its sentence structure, its trailing clause and every interpolated value. Only
the words that name the path change.
- Why: consumers or humans that parse the tail of a message ("AI values returned as
  authoritative", "Use override:true to dispatch anyway") are unaffected, and the diff
  is reviewable line by line. The earlier rename made the same choice.
- Alternative considered: reword the messages more freely while touching them.
  Rejected: scope creep in a change whose point is vocabulary, and it would make the
  BREAKING impact larger than needed.

**The term is "deterministic" ("deterministic resolution", "the deterministic path").**
- Why: it is the name the response contract already uses
  (`DETERMINISTIC_PATH_FAILED`, line 1754's "Deterministic resolution failed") and the
  user guide already describes this path as "a deterministic lookup"
  (`docs/nlp-natural-language-guide.md:69`).
- Alternative considered: "rule-based". Rejected: a third name for one thing.
- Alternative considered: "non-AI". Rejected: defined by what it is not, and the
  reason code already says deterministic.
- Alternative considered: "alias matching". Rejected: the path also extracts targets,
  constraints and operation class, so it is too narrow for several of these messages.

**Fix the response text only; leave identifiers, logger text, comments and persisted
enum values.**
- Why: only response text is part of the public contract that the earlier change
  called a leak. The `resolution_path` values are persisted in the audit trail and
  renaming them is a data migration with a different risk profile.
- Alternative considered: sweep every "regex" in `src/`. Rejected: most hits are
  real regex code or internal names, and the sweep would touch far more than the
  contract.
- Alternative considered: change nothing and document "regex" as a term. Rejected:
  it keeps a name that is wrong and now inconsistent with `DETERMINISTIC_PATH_FAILED`.

**Change the one model-facing prompt line too** (`prompts/intent-resolution.md:37`,
"Numeric values from regex" becomes "Numeric values from the deterministic path").
- Why: it is the same leak, and leaving it would keep "regex" in the one document the
  model reads. It is an instruction, not response text, so the risk is that a prompt
  change shifts model output; see Risks.

**The contract lives in `intent-divergence-corroboration`, as one ADDED requirement.**
The requirement covers every reconciliation warning, not only the divergence ones,
because `AI_PATH_FAILED` is the symmetric single-path warning and uses the same word.
- Why: the capability already names `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE` and
  `AI_VALUE_UNCORROBORATED`, and the earlier rename also added an explicit message
  contract (to `ai-only-resolution-defaults-backfill`) because no spec stated one.
- Alternative considered: a new capability for warning-message wording. Rejected for
  now: a spec with one requirement about prose; revisit if more message contracts
  accrue.
- Alternative considered: `skip_specs: true`. Rejected: the message text is an
  externally visible contract and the existing spec prose already uses the old name.

**`Uncorroborated AI target/constraint values are flagged distinctly` is replaced
(REMOVED + ADDED), not modified.** Verified with `openspec validate`: a MODIFIED block
that renames a scenario is rejected ("omits scenario(s) the current spec still has"),
and the same title in REMOVED and ADDED is rejected ("present in both ADDED and
REMOVED"). Three of its scenario titles contain "regex", so the replacement gets a new
title that names the reason, as the earlier rename did. A scratch `openspec archive`
confirmed the sync leaves the new requirement, the modified one and the added one in
place and removes the old one. "AI remains authoritative regardless of corroboration
status" has no "regex" in a title, so it is MODIFIED.

**The Purpose paragraph is edited directly at archive.** A delta cannot change a
Purpose, so the "regex extraction" wording in the main spec's Purpose is edited by hand
when the change is archived, as the earlier rename did for its Purpose.

**User docs: edit the quoted string only, no live re-capture.** The affected samples
(`docs/nlp-natural-language-guide.md:211`, `docs/nlp-dev-cluster-commands.md:1422`)
need a specific AI/deterministic disagreement or an AI failure to reproduce, which a
live capture cannot be made to produce on demand. The edit is justified by a unit test
that pins each new template. This is a stated deviation from the execute-then-document
rule in `docs/CLAUDE.md`, approved for this change.

**The KB submodule docs are an optional follow-up, and nothing in them is stale.**
`examples/knowledgebase/im` is a separate git repo (pinned at `99eb3126`). Its docs still
call the non-AI path "regex" in prose (`baseline/intent/nlp-ms/api-reference/01-endpoints.md:304-307`,
`architecture/03-pipeline-stages.md:180` and `:607`, `architecture/nlp_ms_solution_brief.md:202`,
`architecture/04-confidence-scoring.md:204-206`, `examples/surgical-slice-basic.json:48`), but
an exact-fragment search of the whole KB for each changed message (for example
`AI and regex disagreed`, `regex independently`, `matches neither regex`, `regex had no`,
`Regex flagged`, `AI and regex operations differ`, `deterministic regex path`) found no verbatim
quote of any of them. The short-fragment hits (`regex path only` at `01-endpoints.md:307`,
`deterministic regex path` at `03-pipeline-stages.md:607`, `regex's location` at
`03-pipeline-stages.md:180`, `regex's value` at `01-endpoints.md:305` and
`nlp_ms_solution_brief.md:202`) are prose and reason-table descriptions, not message text.
Rewording that prose is optional and its commit must be pushed and merged in its own repo
before the pointer here can move, so, as the earlier rename did
(`kb-docs-deterministic-path-failed`), it is a follow-up and not part of this PR.

**Changelog fragment type is `breaking`.** A consumer matching on the old text silently
stops matching. The `reason` values did not change, so the fragment tells consumers to
match on `reason`.

## Risks / Trade-offs

- [A consumer matches on the old message text and silently stops matching] → `breaking`
  changelog fragment that points consumers at `reason`; the only in-repo readers
  (tests) are updated here. The KB docs in the submodule describe the path as "regex" in
  prose but quote none of the changed messages, so no consumer-facing text there goes
  stale; rewording it is the optional follow-up above.
- [The prompt line change shifts AI integration results] → run only the AI integration
  files that read `confidence`, `errors[0]` or `warnings`, one feature at a time, before
  merge: at minimum `intent-edge-cases-1`, `intent-edge-cases-2`, `intent-resolution-7`
  and `intent-resolution-4`. A prompt change can break an AI integration file that was not run
  locally.
- [Audit trail holds two wordings for the same condition across time] → no in-repo
  code queries audit rows by message (`ResolutionsQueryFilters` has no warnings filter);
  historical rows are not migrated, and the changelog fragment says so.
- [A message template is edited into a different shape, for example a lost
  interpolation] → one unit test per new template pins the exact text.
- [A stale "regex" message is missed, leaving one response with mixed vocabulary] →
  final leftover grep over `src/`, `tests/`, `docs/` (excluding `docs/analysis` and
  `docs/CHANGELOG.md`) must return only logger text, comments, identifiers, the
  `resolution_path` values and test titles.
- [Hand-edited doc samples drift from live output] → the pinning unit test; the
  deviation is flagged in the PR.

**Failure mode considered:** a partial rename. If only some of the thirteen sites are
changed, a single response can carry `AI and deterministic resolution disagreed on
location` next to `AI and regex disagreed on targets`, which is worse than before. The
per-template tests and the leftover grep are there to catch that, and the delta spec
scenario "No reconciliation warning message calls the path regex" states the rule as one
check.

## Migration Plan

No data migration and no deploy ordering: the change is a set of strings in a stateless
response path plus one prompt line. Rollback is reverting the commit (and, if the optional
KB follow-up was made, its submodule pointer bump). Audit rows written in the interim carry
the new wording and are harmless.
