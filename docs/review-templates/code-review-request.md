# Code review request (template)

**Use:** Copy this file's content into `.agent-reviews/active/<branch>-<yyyy-mm-dd>-<short-slug>.md`, fill in every placeholder, then hand off per `docs/cross-agent-reviews.md`. Findings the reviewer appends use the shared `CR-NNN` format in that same document, not this template.

**Methodology:** `docs/cross-model-review-guide.md` §4 (code review protocol). Apply its required lenses and required finding evidence in full; this template only shapes the request body.

```yaml
---
branch: <branch-name>
base: main
requester: <claude|codex>
reviewer: <claude|codex>
reviewer_model: <model-name> (<reasoning-effort>)  # gpt-6-luna (xhigh) for routine changes or gpt-6.1-terra (medium) for complex ones — see docs/cross-agent-reviews.md "Reviewer model"
type: code
created: <yyyy-mm-dd>
---
```

## Objective

<What decision or confidence should this review provide? e.g. "confirm safe to merge", "confirm no regression before the next PRD builds on this".>

## Scope

<Files, components, or diff to inspect, and how to get it, e.g. `git diff main...<branch>`.>

## Out of scope

<Unrelated legacy issues, cosmetic style already enforced by tooling, settled decisions, or other explicit exclusions.>

## Source specs

<Which docs govern this change — the OpenSpec change's `proposal.md`/`design.md`/`spec.md` under `openspec/changes/<name>/`, a PRD issue, or relevant `docs/` — so the reviewer checks spec alignment, not just whether the code runs.>

## Evidence available

<Tests run and their results, validation scripts run, coverage, or other proof already gathered.>

## Known limitations

<Anything not covered by this change or deliberately deferred.>

## Required lenses (from the guide, §4)

Correctness, security, reliability, maintainability, testing, compatibility. See the guide for what each lens covers — do not skip any that apply to the changed code.
