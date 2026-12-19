# CLAUDE.md

Essential operational guidance for this repository. See `docs/troubleshooting.md` for detailed CI/deployment troubleshooting.

## Engram Project Memory

At start of substantial work:
1. Call `mem_current_project`
2. Search Engram for relevant decisions by topic_key  
3. Save confirmed architectural decisions before session ends

Engram is supporting memory — repository code and AGENTS.md remain the source of truth.

## Claude Code Instructions

Follow `AGENTS.md` in full. Key patterns:
- **Never commit directly to main** (code or docs) — use worktrees
- **Every PR requires Cross-Agent Review** — no exceptions
- **TDD mandatory:** write tests before code
- **Prefer direct codex invocation** over passive review wait

## Cross-Agent Review Detection

```bash
# Check availability
command -v codex >/dev/null 2>&1

# Pick the model by the change's complexity (AGENTS.md "Reviewer model"):
#   routine, or unsure  → luna:  -m gpt-6-luna    -c model_reasoning_effort=xhigh
#   complex / high-risk → terra: -m gpt-6.1-terra -c model_reasoning_effort=medium
# If available, trigger synchronously (preferred)
codex exec -m gpt-6-luna -c model_reasoning_effort=xhigh -C <worktree-dir> \
  --add-dir <primary-worktree>/.agent-exchange -s workspace-write --skip-git-repo-check \
  "Read .agent-reviews/active/<review-file>.md and perform the requested review \
   per docs/cross-agent-reviews.md, appending findings using CR-NNN format. \
   Do not escalate or delegate to another model or a sub-agent. \
   End your response with a 'Doubts:' line, or 'Doubts: none'." < /dev/null

# Luna has doubts → you append a re-review request and re-run with terra's flags; terra settles it
# If codex unavailable or invocation fails → use reviewer subagent
```

Use luna for routine changes and whenever unsure; use terra for complex or high-risk ones (dispatch, tokens, signing, auth, concurrency, MCP/REST contracts, ownership boundaries, migrations, multi-component diffs). Escalate a luna review to terra when its `Doubts:` line is not `none`, it says it could not verify an area, it reports a finding you cannot confirm, or you or the coder (the session or subagent that wrote the change) dispute one of its findings. You (the requester) escalate, not luna: luna stops at its `Doubts:` line, and a section or `reviewer_model` names terra only when terra ran. Always close stdin (`< /dev/null`): with a prompt argument and piped stdin, `codex exec` waits for stdin to end and can hang at `Reading additional input from stdin...`. Any `codex` invocation failure (non-zero exit, auth error, no write) → fall back to `reviewer` subagent (Claude Opus). See `docs/cross-agent-reviews.md` for full protocol.

## OpenSpec + Task Master Hybrid

**New work starts with OpenSpec, not Task Master's `parse_prd`:**

1. Author spec: `/opsx:propose "<description>"` — writes `openspec/changes/<name>/` for free
2. Implement: `/opsx:apply` against the change's `tasks.md` checklist
3. Only seed Task Master if true dependency tracking needed:
   ```bash
   node scripts/openspec-to-taskmaster.js <change-name> [--tag <tag-name>]
   ```

Before answering "what's pending" questions, enumerate all Task Master tags:
```bash
node -e "console.log(Object.keys(require('./.taskmaster/tasks/tasks.json')))"
```
`get_tasks` without explicit `tag` defaults to `state.json`'s `currentTag` — it's not exhaustive.

Full rule: `docs/dev/openspec-task-master.md`.

## ⚠️ MANDATORY TASK COMPLETION CHECKLIST

**BEFORE marking any task/subtask complete:**
- [ ] Unit tests written BEFORE implementation
- [ ] Integration tests written AND passing
- [ ] Both positive + negative test cases covered
- [ ] **ONLY run tests for your feature, NOT full batch:** `npm run test:integration -- {feature-name}`
- [ ] All new tests pass
- [ ] No failures present

**Task is NOT complete if:**
- Tests not written before implementation (violates TDD)
- Integration tests failing
- New code lacks test coverage (unit + integration)
- You ran full test batch instead of specific feature tests
- Negative test cases missing

## TESTING WORKFLOW — MANDATORY TDD

**Phase 1: Write Tests First** ✍️
- Unit tests for business logic, validation, edge cases
- Integration tests covering positive AND negative scenarios
- Both required before implementing any code

**Phase 2: Implement Code** 💻
- Only after tests are written
- Implement to pass the written tests

**Phase 3: Run ONLY Your New Tests** 🧪
- **NEVER run:** `npm run test:integration` (full batch)
- **ONLY run:** `npm run test:integration -- {feature-name}` (your feature)

**Phase 4: Integration Validation** ✅
- Once new tests pass, mark task complete
- Verify no regressions (full suite only if requested)

### Test Execution Rules

