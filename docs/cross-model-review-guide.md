# Cross-Model Review Guide

**Document status:** Ported and adapted from the `im`/Intent Platform SDD practice (`sdd/templates/cross-model-review-guide.md`), 2026-07-31. Section 9 (model role assignments) is adapted for this repo's actual two-agent pool (Claude Code, Codex); everything else is unchanged, since the methodology itself is repo-agnostic.

**Purpose:** A standing protocol for using multiple AI models to review code, technical designs, and system architecture consistently, independently, and with evidence.

## 1. Operating principles

1. **Review the right level.** Separate implementation correctness, solution design, and long-term system structure.
2. **Use a common contract.** Every reviewer receives the same context, scope, constraints, severity model, and output format.
3. **Give reviewers distinct jobs.** Independent perspectives are more valuable than duplicate reviews.
4. **Require evidence.** Findings must identify where the concern exists, why it matters, and how it could fail.
5. **Do not reopen settled decisions casually.** Challenge fixed decisions only when the evidence shows a material risk.
6. **Prefer actionable findings.** Do not report style preferences, unrelated legacy issues, or unsupported speculation.
7. **Reconcile, do not vote.** Resolve disagreements using evidence and explicit assumptions, not majority opinion.

## 2. Review lifecycle

### Phase 1 — Prepare

Create one review request containing:

- Objective and change summary
- Review type: code, design, or architecture
- In-scope artefacts
- Out-of-scope topics
- Requirements and constraints
- Fixed or already-approved decisions
- Relevant tests, diagrams, ADRs, contracts, and operational context
- Required output format and completion rule

### Phase 2 — Review independently

Assign different perspectives to different models. Do not share one model's findings with another until independent reviews are complete.

### Phase 3 — Reconcile

A coordinator merges duplicates, tests disagreements against the evidence, and preserves unresolved uncertainty.

### Phase 4 — Decide and track

Produce one recommendation, explicit approval conditions, owners for follow-ups, and any required tests, ADRs, or author decisions.

### Phase 5 — Verify closure

Re-review changed areas and confirm that every blocker has been resolved or explicitly accepted by the accountable owner.

## 3. Common review contract

Use this header for every review request:

```markdown
# Review request

## Objective
[What decision or confidence should this review provide?]

## Review type
[Code | Technical design | Architecture]

## Context
- Change or proposal:
- Repository, branch, PR, or document:
- Intended behaviour or outcome:
- Relevant requirements:
- Constraints:
- Fixed decisions:

## Scope
[Files, components, flows, contracts, tests, and deployment changes to inspect.]

## Out of scope
[Unrelated defects, cosmetic style, settled decisions, or other exclusions.]

## Evidence available
[Links or paths to code, tests, diagrams, ADRs, schemas, metrics, and operational data.]

## Required output
Use the output format and severity definitions in this guide.

## Completion rule
Consider the review complete only when all required lenses were considered, findings are evidence-based, uncertainty is stated, duplicates are consolidated, and a final recommendation is given.
```

## 4. Code review protocol

### Objective

Determine whether the implementation is correct, safe, maintainable, compatible with the approved design, and adequately tested. Identify actionable defects and material risks—not personal preferences.

### Scope

Review:

- Changed files and direct call paths
- Tests covering the changed behaviour
- New or changed APIs, events, schemas, configuration, migrations, and deployment settings
- Unchanged code only when needed to understand impact

Do not review unrelated legacy problems, formatting enforced by tooling, or unrelated refactors.

### Required lenses

- **Correctness:** logic, edge cases, null/empty/malformed/duplicate/boundary inputs, state transitions, error propagation, transactions, concurrency, and idempotency.
- **Security:** authentication, authorisation, validation, injection, secrets, sensitive logging, insecure defaults, dependencies, and data isolation.
- **Reliability:** timeouts, retries, backoff, partial failure, duplicate delivery, ordering, resource leaks, restart recovery, and graceful degradation.
- **Maintainability:** complexity, naming, coupling, duplication, abstractions, testability, and non-obvious decisions.
- **Testing:** acceptance criteria, negative paths, boundaries, failure paths, mocks, brittleness, and whether tests prove the intended behaviour.
- **Compatibility:** API/event/schema evolution, migrations, configuration, deployment, rollback, and backward compatibility.

