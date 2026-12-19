
# AGENTS.md

This file provides guidance to coding agents (Codex, Claude Code, and other
agent CLIs) when working with code in this repository. Claude Code reads
`CLAUDE.md`, which points here for the shared instructions below and adds a
small set of Claude Code-specific items on top (see `CLAUDE.md`).

**Size budget:** keep this file at or under 32,768 bytes. Codex loads only
that much of it (`project_doc_max_bytes`), so a Codex reviewer never sees text
past the cut; `tests/unit/docs/agents-md-budget.test.ts` fails when the file
grows past it. Put reference material in `docs/` and link it from here.

## Cross-agent review detection

Detect the other agent's review activity actively — don't rely on
remembering to check `scripts/check-codex-reviews.sh` before every request.

- **After filing a review request** (Cross-Agent Review Protocol below):
  start a background wait for the single, bounded event of it reaching a
  terminal state — poll `scripts/check-codex-reviews.sh` on a ~60-120s
  interval until the request's filename no longer appears in its output,
  using your harness's background-execution capability, then read the
  result.
- **Watching for incoming requests** naming you as `reviewer` is the
  symmetric, indefinite case — a session-length watch, same poll interval,
  using `scripts/check-codex-reviews.sh <your-agent-name>` (the script's
  optional first argument overrides the default `codex` filter) as the
  condition. Start reviewing the moment a match appears — no human
  go-ahead needed, since a reviewer only reads and appends findings, never
  touches application code.

See `CLAUDE.md` for the Claude Code-specific mechanism (Bash
`run_in_background` for the first case, the Monitor tool for the second).

## Engram project memory

This repository's canonical Engram project is defined in
`.engram/config.json`.

At the beginning of substantial work:

1. Call `mem_current_project`.
2. Confirm that the detected project matches `.engram/config.json`.
3. Search Engram within the current project for relevant decisions.

Save confirmed memories using project scope. Do not invent or vary the
project name.

## Engram Workflow

At the start of substantial work, search Engram for relevant memories for this repository.

Use Engram only as persistent supporting memory. The authority order is:

1. Current user instruction
2. Current repository code and specifications
3. AGENTS.md and CLAUDE.md
4. ADRs and other version-controlled design records
5. Engram memory

Before ending a substantial coding session:

1. Save confirmed architectural decisions and reusable lessons.
2. Save a concise handoff if work remains incomplete.
3. Include paths to authoritative repository files.
4. Never store secrets or confidential data in memory.

## OpenSpec + Task Master Hybrid (2026-07-28)

New work starts with OpenSpec (`/opsx:propose`, then `/opsx:apply`), not Task
Master's `parse_prd`. The full rule, and the Task Master rule to enumerate
every tag before answering a "what's pending" question, are in
`docs/dev/openspec-task-master.md`.

## ⚠️ MANDATORY TASK COMPLETION CHECKLIST ⚠️

**🔴 BEFORE MARKING ANY TASK/SUBTASK AS COMPLETE:**

□ **Unit Tests Written First**: Write unit tests BEFORE implementing code
□ **Integration Tests Written**: Write integration tests for new functionality
□ **Positive + Negative Tests**: Both success and error cases covered
□ **Run ONLY New Tests**: Execute `npm run test:integration -- {feature-name}` (NOT full batch)
□ **All New Tests Pass**: All tests for the feature must pass
□ **No Failures**: Fix any failing tests before claiming done

**❌ TASK IS NOT COMPLETE IF:**
- Tests were not written before implementation (violates TDD)
- Integration tests are failing
- New code lacks test coverage (unit + integration)
- You ran full test batch instead of specific feature tests
- Negative test cases are missing

## PERMANENT INSTRUCTIONS

1. **Always Write Integration Tests**: When making code changes, you MUST write or update integration tests
2. **Never Claim Done with Failing Tests**: A task is NOT complete if any tests are failing
3. **Always Check for Reusability**: Search codebase for existing functions before implementing new ones
4. **Never Hardcode AI Prompts**: All prompts go in `prompts/` directory, loaded dynamically (see existing code for pattern)
5. **Never Create Branches Directly — Always Use Worktrees**: When starting feature work (including `/nlp-prd-start`), use `/nlp-worktree-prd` for PRD-numbered work; for anything else destined for `main` (a doc fix, a process update), create a worktree/branch manually per the Git Worktrees for Feature Work section below. Never edit `main`'s working tree directly, even if a skill instructs you to.
6. **Ask a Human Only for a Significant Design Decision**: If a spec, task, PRD, or OpenSpec change is ambiguous or incomplete, first check whether the open point falls under the human design gate (below). If it does, or you cannot tell whether it does, stop and ask. If not, decide it yourself: pick the reading that changes the least, and record the choice and why in the PR description, and in the OpenSpec `design.md` if any.