```bash
# ✅ CORRECT: Run only your feature's tests
npm run test:integration kb-reingest          # Only kb-reingest tests
npm run test:integration -- kb-deduplication # Only dedup tests

# ❌ FORBIDDEN: Never run full batches
npm run test:integration                      # ALL tests — forbidden
npm run test:integration:batch:intent         # Entire batch — forbidden
npm run test:unit                             # Entire unit suite — forbidden
```

### Cluster Reuse (saves time)
```bash
# Fresh cluster (first run, slow: 2-5 min)
npm run test:integration -- feature-name

# Reuse existing cluster (subsequent runs, fast)
./tests/integration/infrastructure/run-integration-tests.sh --skip-cluster --batch intent

# Reuse cluster AND code
./tests/integration/infrastructure/run-integration-tests.sh --skip-cluster --skip-build --batch intent

# Cleanup when done
./tests/integration/infrastructure/teardown-cluster.sh
```
All flags and the memory-saving `SKIP_*` variables: `docs/dev/integration-testing-guide.md` ("Cluster Reuse Flags and Long-running Tests").

## Git Worktrees for Feature Work

**PERMANENT RULE:** Never commit directly to `main` (code or docs). Every change requires:
1. Create a worktree: `git worktree add <branch-name>`
2. Implement on that branch
3. Commit, file the Cross-Agent Review request, and push and open the PR only once the review is terminal (CI starts on the push); push sooner only when you need CI for integration tests and no local cluster is free
4. Squash-merge as soon as checks pass AND review reaches terminal state — no human go-ahead needed, unless the **human design gate** applies (then stop with a `## Human decision needed` section in the PR)
5. Open a GitHub issue for a defect or gap found but not fixed only if it rates p1 or p2; record anything lower under Known limitations in the PR description. Search open and closed issues first, and never refile one closed as "not planned" (see `AGENTS.md` "Follow-up issues")
6. After merge: GitHub deletes the remote branch; remove your own clean worktree with `git worktree remove` without asking (`--force` only as `AGENTS.md` "Finishing feature work" allows), keep the local branch

**Before step 1, claim the issue:** skip any issue labelled `status: in progress`, and label it when you pick it up, unless your dispatcher already claimed it for your unit (then neither skip nor relabel it) — see `AGENTS.md` "Git Worktrees for Feature Work" ("Claiming an issue") for the checks, commands and when to remove the label.

See `AGENTS.md` "Git Worktrees for Feature Work" for full details, including the human design gate's list: a question left to a human, a breaking contract, the security model, an ownership boundary, a changed requirement or wider scope, a consequential ambiguity, a new dependency, framework or tool, an irreversible migration, a superseded architecture decision, a new major architecture or workflow decision that no user-approved spec asks for, a High/Critical review finding closed as `DISAGREED`. Everything else proceeds without asking. Supersedes any "small changes" convention — all PRs require review, no exceptions.

## Cross-Agent Review Protocol

See `docs/cross-agent-reviews.md` for mechanics. Two Claude Code specifics:

1. **Prefer direct invocation** — use `codex exec` to trigger synchronously (resolves in one turn) rather than waiting passively
2. **Noise policy** — handle review exchanges silently, surface only terminal state

## PR Review Checklists

Three checklist types by review `type:` field (see `docs/review-templates/`):

| Type | Purpose |
|------|---------|
| `code` | Implementation correctness, tests, contracts, observability |
| `design` | Design document review (proposal/design.md) before implementation |
| `architecture` | Architecture decisions, boundary changes, dependencies |

See `CLAUDE.md` sections below for full checklists.

### Code Review Checklist

- [ ] PR identifies source PRD/OpenSpec change it implements
- [ ] PR scope matches requested task — no unrelated cleanup
- [ ] MCP tool schemas (`RESOLVE_INTENT_TOOL_*_SCHEMA`) unchanged or change is explicit
- [ ] REST API paths/shapes in `src/api/` unchanged unless approved
- [ ] MCP-vs-Plugin boundary respected — tool logic in `packages/agentic-tools/`, not `src/`
- [ ] IC-MS/ID-MS ownership boundaries preserved
- [ ] Idempotency/correlation identifiers preserved (`requestId`, `sessionId`)
- [ ] No secrets/credentials/sensitive payloads logged
- [ ] Validation failures return controlled errors, not raw exceptions
- [ ] Structured logs present for state changes/decision branches
- [ ] Unit tests pass (targeted run only, not full suite)
- [ ] Integration tests pass for relevant batch
- [ ] Negative/edge cases tested, not just happy path
- [ ] Changed behavior reflected in `docs/`, comments, or OpenSpec design.md
- [ ] Changelog fragment exists in `changelog.d/` (format: `<desc>.<type>.md` where type is `feature|bugfix|breaking|doc|misc`)
- [ ] Known limitations documented

### Design Review Checklist (`type: design`)

- [ ] Factual claims about current code backed by file:line citations, not asserted from memory
- [ ] Problem statement matches linked PRD/issue
- [ ] Non-goals are explicit, not implied
- [ ] Each key decision states *why*, not just *what*
- [ ] Alternatives are real, not straw-man
- [ ] Decisions touching shared types acknowledge other call sites or explain why unaffected
- [ ] Each risk has stated mitigation in `[Risk] → Mitigation` form
- [ ] At least one failure mode considered (data drift, race, backward compat)
- [ ] Migration/rollback plan exists (or "no migration needed" explicitly stated)
- [ ] Open Questions aren't actually settled elsewhere in document