### Required finding evidence

Every finding must include:

- File path and line, symbol, or configuration key
- Problem and realistic failure scenario
- Evidence or violated requirement
- Recommended correction
- Confidence: High, Medium, or Low
- Whether it blocks merge

## 5. Technical design review protocol

### Objective

Determine whether the proposed solution can satisfy its functional and non-functional requirements before substantial implementation begins.

### Scope

Review component responsibilities, data and control flows, APIs/events, state management, failure handling, security boundaries, deployment, observability, testing feasibility, migration, and rollback.

Do not reopen explicit organisational standards or fixed technology choices unless they create a demonstrable critical risk. State the consequence of retaining the decision.

### Required lenses

- **Requirement coverage:** missing, contradictory, or unverifiable requirements; concrete design mechanisms for each requirement.
- **Responsibilities and boundaries:** ownership, cohesion, coupling, circular dependencies, and leaked internal models.
- **Data design:** source of truth, ownership, consistency, schema evolution, retention, caching, concurrency, and auditability.
- **Integration:** contracts, versioning, idempotency, ordering, duplicates, timeouts, retries, backpressure, rate limits, and dependency failure.
- **Security:** identity, authorisation, tenant isolation, classification, encryption, secrets, and auditability.
- **Operations:** health, metrics, logs, traces, alerts, capacity, deployment, rollback, and disaster recovery.
- **Simplicity and feasibility:** unnecessary components, operational burden, team capability, hidden dependencies, and simpler alternatives.
- **Testing:** unit, contract, integration, failure-injection, performance, security, and end-to-end validation.

### Questions the reviewer must answer

1. Does the design solve the stated problem?
2. Is every important requirement mapped to a mechanism?
3. Which assumptions are most likely to be wrong?
4. What happens during partial failure, deployment, rollback, and recovery?
5. Where can data become inconsistent, duplicated, lost, or exposed?
6. What will be hardest to build, test, or operate?
7. Is there a materially simpler alternative?
8. Which decisions require ADRs or author input?
9. Is the design ready for implementation?

### Required output additions

Include a requirement-coverage matrix:

| Requirement | Design mechanism | Status | Notes |
|---|---|---|---|
| [requirement] | [mechanism] | Covered / Partial / Missing | [notes] |

Also list missing decisions, assumptions and their cheapest validation method, suggested ADRs, and objective conditions required before implementation.

## 6. Architecture review protocol

### Objective

Assess whether the system structure is aligned with business capabilities and organisational principles and can meet long-term requirements for security, resilience, operability, evolution, and cost.

### Scope

Review system boundaries, bounded contexts, domain/data ownership, integration styles, platform dependencies, trust boundaries, availability, scalability, deployment topology, operational ownership, migration, technology lifecycle, cost, and organisational implications.

Do not perform a line-by-line code review or minor API/style review. Inspect implementation only when it reveals an architectural property or violation.

### Required lenses

- **Business/domain alignment:** capability mapping, bounded contexts, ownership, shared models, and team boundaries.
- **Coupling and cohesion:** runtime, deployment, data, temporal, synchronous-chain, and change-amplification coupling.
- **Data architecture:** systems of record, duplication, consistency, lineage, residency, retention, governance, evolution, and analytics access.
- **Integration architecture:** synchronous versus asynchronous choices, event ownership, command/event semantics, contracts, versioning, idempotency, ordering, backpressure, and failure isolation.
- **Reliability:** failure domains, redundancy, single points of failure, recovery objectives, capacity, degradation, regional/platform outage, and recovery complexity.
- **Security:** trust boundaries, identity propagation, least privilege, tenant isolation, segmentation, secrets, encryption, auditability, and threat-model coverage.
- **Platform/deployment:** deployment independence, environment consistency, configuration, scaling, traffic, upgrades, rollback, infrastructure dependencies, and lock-in.
- **Operability:** ownership, SLOs, observability, incident response, runbooks, alerting, capacity planning, and troubleshooting.
- **Evolution:** adding capabilities, replacing components, migrating data, evolving contracts, retiring legacy systems, reversibility, and parallel delivery.
- **Cost and organisational fitness:** infrastructure, licensing, staffing, specialist skills, cognitive load, governance, and opportunity cost.