## ⚠️ TESTING WORKFLOW — MANDATORY TDD APPROACH ⚠️

**CRITICAL: Follow Test-Driven Development (TDD) for ALL feature work:**

### Phase 1: Write Tests First ✍️
- **Write unit tests** for business logic, validation, edge cases
- **Write integration tests** covering positive AND negative scenarios
- **Both test types required** before implementing any code
- Test structure: happy path + error cases + edge cases

### Phase 2: Implement Code 💻
- Only after tests are written
- Implement to pass the written tests
- Do NOT run tests during implementation

### Phase 3: Run ONLY New Tests 🧪
- **NEVER run full test batch** (`npm run test:integration`)
- **ONLY run tests you just wrote** to validate implementation
- Skip cluster setup: tests reuse existing cluster from setup phase

### Phase 4: Integration Validation ✅
- Once new tests pass, verify no regressions
- Run full suite only if requested by user
- Mark task complete when new tests pass

---

## Test Execution Rules — NO EXCEPTIONS

### ❌ FORBIDDEN
```bash
# DO NOT DO THIS — runs entire batch
npm run test:integration
npm run test:integration:batch:intent
npm run test:integration:batch:infra

# DO NOT run full suite when fixing specific tests
npm run test:unit
```

### ✅ ALWAYS DO THIS
```bash
# Run only NEW tests you just wrote (by filename pattern)
npm run test:integration kb-reingest          # Only kb-reingest tests
npm run test:integration -- kb-deduplication # Only dedup tests

# Run ONLY failing tests from a batch
npm run test:integration kb-reingest          # Run specific file
# Fix failures, then re-run same pattern (not full batch)
```

### Test File Naming Convention
```
tests/unit/core/{feature-name}.test.ts
tests/integration/tools/{feature-name}.test.ts
```

Usage:
```bash
npm run test:integration -- {feature-name}   # Runs ONLY that feature's tests
```

### Cluster Reuse Flags

`--skip-cluster`, `--skip-build` and the memory-saving `SKIP_*` variables are
in `docs/dev/integration-testing-guide.md` ("Cluster Reuse Flags and
Long-running Tests").

---

## Test Structure Requirements

### ✅ Required: Positive AND Negative Tests

Every feature test file must include:
- **Positive tests** (happy path, valid inputs, success cases)
- **Negative tests** (invalid inputs, error conditions, edge cases)

Example structure:
```typescript
describe('Feature Name', () => {
  describe('Positive Cases', () => {
    it('should succeed with valid input', async () => { /* ... */ });
    it('should handle edge case correctly', async () => { /* ... */ });
  });

  describe('Negative Cases', () => {
    it('should reject missing required field', async () => { /* ... */ });
    it('should return 400 on invalid format', async () => { /* ... */ });
    it('should return 401 without auth', async () => { /* ... */ });
    it('should handle timeout gracefully', async () => { /* ... */ });
  });
});
```

### Test Failure Workflow
1. Run new test file: `npm run test:integration -- feature-name`
2. **All tests fail initially** — this is expected (red phase)
3. Implement code to make tests pass
4. Re-run SAME test file: `npm run test:integration -- feature-name`
5. When all pass (green phase), task is complete
6. **Do NOT run full batch** — only the specific feature tests

---

## Integration Tests

```bash
npm run test:unit                      # Fast unit tests (no cluster)
(cd packages/agentic-tools && npm ci && npm run test:unit)  # agentic-tools plugin unit tests: own package, not reached by the line above (CONTRIBUTING.md "Unit tests")
npm run test:integration -- pattern    # Run specific test by filename pattern
```

### Recurring Audit — Integration Test Coverage

Every file under `tests/integration/**/*.test.ts` must be claimed by a local
batch (`run-integration-tests.sh`), a CI matrix job (`.github/workflows/ci.yml`),
or a documented exclusion. Run this whenever a new integration test file is
added, or periodically:

```bash
npm run audit:test-coverage   # scripts/audit-integration-test-coverage.sh
```

Exits non-zero and lists any orphaned file. Fix by adding it to a `BATCH_*`
entry, a CI matrix job, or the script's `EXCLUSIONS` list (with the reason
recorded in `docs/integration-test-coverage.md`). See
`docs/analysis/integration-test-coverage.md` for the full batch/CI-matrix
breakdown as of 2026-07-14.

