## Context

See proposal.md - Why/What Changes. Current state:

- The reason string is emitted in exactly one place:
  `src/tools/intent-resolution.ts` (the `pushWarning(aiResult, {...})` call in
  the "only AI succeeded" branch of `mergeAIandRegexResults`, ~line 1746). It
  is a plain string literal; there is no TypeScript union, enum, Zod enum or
  JSON schema listing warning reasons (verified by grepping `src/`,
  `packages/`, `prompts/`, `shared-prompts/` — the only other occurrence is a
  comment at ~line 188).
- Nothing reads the reason programmatically. The comment at ~line 188 states
  it is a non-gating single-path-failure warning; the dispatch gate is driven
  by an explicit divergence/grounding set, which does not include it.
- The audit trail (`resolution_audit.warnings`, JSONB, written by
  `src/db/audit-repository.ts`) persists the full `warnings[]` array, so
  historical rows contain the old reason string.
- The sibling warning `AI_PATH_FAILED` already calls the non-AI path "the
  deterministic regex path" in its message.

## Goals / Non-Goals

**Goals:**
- `warnings[].reason` is `DETERMINISTIC_PATH_FAILED` (not `REGEX_PATH_FAILED`)
  with a matching message, everywhere the warning is produced, asserted or
  documented as current behaviour.

**Non-Goals:**
- No change to when the warning fires, to dispatch gating, or to the
  backfill that runs in the same branch.
- No change to `AI_PATH_FAILED`, including its "deterministic regex path"
  message wording.
- No rename of internal identifiers (`regexResult`, `intentRegexResolution`,
  `resolution_path` values such as `'regex'` / `'regex-fallback'`). Those are
  internal or persisted-enum names with different blast radius; out of scope.
- No rewrite of historical records: archived OpenSpec changes, `prds/done/`
  and already-written audit rows keep the old string.

## Decisions

**Hard rename, no alias.** Emit only `DETERMINISTIC_PATH_FAILED`.
- Alternative considered: emit both reasons for a deprecation window. Rejected
  — it would double the entry in `warnings[]` for every AI-only resolution,
  every consumer that renders warnings would show two near-identical lines,
  and the request was a rename, not an addition.
- Alternative considered: keep `REGEX_PATH_FAILED` and only change the
  message. Rejected — the reason code is the public contract and is what
  consumers match on; changing only the prose leaves the misleading name.

**Message becomes `Deterministic resolution failed (<reason>); this result is
from the AI path only.`** Only the leading noun changes; the interpolated
failure reason and the trailing clause are kept so any consumer parsing the
tail of the message is unaffected.

**Changelog fragment type is `breaking`.** The response contract's reason
vocabulary changes; a consumer matching the old string silently stops
matching. `breaking` is the accurate classification even though the code
change is one line.

**KB docs live in a submodule.** The two doc mentions are in
`examples/knowledgebase/im`, a separate git repo. The fix is a commit inside
the submodule, but it is deliberately NOT part of this PR: that commit has to
be pushed and merged in the submodule's own repo first, and only then can the
pointer here be bumped to a commit that exists on the remote (bumping to an
unpushed commit would break the submodule checkout in CI). The docs fix and
the pointer bump are therefore a follow-up (task 4.1 stays open), and the two
KB pages keep describing `REGEX_PATH_FAILED` in the interim.

**The main-spec `Purpose` text is edited directly.** The
`fixed-connectivity-domain-test-coverage` Purpose paragraph mentions the old
reason; delta specs cannot change a Purpose, so that line is edited in
`openspec/specs/fixed-connectivity-domain-test-coverage/spec.md` as part of
archiving.

## Risks / Trade-offs

- [External consumer matches on `REGEX_PATH_FAILED` and silently stops
  matching] → `breaking` changelog fragment; the only in-repo consumers
  (tests) are updated here. Residual: the KB API-reference doc still lists
  the old reason until the follow-up submodule docs change and pointer bump
  land (task 4.1), so the documentation is stale for that interval.
- [Audit trail now holds two reason strings for the same condition across
  time] → No in-repo code queries audit rows by warning reason (verified:
  `audit-repository.ts` only inserts `warnings`). Historical rows are not
  migrated; anyone querying history by reason must match both values.
  Documented in the changelog fragment.
- [A stale `REGEX_PATH_FAILED` mention is missed] → Final check is a repo
  grep that must return only archived changes, `prds/done/`, and the
  changelog fragment/this change's own artifacts.

## Migration Plan

No data migration and no deploy ordering: the change is a string in a
stateless response path. Rollback is reverting the PR (and, once it has
landed, the follow-up submodule pointer bump); rows written in the interim
carry the new reason and are harmless.