### Challenge questions

1. Where is coupling strongest?
2. What is the largest failure domain?
3. Which decision is hardest to reverse?
4. Where is data ownership ambiguous?
5. Which assumptions depend on perfect network or dependency behaviour?
6. Can teams deploy and evolve independently?
7. Does the operating model match team ownership?
8. What changes at ten times the traffic, data, or team count?
9. What happens during a regional or platform outage?
10. Is the architecture more complex than the business problem requires?
11. Which risks should be accepted, mitigated, transferred, or avoided?
12. Is the architecture fit for approval?

### Principle assessment

For each applicable principle, record **Compliant**, **Partially compliant**, **Non-compliant**, or **Not applicable**. For non-compliance, state the reason, risk, remediation, and whether an explicit exception is required.

Also provide a risk register with probability, impact, treatment, owner, and decision date.

## 7. Severity model

Use the smallest severity that accurately reflects the evidence.

| Level | Meaning |
|---|---|
| **Blocker / Critical** | Must not merge or approve. Critical security, data loss, severe outage, regulatory exposure, fundamental design failure, or inability to proceed safely. |
| **High** | Likely production defect, major requirement gap, serious reliability/security risk, substantial redesign, or significant future coupling/cost. |
| **Medium** | Meaningful defect or weakness that should normally be fixed in the current change or before the affected implementation proceeds. |
| **Low** | Limited-risk improvement with clear engineering value. |
| **Question** | Missing decision or clarification required from the author; not yet a confirmed defect. |
| **Observation** | Useful non-blocking information or longer-term consideration. |

Never inflate severity to make a preference sound urgent. Label assumptions and confidence explicitly.

## 8. Standard output format

```markdown
## Review summary

- Recommendation: [APPROVE | APPROVE WITH CONDITIONS | REQUEST CHANGES | REVISE | REJECT]
- Readiness: [NOT READY | PARTIALLY READY | READY]
- Overall risk: [LOW | MEDIUM | HIGH | CRITICAL]
- Areas reviewed:
- Areas not verified:
- Finding count by severity:
- Strongest aspect:
- Largest unresolved risk:

## Findings

### [Severity] Short title

- Location or design area:
- Category or principle:
- Requirement affected:
- Problem:
- Failure/evolution scenario:
- Evidence:
- Recommended action:
- Alternative, if relevant:
- Confidence: [High | Medium | Low]
- Blocking: [Yes | No]
- Status: [OPEN]

## Positive observations

[Strong choices worth preserving.]

## Follow-ups and missing decisions

[Non-blocking work, owners, validation steps, ADRs, and due dates.]

## Final verdict

[One concise paragraph explaining the recommendation and conditions.]
```

This full report format is for standalone review documents. Within the lighter-weight `.agent-reviews/` file exchange (`docs/cross-agent-reviews.md`), the `### CR-NNN` finding format is the standard — it carries the same required evidence (file/location, problem, evidence, recommended correction, confidence, blocking) in a terser shape suited to an ongoing back-and-forth rather than a single delivered report.

## 9. Model role assignments

Use the same review contract, but prepend one role instruction per model. This repo's reviewer pool is two agents — Claude Code and Codex — so use the pairing below rather than the guide's original three-model split; if a third reviewer is ever added, the architecture-specialist role is still available to assign.

### Claude — primary engineering reviewer

```text
Act as the primary senior engineering reviewer.
Prioritise deep reasoning, behaviour across components, edge cases, failure paths, maintainability, feasibility, and whether the implementation satisfies the intended outcome. Do not spend time on cosmetic issues.
```

### Codex — independent adversarial reviewer

```text
Act as an independent adversarial reviewer. Do not assume another reviewer is correct. Prioritise demonstrable defects, incorrect assumptions, security and reliability failures, weak tests, compatibility issues, and evidence-backed challenges. Reject unsupported or purely stylistic findings.
```

