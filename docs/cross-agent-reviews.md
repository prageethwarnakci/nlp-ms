# Cross-agent reviews

**Document status:** Shared mechanics doc, referenced by `AGENTS.md`'s Cross-Agent Review Protocol section. This is the lightweight, single-reviewer mechanics of the exchange (where files live, request templates, finding format, turn-taking); the review methodology itself — what to look for and how to report it, for all three review types — comes from `docs/cross-model-review-guide.md`. Ported and adapted from the `im`/Intent Platform SDD practice (`agent-playbooks/common/cross-agent-reviews.md`), 2026-07-31.

## Why this exists

Claude Code and Codex run in separate git worktrees (per this repo's Git Worktrees for Feature Work rule), so neither agent can normally see the other's uncommitted diff without a commit-and-pull round trip. `.agent-reviews/` is a shared, file-based review queue: one agent requests a review by writing a Markdown file, the other reads and appends findings to the same file, and both see the edit immediately because the directory is a live shared location, not something either side has to fetch.

This is a live working area, not a permanent record. It is intentionally **not tracked in git** — see "Durable record" below for what to do with a finding worth keeping.

## Setup (once per worktree)

```bash
scripts/link-agent-reviews.sh
```

This creates `.agent-reviews` as a symlink into the primary worktree's `.agent-exchange/reviews/` directory, using a path relative to the current worktree so it isn't machine-specific beyond the worktree layout itself. Safe to re-run; it refuses to overwrite anything that isn't already a symlink it created. Run it once after creating a new worktree.

## Where files live

- `.agent-reviews/active/` — reviews in progress
- `.agent-reviews/archive/` — reviews both agents have finished with (moved here, not deleted)

## Creating a review request

1. Pick the review type — `code`, `design`, or `architecture` — and copy the matching template:
   - `docs/review-templates/code-review-request.md` — implementation correctness against an approved design (`cross-model-review-guide.md` §4).
   - `docs/review-templates/design-review-request.md` — a proposed solution before substantial implementation begins (§5).
   - `docs/review-templates/architecture-review-request.md` — system structure, boundaries, and long-term properties (§6).
2. Save the copy as one Markdown file per review, named `active/<branch>-<yyyy-mm-dd>-<short-slug>.md`, and fill in every placeholder — each template already carries the right frontmatter skeleton (including `type` and `reviewer_model`) and body sections for its type, adapted from the common review contract in `cross-model-review-guide.md` §3. The requester sets `reviewer_model` to the model it invokes, and corrects it after the run if `codex exec` reports a different one (see "Reviewer model" below). Only a reviewer that knows its own model, such as the Claude Opus fallback, corrects the field itself.
3. Use stable finding IDs per file, starting at `CR-001`, incrementing — never reused, even if a finding is later closed.
4. Do not keep appending unrelated reviews to an existing file; open a new file instead.
5. Review against the protocol section matching `type` in `docs/cross-model-review-guide.md` (§4 code, §5 design, §6 architecture) — apply its required lenses, questions, and required output in full, not just the `CR-NNN` findings below.
6. **Every PR requires a matching review request, filed before its first push** — commit, request the review of the local branch, and push and open the PR once it is terminal. A push to an `agent/**` branch starts CI in the mirror: the runs share a limit on concurrent jobs, and each new push to a branch cancels its run. So also review a later fix before you push it, and push fixes together. Push before the review only when you need CI for the integration tests and have no free local cluster. See this repo's Git Worktrees for Feature Work rule; there is no size-based exception.

## Reviewer model

Every review request's frontmatter carries a `reviewer_model` field so anyone
reading the file later can tell which model actually produced the review,
without having to reconstruct it from config history. This project runs
Codex reviews on one of two models, picked by the change's complexity:

- **Luna**, `gpt-6-luna` at `xhigh` reasoning effort: routine changes (a
  small diff local to one area, docs, tests or config, a straightforward bug
  fix), and first whenever it is unclear which applies.
- **Terra**, `gpt-6.1-terra` at `medium`: complex or high-risk changes
  (dispatch, confirmation tokens, signing, auth or other security-sensitive
  code; concurrency, retries or cancellation; MCP tool schemas or REST API
  shapes; the IC-MS/ID-MS or MCP-vs-plugin boundaries; data migrations; a
  diff spanning several components).

A luna review ends its response with a `Doubts:` line (`Doubts: none` when
there are none). Escalate to terra when that line is not `none`, when luna
says it could not verify an area, when it reports a finding the requester
cannot confirm, or when the requester or the coder (the session or subagent
that wrote the change) disputes one of its findings. The **requester**
escalates, not the reviewer: it appends a re-review request to the same file
that names terra and quotes luna's doubts, then invokes terra, and terra's
verdict settles it. Luna ends its review at its `Doubts:` line: it does not
start, imitate or label a terra review, and it does not hand its review to
another model or a sub-agent. A nested `codex exec` cannot start inside the
reviewer's `workspace-write` sandbox, so a luna run that tries to escalate
falls back to a model nobody recorded (issue #395). When Codex is
unavailable, the Claude Opus fallback (`.claude/agents/reviewer.md`) takes the
review either way.

`.codex/config.toml` is gitignored (personal, machine-specific, same
treatment as `.claude/settings.local.json`), so it is **not** a reliable
place to pin the model for every contributor/agent. Instead, pass the chosen
model's `-m` and `-c model_reasoning_effort=` flags explicitly on every
`codex exec` invocation used for a review (see `CLAUDE.md`'s Cross-agent
review detection section for the full command). Set `reviewer_model` to the
model you invoke, `gpt-6-luna (xhigh)` or `gpt-6.1-terra (medium)`.
`codex exec` prints the model it runs as in the header it writes when it
starts (`model: gpt-6.1-terra` and `reasoning effort: medium`). If that
differs (a deliberate override, a different Codex CLI version or config), the
requester corrects the field to what `codex exec` printed. A Codex reviewer
cannot see which model it runs as, so it leaves the field as the requester set
it rather than guessing. The Claude Opus fallback knows its model and corrects
the field itself (`.claude/agents/reviewer.md`).

A section of a review file is credited to a model only when that model ran
it: no reviewer titles a section as another model's review. `reviewer_model`
records the model that produced the file's last verdict, so after an
escalation the requester changes it to `gpt-6.1-terra (medium)` only once
terra's run has printed that model and written its verdict.

Codex loads only the first 32,768 bytes of `AGENTS.md` (its default
`project_doc_max_bytes`), and the gitignored `.codex/config.toml` cannot raise
that for everyone, so `AGENTS.md` is kept under that size instead
(`tests/unit/docs/agents-md-budget.test.ts`) and a review's `codex exec`
needs no `project_doc_max_bytes` override. A `warning: Loaded only <n> of <m>
bytes from .../AGENTS.md` line in a review's output means `AGENTS.md` has
outgrown the budget and the reviewer did not see the text past the cut.

## Finding format

```markdown
### CR-001 — <one-line summary> [OPEN] [Severity: High]

**File:** path/to/file.ts:123
**Reported by:** codex
**Blocking:** Yes
**Confidence:** High

<Problem and realistic failure scenario>

**Evidence:** <violated requirement, spec section, or reasoning>
**Recommended correction:** <fix>

---
```

Severity uses the six levels from `docs/cross-model-review-guide.md` §7 (Blocker/Critical, High, Medium, Low, Question, Observation) — use the smallest severity that accurately reflects the evidence, and never inflate it to make a preference sound urgent.

## Statuses

Only these six, and only as a status label after a finding's summary (`[OPEN]`, `[ACCEPTED]`, etc.):

| Status | Meaning |
|---|---|
| `OPEN` | Reported, no response yet |
| `NEEDS_INFO` | Responder has a precise question before they can accept/disagree |
| `ACCEPTED` | Responder agrees and is fixing it, or has queued the fix |
| `DISAGREED` | Responder disagrees — must include a reasoned explanation, not just the label |
| `RESOLVED` | The reporter (not the responder) has verified the fix and closes the loop |
| `CLOSED` | Terminal — used for `DISAGREED` findings both sides consider settled, or `RESOLVED` findings once nothing more to do |

Valid transitions: `OPEN → NEEDS_INFO → OPEN` (once answered) or `OPEN → ACCEPTED → RESOLVED → CLOSED`, or `OPEN → DISAGREED → CLOSED`. Only the original reporter may set `RESOLVED` — they're the one confirming the fix actually addresses what they found.

## Turn-taking (avoids concurrent-write collisions)

There is no git merge mediating edits to a shared file here — two agents writing the same file at the same instant can corrupt it. Keep edits single-writer per turn:

- Only the **reviewer** appends new findings (new `### CR-NNN` blocks).
- Only the **requester** changes an existing finding's status or appends a response under it.
- If both need to write "at the same time," the reviewer finishes their full pass and hands back explicitly (say so in chat) before the requester edits the file.

## Detecting activity without polling on demand

Prefer asking the other agent directly over passively waiting, when a direct-invocation mechanism is available (see `CLAUDE.md`'s Cross-agent review detection section for the Claude Code mechanism — `codex exec`/`codex review`, invoked non-interactively with the review file's path). This resolves synchronously instead of relying on the other agent's own session cadence.

Where a direct invocation isn't available or appropriate, fall back to an active wait rather than a manual re-check habit:

- **After handing a request to the other agent:** start a background wait for the single, bounded event of it reaching a terminal state (poll `scripts/check-codex-reviews.sh` until the request's filename no longer appears in its output).
- **Watching for incoming requests** naming you as `reviewer` is the symmetric, indefinite case — a session-length watch on the same script with your own agent name as the filter argument.

## Noise policy — handle the exchange silently, surface only terminal state

Detecting the other agent's activity (a new finding, a response, a status change) is not itself something to narrate to the human — read it, act on it (respond to a finding, fix flagged code, update the file), and continue, the same way routine tool output isn't narrated turn-by-turn. Only proactively tell the human once a review reaches a **terminal state**: every finding is `RESOLVED`/`CLOSED`/a closed `DISAGREED`, or the very first response was "no actionable findings." Mid-review back-and-forth (an `OPEN` finding, a `NEEDS_INFO` question, one round of fixes) stays in the file; don't summarize an in-progress exchange to the human just because you noticed it moved.

## Rules

- Never delete another agent's finding or response — status changes only, via the labels above.
- Explain every `DISAGREED` — a bare label is not a valid response.
- Mark a finding `RESOLVED` only after the reporter has actually re-checked the fix, not just because the responder said "done."
- Do not review your own work — the `reviewer` field must name the other agent.
- Do not modify application code while acting as reviewer; findings only. The requester applies fixes.

## Durable record

A closed review file living only in the gitignored `.agent-exchange/` directory does not survive a `git clean`, a fresh clone, or another machine. If a finding is worth keeping permanently (a real defect, something future work should remember, evidence a reviewer will want later), fold a short note into the PR description or a `docs/` note as part of the normal commit for that fix — the same way this repo already records other decisions. The review file itself is disposable scratch once that's done; move it to `archive/` rather than deleting it, in case the other agent still wants to see it during the same session.

## Example prompts

For Claude, requesting a code review:

> Create a code review request in .agent-reviews for the current diff against main, using docs/review-templates/code-review-request.md. Do not review your own work. Set reviewer to Codex.

For Claude, requesting a design review:

> Create a design review request in .agent-reviews for <the OpenSpec change/design doc>, using docs/review-templates/design-review-request.md. Set reviewer to Codex.

Prefer triggering the review directly (`codex exec`/`codex review`, per `CLAUDE.md`) over writing the request and waiting. If a direct invocation isn't available, fall back to:

> Watch .agent-reviews/active for review requests naming you as reviewer with no `## Review Response` section yet. When one appears, review the requested diff, append findings with stable IDs under a `## Review Response` heading (or state explicitly there are no actionable findings). Do not modify application code. Do not escalate or delegate to another model or a sub-agent.

Back in Claude, triaging findings:

> Read the newest Codex review. For each OPEN finding: mark ACCEPTED and fix it, mark DISAGREED and explain why, or mark NEEDS_INFO and ask a precise question. Do not silently ignore findings. Once you've verified a fix addresses a finding you originally accepted from Codex, or Codex verifies one it reported, that side marks RESOLVED.
