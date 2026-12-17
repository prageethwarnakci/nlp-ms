# Architecture review request (template)

**Use:** Copy this file's content into `.agent-reviews/active/<branch>-<yyyy-mm-dd>-<short-slug>.md`, fill in every placeholder, then hand off per `docs/cross-agent-reviews.md`. Findings the reviewer appends use the shared `CR-NNN` format in that same document, plus the principle assessment and risk register below.

**Methodology:** `docs/cross-model-review-guide.md` §6 (architecture review protocol). Apply its required lenses and the twelve challenge questions in full; this template only shapes the request body.

```yaml
---
branch: <branch-name-or-N/A-for-a-standalone-architecture-doc>
base: main
requester: <claude|codex>
reviewer: <claude|codex>
reviewer_model: <model-name> (<reasoning-effort>)  # gpt-6-luna (xhigh) for routine changes or gpt-6.1-terra (medium) for complex ones — see docs/cross-agent-reviews.md "Reviewer model"
type: architecture
created: <yyyy-mm-dd>
---
```

## Objective

<What decision should this review produce? e.g. "confirm this change to the MCP-vs-Plugin boundary is sound before more tool logic depends on it".>

## Scope

<System boundaries, the MCP-vs-Plugin split, integration with IC-MS/ID-MS, or deployment topology to inspect. Not a line-by-line code review — inspect implementation only where it reveals an architectural property or violation.>

## Out of scope

<Minor API/style review, or anything better handled as a design or code review instead.>

## Requirements and constraints

<Long-term requirements (security, resilience, operability, evolution, cost) and this repo's own architecture principles this must satisfy — see `CLAUDE.md`'s MCP vs Plugin Architecture section and existing Engram architecture memories.>

## Fixed or already-approved decisions

<Anything the reviewer should treat as settled rather than re-litigate — check Engram for existing `architecture-*` memories on this topic first.>

## Evidence available

<Architecture diagrams, Engram architecture memories, OpenSpec design docs, capacity/traffic data, or other material already produced.>

## Known limitations

<Anything deliberately deferred or out of scope for this round.>

## Required output: principle assessment and risk register

The reviewer must return these filled in, per the guide §6:

For each applicable principle: **Compliant**, **Partially compliant**, **Non-compliant**, or **Not applicable**. For non-compliance, state the reason, risk, remediation, and whether an explicit exception is required.

| Risk | Probability | Impact | Treatment | Owner | Decision date |
|---|---|---|---|---|---|
| <risk> | <probability> | <impact> | <treatment> | <owner> | <date> |
