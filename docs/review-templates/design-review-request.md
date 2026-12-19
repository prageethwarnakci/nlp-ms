# Technical design review request (template)

**Use:** Copy this file's content into `.agent-reviews/active/<branch>-<yyyy-mm-dd>-<short-slug>.md`, fill in every placeholder, then hand off per `docs/cross-agent-reviews.md`. Findings the reviewer appends use the shared `CR-NNN` format in that same document, plus the requirement-coverage matrix below.

**Methodology:** `docs/cross-model-review-guide.md` §5 (technical design review protocol). Apply its required lenses and the nine review questions in full; this template only shapes the request body.

```yaml
---
branch: <branch-name-or-N/A-for-a-pre-implementation-proposal>
base: main
requester: <claude|codex>
reviewer: <claude|codex>
reviewer_model: <model-name> (<reasoning-effort>)  # gpt-6-luna (xhigh) for routine changes or gpt-6.1-terra (medium) for complex ones — see docs/cross-agent-reviews.md "Reviewer model"
type: design
created: <yyyy-mm-dd>
---
```

## Objective

<What decision should this review produce? e.g. "confirm the design is ready for implementation", "confirm this doesn't need a separate architecture review".>

## Scope

<The OpenSpec change's `design.md` (`openspec/changes/<name>/design.md`), or other proposal, to inspect, and where to find it.>

## Out of scope

<Fixed technology choices or organisational standards not being reopened, unless they create a demonstrable critical risk — state which, if any.>

## Requirements and constraints

<The functional/non-functional requirements this design must satisfy, and any hard constraints (this repo's MCP-vs-Plugin architecture split, existing Engram architecture decisions, service boundaries with IC-MS/ID-MS).>

## Fixed or already-approved decisions

<Anything the reviewer should treat as settled rather than re-litigate.>

## Evidence available

<Diagrams, contracts, related Engram architecture memories, prior spikes, or other material already produced.>

## Known limitations

<Anything the design deliberately leaves open or defers.>

## Required output: requirement-coverage matrix

The reviewer must return this table filled in, per the guide §5:

| Requirement | Design mechanism | Status | Notes |
|---|---|---|---|
| <requirement> | <mechanism> | Covered / Partial / Missing | <notes> |

Also list missing decisions, assumptions and their cheapest validation method, suggested Engram architecture memories to save, and objective conditions required before implementation.