### Architecture Review Checklist (`type: architecture`)

- [ ] Decision doesn't contradict existing Engram `architecture-*` memory or ADR (superseding stated if applicable)
- [ ] `mem_search` run for relevant topic_key before treating as new decision
- [ ] MCP-vs-Plugin boundary preserved (tool logic in `packages/agentic-tools/`)
- [ ] IC-MS/ID-MS ownership boundaries not blurred
- [ ] New dependencies justified
- [ ] Change's reversibility stated (what breaks if rolled back)
- [ ] Outcome recorded as Engram `architecture` memory (7-field format) once review settles

## MCP vs Plugin Architecture

**MCP Server (`src/`)** — Interface + Orchestration
- Registers tools with clients
- Interacts with AI models for reasoning
- Orchestrates calls to plugin tools
- Manages sessions and state

**Plugins (`packages/agentic-tools/`)** — Tool Implementations
- Contains actual tool logic (kubectl_*, vector_*, etc.)
- Executes against external systems
- Can run agentic loops for complex operations

When adding code: "Is this about registration/routing/AI?" → MCP. "Is this tool implementation/external execution?" → Plugin.

## Environment

Env setup and AI provider precedence: `docs/dev/dev-environment.md`. Known gaps (testcontainers/undici Node version, corporate proxy CAs, etc.): `docs/troubleshooting.md`.

```bash
# Priority: AI_PROVIDER wins over ANTHROPIC_API_KEY
export AI_PROVIDER=anthropic|openai|copilot|deepseek
export AI_MODEL=claude-3-5-haiku|gpt-5-mini|...
export AI_PROVIDER_KEY=sk-...
export OPENAI_API_KEY=sk-proj-...
```

## Dev Environment

| Detail | Value |
|--------|-------|
| Cluster name | `nlp-ms-dev` (pre-2026-07-24 clusters named `nlp-ms`) |
| Kubeconfig | `./kubeconfig-nlp-ms-dev.yaml` |
| Ingress URL | `http://nlp-ms.127.0.0.1.nip.io` (port 80) |
| Auth token | `my-secret-token` (Bearer) |

Deploy: `npm run dev:deploy -- --kubeconfig ~/.kube/config`  
Cleanup: `npm run dev:teardown`  
Full tables, the dev-cluster notes and the NLP curl commands: `docs/dev/dev-environment.md`. Troubleshooting: `docs/troubleshooting.md`

## Test Environment

| Detail | Value |
|--------|-------|
| Cluster name | `nlp-ms-test` |
| Kubeconfig | `./kubeconfig-test.yaml` |
| Ingress URL | `http://nlp-ms.127.0.0.1.nip.io:8180` |
| Auth token | `test-auth-token-integration` (Bearer) |

Full table: `docs/dev/dev-environment.md`.

## Directory-Specific Instructions

**Always check for CLAUDE.md files in subdirectories:**

| Directory | Key Requirement |
|-----------|-----------------|
| `docs/` | Execute-then-document: run commands, capture real output, then document |
| `tests/integration/` | Use `toMatchObject` pattern, `beforeAll` cleanup, `describe.concurrent` |

## Project Conventions

- **AI Prompts**: Store in `prompts/` (internal) or `shared-prompts/` (user-facing) — never hardcode
- **Temp files**: Always use `./tmp`, never `/tmp`
- **Changelog fragments**: `changelog.d/<desc>.<type>.md` where type is `feature|bugfix|breaking|doc|misc`
- **Git commits**: CI never runs in this repo (`ci.yml` is disabled for good). It runs in the public mirror `prageethwarnakci/nlp-ms` for pushes to `main` and `agent/**` branches and posts a `mirror-ci` status on your commit (`gh pr checks`); any other branch name gets none. See `docs/dev/ci-mirror.md`
- **Test clusters**: Integration tests create `./kubeconfig-test.yaml` in project root

## Engram Persistent Memory Protocol

For every architecture decision, call `mem_save` with `topic_key: "architecture/<lowercase-hyphenated-subject>"` and content using the seven-field format:

```
Project: nlp-ms
Type: architecture-decision
Decision: <one clear sentence>
Reason: <one clear sentence>
Source: <repo-relative path to authoritative source>
Status: <proposed|active|superseded|retired>
Verified: <YYYY-MM-DD>
```

Before saving:
1. Call `mem_current_project` — confirm it matches `.engram/config.json`
2. Search Engram for same `topic_key` — don't duplicate
3. Mark previous decision superseded when appropriate
4. If `mem_save` reports conflicts, use `mem_judge` to resolve

Full protocol (when to save, every `mem_save` field, every check before saving): `docs/dev/engram-memory-protocol.md`. See MCP tool definitions for full Engram capabilities.
