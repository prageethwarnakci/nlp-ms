Owners: tester owns `tests/integration/`, coder owns `tests/unit/`, production code, docs it touches in this change and the changelog
fragment. Run only the tests named here, never `npm run test:unit` or `npm run test:integration` without a pattern. The worktree is
`/Users/prageeth.warnak/workspace/ai/nlp-ms/.claude/worktrees/agent-a03e7f2a7ccab44ad`, branch
`agent/dispatch-issue-408-hold-ai-destructive-on-domain-ambiguity`.

## 1. Unit tests first (coder): RED

- [x] 1.1 Add `tests/unit/tools/intent-resolution-ai-destructive-domain-ambiguity-hold.test.ts`, reusing `helpers/reasoning-summary-harness.ts`
  (`installKb({ secondDomain: true })`, `aiResolved`, `nlpMsAnswering`, `resolve`) and `helpers/dispatch-intent-harness.ts`, with: handler level,
  a verbless two-service query answered with `deleteIntent <id>` (held, `override: true` refused at `dispatchIntent`, nothing sent), the other
  catalogue destructive operations, a wrong `operationClass` label, a create and a read (unchanged), and merge level, a corroborated
  destructive operation (unchanged), a result already held without override (no second warning), idempotence, the AI-ambiguous direction
  (unchanged) and the both-resolved `OPERATION_DIVERGENCE` against `unknown` (unchanged). Confirm RED with
  `npx vitest run --config=vitest.unit.config.ts intent-resolution-ai-destructive-domain-ambiguity-hold`.

## 2. Implementation (coder)

- [x] 2.1 `applyAiOnlyProvenanceWarning`: the hold is due when no gating warning is present, or when the operation's catalogue class is
  `destructive` and every gating warning offers override and one is `DOMAIN_AMBIGUITY_DIVERGENCE` (design D1, D2). Name `DOMAIN_AMBIGUITY` as the
  deterministic reason when the deterministic result is ambiguous and has no error (design D3). Update the function's comment.
- [x] 2.2 Confirm GREEN on the same pattern.

## 3. Unit fixture fallout (coder)

- [x] 3.1 Run the neighbouring unit files that touch the gating (`grep DOMAIN_AMBIGUITY_DIVERGENCE AI_ONLY_UNCORROBORATED tests/unit`), update
  the ones that pinned an overridable destructive operation on a domain ambiguity, and list them in the report.

## 4. Integration tests (tester)

- [x] 4.1 Integration case in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (commit 3a399fcb, tester-owned): a stubbed AI answers a
  delete on a verbless two-service query. `domain-ambiguity-override-gate.test.ts` runs against a live AI, which cannot be forced to answer a delete.

## 5. Docs and changelog (coder)

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`, `docs/nlp-natural-language-guide.md`: say what the hold does.
- [x] 5.2 Changelog fragment `changelog.d/hold-ai-destructive-on-domain-ambiguity.bugfix.md`.

## 6. Review, release and archive order

- [x] 6.1 Cross-Agent Review (type code; run by the `reviewer` subagent, the Claude Opus fallback, because codex was unreachable), CI green, squash-merge, then archive this change
  (`openspec archive`), which syncs the delta specs into `openspec/specs/`. (PR #467 merged as 542016b7 with all 22 checks passed; #490 reworked its message and kept the change's text; archived by #441.)
