## 1. Spec delta

- [x] 1.1 Author `specs/ai-only-resolution-defaults-backfill/spec.md` as a plain MODIFIED delta (header unchanged, full requirement text, the existing scenario verbatim plus the new "Independent gating warnings are not attributed to the backfill" scenario); verify the requirement text names no unshipped warning reason (`grep -rn AI_ONLY_UNCORROBORATED openspec/changes/clarify-backfill-warning-requirement/specs` returns nothing)
- [x] 1.2 Re-check each claim in proposal.md and design.md against the current tree (code at `src/tools/intent-resolution.ts`, both main specs, tests) and confirm nothing in `docs/`, `tests/`, `src/` or `openspec/specs/` pins the broad reading (done: the old sentence appears only in the requirement itself, in the archived change `2026-11-21-rename-regex-path-failed-warning`, and in the title of the unit test at `tests/unit/tools/intent-resolution-merge.test.ts:859`, which passes because its fixture is `grounded`, see design.md)
- [x] 1.3 Run `openspec validate clarify-backfill-warning-requirement --strict` and `openspec status --change clarify-backfill-warning-requirement`; verify both are clean (valid; all four artifacts done)

## 2. Release notes

- [x] 2.1 Add `changelog.d/clarify-backfill-warning-requirement.misc.md` (one short paragraph, type `misc`, no behaviour change); verify the filename matches `<desc>.<type>.md` with a type from `pyproject.toml`

## 3. Review and closeout

- [x] 3.1 Open the PR with the Cross-Agent Review request (review `type: design`, spec-only change) per `docs/cross-agent-reviews.md`; verify the review reaches a terminal state and CI is green or skipped (Done: PR #162; Codex round 2 verified CR-001 RESOLVED; merged as `8c823499`.)
- [x] 3.2 After merge, archive the change (`/opsx:archive`) and confirm `openspec/specs/ai-only-resolution-defaults-backfill/spec.md` contains the new requirement text and both scenarios, and that `git grep -n "beyond the existing" openspec/specs` no longer finds the old sentence (archived 2026-11-22)