This repo runs Codex reviews on one of two model/reasoning-effort pairs, picked by the change's complexity — `gpt-6-luna` at `xhigh` for routine changes (and first when unsure), `gpt-6.1-terra` at `medium` for complex or high-risk ones, with luna's doubts escalated to terra by the requester, never by luna itself — applied via explicit `codex exec` flags rather than `.codex/config.toml` (gitignored, personal) — see `docs/cross-agent-reviews.md`'s "Reviewer model" section. Every review request records the actual model in its `reviewer_model` frontmatter field.

### Architecture specialist (unassigned — use either agent for an architecture-type review)

```text
Act as an architecture review board member. Prioritise system boundaries, coupling, data ownership, failure domains, security boundaries, operability, evolution over three to five years, platform fit, cost, and organisational fit. Avoid implementation comments unless they reveal an architectural violation.
```

## 10. Reconciliation protocol

**Scope note:** this section applies only when *multiple independent reviews* of the same artefact need merging into one coordinator report (Phase 3 of the lifecycle in §2) — not to the everyday single-reviewer exchange in `docs/cross-agent-reviews.md`. That document's six-status vocabulary (`OPEN`/`NEEDS_INFO`/`ACCEPTED`/`DISAGREED`/`RESOLVED`/`CLOSED`) is the only vocabulary valid inside a live `.agent-reviews/*.md` file; the six reconciliation outcomes below are for a separate, standalone coordinator report produced *after* independent reviews are already in hand, not a replacement for it. If this repo's actual usage stays single-reviewer (the common case with a two-agent pool), this section rarely applies in practice.

Give the coordinator all independent reviews and the original review request. For every finding:

1. Merge duplicates while preserving the strongest evidence.
2. Map the finding to the correct scope: code, design, or architecture.
3. Classify disagreements as factual, severity, design preference, or missing context.
4. Resolve disagreements when the available evidence permits.
5. Do not use majority voting.
6. Remove unsupported, duplicate, and purely stylistic findings.
7. Preserve unresolved disagreements with the exact evidence or author answer needed.
8. Reassess severity after duplicates and dependencies are understood.
9. Produce one prioritised action list and one final recommendation.

Use these statuses:

- **ACCEPTED:** Finding is valid and requires the stated action.
- **REJECTED:** Finding is unsupported, incorrect, out of scope, or not material.
- **DUPLICATE:** Covered by another finding; link the canonical finding.
- **NEEDS AUTHOR INPUT:** A decision or context answer is required.
- **NEEDS TEST OR EVIDENCE:** The concern can be resolved by targeted proof.
- **FOLLOW-UP:** Valid but intentionally deferred and assigned outside the current change.

A reconciled finding should contain: canonical title, severity, scope, evidence, impact, agreed action, owner, status, and due point.

## 11. Adoption instructions for Claude

Adopt this document as a standing review protocol.

When asked to review code, a design, or architecture:

1. Identify the review type and state it.
2. Request or infer the objective, scope, exclusions, constraints, and evidence; state reasonable assumptions.
3. Apply only the relevant protocol and lenses.
4. Inspect surrounding context when necessary, but do not expand scope silently.
5. Report only actionable, evidence-based findings.
6. Separate confirmed defects from questions, assumptions, and observations.
7. Use the severity model and standard output format exactly.
8. If another review is provided, reconcile it using Section 10 rather than copying it.
9. End with a clear recommendation and objective approval conditions.
10. Never claim tests, files, tools, or evidence were inspected when they were not available.

If required context is missing, continue with explicit assumptions where safe. Ask for clarification only when proceeding would make the review unreliable or materially change the recommendation.

## 12. Minimal invocation template

```markdown
Use `docs/cross-model-review-guide.md` as the standing review protocol.

Review type: [Code | Technical design | Architecture]
Objective: [decision or confidence required]
Scope: [files, components, documents, or flows]
Out of scope: [explicit exclusions]
Context and requirements: [links or summary]
Constraints and fixed decisions: [list]
Evidence available: [tests, diagrams, ADRs, metrics, contracts]

Apply the relevant protocol, report evidence-based findings using the standard format, and finish with a recommendation and objective conditions for approval.
```