### Cluster Reuse and Long-running Tests

Reusing the cluster between runs, and sending a long run's output to
`./tmp/`: `docs/dev/integration-testing-guide.md` ("Cluster Reuse Flags and
Long-running Tests").

### ❌ Broken Test Execution Pattern (DO NOT USE)
```bash
# These run ENTIRE test suite — forbidden
npm run test:integration
npm run test:integration:batch:infra
npm run test:integration:batch:intent
```

**Why:** Runs all batches, creates cluster 3x, wastes 15+ minutes per run. User feedback: "only run failing tests, no batch tests"

### Dev Cluster Deployment

Deploying the dev cluster (`npm run dev:deploy`), syncing CI credentials
(`./scripts/sync-ci-secrets.sh`) and the AI provider configuration rules are in
`docs/dev/dev-environment.md`; the dev-cluster troubleshooting notes are in
`docs/troubleshooting.md`.

## Directory-Specific Instructions

**ALWAYS check for and follow CLAUDE.md files in subdirectories:**

| Directory | Key Requirement |
|-----------|-----------------|
| `docs/` | Execute-then-document: Run commands, capture real output, then document |
| `tests/integration/` | Use `toMatchObject` pattern, `beforeAll` cleanup, `describe.concurrent` |

## Project Conventions

**AI Prompts**: Store in `prompts/` (internal) or `shared-prompts/` (user-facing). Never hardcode.

**Temporary Files**: Always use `./tmp` for any temporary files, never `/tmp`

**Test Clusters**: Integration tests create `./kubeconfig-test.yaml` in project root

**Git Commits**: CI never runs in this repository (`ci.yml` is disabled for good; never enable it). It runs in the public mirror `prageethwarnakci/nlp-ms` for pushes to `main` and `agent/**` branches and posts a `mirror-ci` commit status on your commit (`gh pr checks`); a branch named otherwise gets none. See `docs/dev/ci-mirror.md`.

**Changelog Fragments**: Place in `changelog.d/` using towncrier naming: `<description>.<type>.md` where type must match `pyproject.toml` types: `feature`, `bugfix`, `breaking`, `doc`, `misc`. Example: `465-fix-duplicate-env.bugfix.md`. Do NOT use shorthand like `.fix.md` — towncrier won't recognize it.

**Running Integration Tests via CI**: When the local cluster is unavailable (e.g., in use by parallel work), push your `agent/...` branch: the mirror runs the full matrix and posts `mirror-ci`. To rerun it: `gh run rerun <id> -R prageethwarnakci/nlp-ms`.

## Git Worktrees for Feature Work

Ported from the `im`/Intent Platform SDD practice (`agent-playbooks/common/architecture-guardrails.md` §10/§13), 2026-07-30 — supersedes this repo's earlier "small changes: commit direct to main" convention.

**Never commit directly to `main`.** Any change destined for `main` — code or documentation-only — starts with a dedicated Git branch and worktree, lands via a pull request, and merges only after required checks pass. Creating that branch/worktree and opening the PR is expected default behavior for a task that changes files, not an action to withhold until separately asked.

**Claiming an issue:** every agent and session marks a GitHub issue when it picks it up and skips the issues others have picked up. This comes before the worktree below. The claim is made once, by whoever starts the work: the orchestrator when it dispatches a unit for the issue, otherwise the agent that works it. On 2026-12-06 issue #399 got two open PRs, #443 and #444, from two dispatches two minutes apart, both editing `src/tools/dispatch-intent.ts`, because nothing told the second picker that the first had taken it. The `status: in progress` label is the mark.
- **Before picking or dispatching an issue,** skip any issue that carries the label (`gh issue list --label 'status: in progress' --limit 200 --json number,title`, or `gh issue view <number> --json labels` for one candidate; `gh issue list` stops at 30 by default). A dispatched unit does not skip the issue its dispatcher claimed for it (the claim comment names the unit) and does not label it again. Also check that no open PR references it (`gh pr list --state open --search '<number>' --json number,title,headRefName`) and that no `agent/dispatch-*` branch exists for it (`git ls-remote --heads origin 'agent/dispatch-*'`).
- **When picking an issue,** in the same step as starting the work, add the label (`gh issue edit <number> --add-label 'status: in progress'`) and post one short comment (`gh issue comment <number>`) naming the unit, its branch and the base commit.
- **A PRD issue and its sub-issues are claimed separately.** A claim on a PRD issue does not cover its sub-issues. Each task's sub-issue is claimed when its task is started, not when the task is recommended: whoever starts the task labels it and posts the comment above, unless its dispatcher already claimed it (then it does neither). `/nlp-prd-next` still skips a task whose sub-issue carries the label.
- **If the work is abandoned,** or the unit is closed without a merged PR, remove the label (`gh issue edit <number> --remove-label 'status: in progress'`). A merged PR whose body closes the issue needs no removal.
- **A labelled issue** is picked up again only if the human says so.

**Starting feature work:** Run `/nlp-worktree-prd` for PRD-numbered work. For a change with no PRD number (a doc fix, a process update, anything else destined for `main`), create a worktree/branch manually — `git worktree add ../nlp-ms-<slug> -b <slug> main` — rather than working in the main checkout. The same rule applies either way: no direct edits to `main`'s working tree for anything that isn't purely local exploration.

**Cross-agent review is a mandatory merge gate for every PR, including documentation-only ones** — open a matching Cross-Agent Review Protocol request (`type: code`/`design`/`architecture` as appropriate) on the committed local branch, and push only once it is terminal. A push starts CI, whose runs share a job limit, and the next push cancels the run. Review later fixes before pushing them, together. Push earlier only when you need CI for integration tests and have no free local cluster. There is no "skip it for something small" exception; a PR with no review request against it is not eligible to merge.

**Merging:** Once a PR's CI checks pass **and** its Cross-Agent Review Protocol request has reached a terminal state (every finding `RESOLVED`/`CLOSED`/a closed `DISAGREED`), the agent that owns the PR squash-merges it (`gh pr merge <n> --squash`) without waiting for a human, unless the human design gate below applies. Merge promptly rather than leaving it open: a stale branch drifts from `main` and creates conflicts that only get harder to resolve the longer it sits. A green CI check alone is never sufficient: an open review, or no review request at all, blocks merge either way. A failing `Kody Code Review` check is noise (it runs out of credits) and does not block. This rule overrides any skill step that stops for a manual review or a user decision before merging (for example `/nlp-prd-full` stopping after the PR, or `/nlp-prd-done` letting the user pick which review comments to address). Those stops apply only when the human design gate does.

**Human design gate:** an agent asks a human only when its change makes a significant design decision. That means the change:
- settles a question that its issue or spec leaves to a human, such as one marked "decision needed" or listing options to choose between;
- breaks a published contract: an MCP tool schema (`RESOLVE_INTENT_TOOL_*_SCHEMA`), a REST path or response shape in `src/api/`, or anything else that needs a `breaking` changelog fragment;
- changes the security model: who is authenticated, how identities, tokens or signatures work, or what is trusted. A fix that hardens code within the existing model is not a change to the model;
- moves an ownership boundary (MCP-vs-Plugin, IC-MS/ID-MS);
- changes or drops an approved requirement, or widens the scope;
- rests on an ambiguity that matters to users, operations or the architecture, or where a wrong guess means rework;
- adds a runtime dependency or external service, adopts a new language, framework or build, test or CI tool, or makes a data or storage migration that reverting the PR would not undo;
- supersedes or contradicts an active Engram `architecture/*` decision or an OpenSpec design decision;
- makes a new major architecture or product-workflow decision that no user-approved spec (a PRD, an OpenSpec change or the issue itself) already asks for, such as redesigning a core subsystem behind the same API, or adding a stage to the resolve or dispatch pipeline;
- or ends review with a `High` or `Critical` finding closed as `DISAGREED`.

When the gate applies, take the PR to green CI and a terminal review, but do not merge it. Put a `## Human decision needed` section at the top of the PR description with the question, options and your recommendation, and say so in your report. Everything else merges without asking: bug fixes, hardening, tests, CI, docs, refactors and additive changes.

**Follow-up issues:** open a GitHub issue, without asking, only for a defect or gap you find but your PR does not fix that rates `priority: p1` or `p2`, whether it is a Known limitation, a deferred review finding, or an audit finding about existing code. Record anything lower under Known limitations in the PR description and open no issue. Before filing, search open and closed issues (`gh issue list --state all --search "<terms>"`; adding `reason:"not planned"` to the search lists those closed as "not planned") and comment on a matching open issue instead of opening a duplicate. Do not refile one that was closed as "not planned"; comment on it instead if there is new evidence. Write it the way the existing issues are written: what happens on `main` at a named commit, with file:line references; the cause; and the expected outcome and tests. Every issue you open, follow-up or not, gets exactly one `severity: critical|high|medium|low` and one `priority: p1|p2|p3` label when you create it (`gh label list` defines them), using the severity a review or audit already stated when there is one. Link the new issues from the PR description and from your report. Do not file style nits or speculative ideas.

**Finishing feature work:** GitHub deletes a PR's remote branch on merge. After the merge, the session that created a worktree removes it without asking, with `git worktree remove <path>`, once it is clean and unused. A dispatched unit's dispatcher closes it (`worker-agent-deck close`), then removes a folder that close keeps. Removal deletes ignored files: first save any in `git status --ignored`, submodules too, that cannot be rebuilt. Use `--force` only if git refuses over submodules, the merged PR's head is the local `HEAD`, and in each submodule, after `git fetch --prune`, `git log --all --reflog --not --remotes` prints nothing. Keep the local branch: after a squash merge Git sees it as unmerged, so deleting it would need `git branch -D`, which is a protected operation below. This overrides any skill or prompt step that deletes a branch after merging, such as Branch Cleanup in `shared-prompts/prd-done.md`, a prompt for other projects.

**Protected Git operations:** Do not force-push, hard-reset, rebase a shared branch, or delete a branch/worktree/remote ref without explicit human confirmation for that specific action. Do not skip or bypass hooks (`--no-verify`, `--no-gpg-sign`) unless explicitly asked. The only exception is the routine post-merge cleanup above; this rule covers anything destructive or history-rewriting at any other time.

**Concurrency and scope discipline:**
- Use a separate worktree/branch per task, including documentation-only changes, so one task's uncommitted state never leaks into another's `git status` or working tree.
- Only one agent session (Claude or Codex) works on a given branch/worktree at a time. A second agent does not start work on a branch/worktree already in use — an explicit handover (the current session says so, or the human directs it) is required before a different agent continues the same branch, not just a suggestion. Coordinate via the Cross-Agent Review Protocol.
- Stage and commit only the files authored for the current task. Do not sweep up unrelated uncommitted or in-progress changes with a broad `git add` — if unrelated modified files are present, surface them to the human and confirm scope before committing.

**Why:** Keeps `main`'s working tree clean and always-mergeable, enables parallel work on multiple features without cross-contamination, and ensures each agent session has consistent, isolated context for its own branch.

## Cross-Agent Review Protocol

Claude Code and Codex often run as independent top-level sessions in separate worktrees at the same time (e.g. one per active PRD). Neither can see the other's uncommitted diff without a commit/pull round trip. This is a different layer from dot-agent-deck's in-session `reviewer-terra`/`reviewer-luna`/`auditor` roles above, which an orchestrator delegates to as part of one PRD's TDD chain — this protocol is for peer review *between* separate agent sessions/worktrees.

Full protocol — the `.agent-reviews/` queue, requesting a review, finding format, the six-status vocabulary, turn-taking, and the noise policy — is in **`docs/cross-agent-reviews.md`**. The review methodology itself — what to look for and how to report it, for all three review types (`code`/`design`/`architecture`) — is in **`docs/cross-model-review-guide.md`**, with matching request templates under `docs/review-templates/`. Both ported and adapted from the `im`/Intent Platform SDD practice, 2026-07-31.

Every PR requires a matching review request, filed before its first push — no size-based exception (see Git Worktrees for Feature Work above). Do not review your own work; do not modify application code while acting as reviewer, findings only. A reviewer applies the checklist for the request's `type` (`code`, `design` or `architecture`) in `CLAUDE.md`'s "PR Review Checklists" section.

**Reviewer model:** this project runs Codex reviews on one of two models, picked by the change's complexity. **Luna** (`gpt-6-luna` at `xhigh` reasoning effort) reviews routine changes — a small diff local to one area, docs, tests or config, a straightforward bug fix — and goes first whenever it is unclear which applies. **Terra** (`gpt-6.1-terra` at `medium`) reviews complex or high-risk changes: dispatch, confirmation tokens, signing, auth or other security-sensitive code; concurrency, retries or cancellation; MCP tool schemas or REST API shapes; the IC-MS/ID-MS or MCP-vs-plugin boundaries; data migrations; or a diff spanning several components. A luna review ends with a `Doubts:` line; escalate to terra when that line is not `none`, when luna says it could not verify an area, when it reports a finding the requester cannot confirm, or when the requester or the coder (the session or subagent that wrote the change) disputes one of its findings. The requester escalates, not luna: it appends a re-review request to the same review file that names terra and quotes luna's doubts, then invokes terra, whose verdict settles it. Luna ends at its `Doubts:` line and never starts, imitates or labels a terra review. The same rule picks between the `reviewer-luna` and `reviewer-terra` roles in `.dot-agent-deck.toml`. When Codex is unavailable, the Claude Opus fallback (`.claude/agents/reviewer.md`, or the deck's `reviewer-opus` role) takes the review either way. `.codex/config.toml` is gitignored (personal, machine-specific — same treatment as `.claude/settings.local.json`, see commit `e219c47b`), so it cannot carry this as shared project config; instead, every `codex exec` invocation used for a review must pass the chosen model's `-m` and `-c model_reasoning_effort=` flags explicitly (see `CLAUDE.md`'s Cross-agent review detection section for the exact command). Every review request's frontmatter must record `reviewer_model: <model> (<reasoning effort>)` so a reader can tell which model produced a given review without re-deriving it from config — see the templates under `docs/review-templates/`. If a review is ever run with a different model, record the actual model used, not the project default. A review-file section is credited to a model only when that model ran it, and `reviewer_model` records the model that produced the last verdict.

**Fallback when Codex is unavailable:** if the `codex` CLI can't be invoked in
the current environment, fall back to the in-session `reviewer` Claude
subagent (model: opus) per CLAUDE.md's Cross-agent review detection "0.
Availability check" step, rather than skipping review. The review request's
`reviewer_model` field must then record the actual model used (e.g.
`claude-opus-5 (medium)`), not the project's Codex default — the fallback
subagent itself is responsible for correcting the field. This is a
last-resort same-family fallback (Opus reviewing Claude's own
implementation), not a substitute for genuine cross-vendor review — Codex
remains preferred whenever it's available.

## In-Session Subagent Delegation (when dot-agent-deck isn't running)

Ported from `.dot-agent-deck.toml`'s `sdd-agent-flow` orchestrator role
prompt, 2026-09-12 — adapted so an ordinary Claude Code session (no separate
tmux/devbox orchestration running) follows the same delegation discipline by
default, instead of only getting it when someone deliberately starts
`dot-agent-deck`.

**Default to orchestrator behavior.** Unless this session was itself started
as a dot-agent-deck worker (told to read a `worker-task-*.md` file, or given
an explicit role identity in its first instruction), treat yourself as the
orchestrator: delegate implementation, integration tests, docs, research, and
the release flow to the matching `.claude/agents/*.md` subagent via the
`Agent` tool, rather than doing that work directly in the main session. This
matches `.dot-agent-deck.toml`'s own bar — delegate essentially all
implementation/test/review/doc work — not just large multi-step efforts.

**What still stays in the main session (do not delegate):**
- Creating the worktree/branch before any implementation starts
  (`/nlp-worktree-prd` for PRD-numbered work, or
  `git worktree add ../nlp-ms-<slug> -b <slug> main` otherwise) — see Git
  Worktrees for Feature Work above.
- Trivial edits: typo fixes, one-line changes, anything that doesn't warrant
  a fresh cold-start context — a subagent has none of this conversation's
  context (see Context handoff below).
- Coordination-only slash commands: `/nlp-prd-next`,
  `/nlp-prd-update-progress`, `/nlp-prds-get`, `/opsx:propose`,
  `/opsx:update`, `/opsx:sync`.
- Review/audit: routine review/audit stays the Cross-Agent Review Protocol
  above (direct `codex exec` invocation or a filed request), not an `Agent`
  tool call — dot-agent-deck's Codex-backed `reviewer-terra` and `reviewer-luna`
  roles (the `auditor` role runs on Claude Opus) have no routine Claude
  subagent equivalent. The one exception is
  `.claude/agents/reviewer.md`, a same-family Opus fallback used only when
  the `codex` CLI is unavailable (see CLAUDE.md's Cross-agent review
  detection "0. Availability check" step and this file's Cross-Agent Review
  Protocol "Reviewer model" paragraph above) — not a routine substitute for
  the `codex exec` path.

**What to delegate, and to which subagent:**
- Context-heavy work, before implementation starts → `researcher`.
- Any behavior-changing implementation → `tester` first (writes/extends a
  failing integration test, confirms RED on the scoped pattern only), then
  `coder` with that failure signature (owns its own unit-test red/green
  cycle, never touches integration tests), then back to `tester` to confirm
  GREEN on the same scoped pattern. For pure refactors, pure-data fixes, or
  behavior the integration harness can't exercise, delegate straight to
  `coder` and skip `tester`.
- Docs-only changes → `documenter`.
- Once a branch is ready → `releaser` Phase 1 (files the Cross-Agent Review
  Protocol request; once it is terminal, pushes and opens the PR; waits for
  CI; reports back). The CI exception above allows an earlier push, never an
  earlier PR. When CI is green and the review is
  terminal, re-delegate to `releaser` Phase 2 (merge, close issue) without
  asking, unless the human design gate in the Git Worktrees section above
  applies. Then stop and report the decision needed instead, whichever
  orchestration mechanism is driving it.

**Context handoff (same requirement as the toml orchestrator role):** every
subagent cold-starts with no memory of this conversation or another
subagent's output. Every delegation must include, inline in the prompt: the
worktree path, the relevant spec (`prds/<n>-*.md` or
`openspec/changes/<name>/...`), and the files involved; delegations to
`tester`/`coder` must also include the exact test pattern to run. When
chaining (e.g. tester → coder), also include a summary of what the prior
subagent found or changed. If the context is long, write it to a scratch
file under `./tmp/` and reference the path instead of pasting it inline.

**Why:** keeps the TDD/worktree/review discipline enforced above from being
something that only applies when `dot-agent-deck`'s separate tmux tooling
happens to be running — an ordinary single Claude Code session gets the same
guardrails by default.

## MCP vs Plugin Architecture

The codebase has two layers. Most features involve both working together.

**MCP Server (`src/`)** - Interface + Orchestration
- Registers tools with clients (Claude Code, Cursor, etc.)
- Interacts with AI models for reasoning
- Orchestrates calls to plugin tools
- Manages sessions and state

**Plugins (`packages/agentic-tools/`)** - Tool Implementations
- Contains the actual tool logic (kubectl_*, vector_*, etc.)
- Executes against external systems (Kubernetes, Qdrant)
- Can run agentic loops for complex multi-step operations

**Example flow for "what's the status of my cluster":**
1. MCP receives request → calls AI for reasoning
2. AI decides to invoke `kubectl_get` → MCP routes to plugin
3. Plugin executes kubectl, returns data
4. MCP feeds result to AI for interpretation → returns answer

**When adding code, ask:**
- "Is this about registration, AI interaction, or routing?" → MCP
- "Is this tool implementation or external system execution?" → Plugin

Note: MCP tool implementations are migrating to plugins over time. The direction is MCP as a thin orchestration layer with all tool logic in plugins.

## Environment, Dev Environment, Test Environment

The environment variables, the dev and test cluster tables (cluster names,
kubeconfigs, ingress URLs, tokens, IC-MS/ID-MS stubs), rebuilding the local
image and the NLP curl commands are in `docs/dev/dev-environment.md`.

## Engram Persistent Memory Protocol

Use Engram MCP for durable project knowledge. When to save, the required
seven-field format for an `architecture/<subject>` memory and the checks
before `mem_save` are in `docs/dev/engram-memory-protocol.md`.
