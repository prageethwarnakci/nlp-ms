## 1. Setup

- [x] 1.1 Worktree `nlp-ms-dispatch-fix-707-kubectl-flags` on `agent/dispatch-fix-707-kubectl-flags`, cut from `main` at aba166e8; issue #707 claimed by the dispatcher with `status: in progress`. Verified 2026-12-16.
- [x] 1.2 The calls the server makes and the flags of `get`, `delete` and `logs` in kubectl v1.36.0 read (design.md E5). Verified 2026-12-16.

## 2. Tests first

- [x] 2.1 Unit tests of the three tools. Verified 2026-12-16 against the code of aba166e8: 287 of 539 cases of the two files failed (RED).
- [x] 2.2 `tests/integration/tools/plugin.test.ts`: a case through `/execute` in the plugin pod for the refused and the allowed calls of the three tools; the #645 and #678 cases adjusted to the new refusals. Verified by the runs of 5.1.

## 3. Code

- [x] 3.1 `kubectl-guard.ts` and the three tools. Verified 2026-12-16: the plugin suite passes, 1207 of 1207, and `tsc --noEmit` of the plugin's tests is clean.
- [x] 3.2 The differential run against kubectl (design.md E4). Verified 2026-12-16.
- [x] 3.3 Lists narrowed to the flags the app passes, after the owner's decision on #707 (design.md D1, D3), tests first. Verified 2026-12-16 by the run of 3.1.

## 4. Texts outside the code

- [x] 4.1 `docs/ai-engine/setup/deployment.md`, the changelog fragment `changelog.d/707-kubectl-plugin-flag-allowlist.breaking.md` and the two stale sentences of the fragment of #670. Verified 2026-12-16 by reading them.
- [x] 4.2 `openspec validate restrict-kubectl-plugin-flags --strict` passes. Verified 2026-12-16: `Change 'restrict-kubectl-plugin-flags' is valid`.

## 5. Cluster, review and decision

- [x] 5.1 The plugin integration file fails on the #707 case against the plugin of aba166e8 and passes against the new one, on the cluster `nlp-ms-707`. Verified 2026-12-16: 2 of 13 failed against the old plugin (the #645 and #707 cases), 13 of 13 passed against the new one; the cluster was then deleted.
- [x] 5.2 Cross-Agent Review terminal. Verified 2026-12-16: `gpt-6.1-terra` (medium); one Low finding (CR-001, a stale test comment), `RESOLVED`.
- [x] 5.3 The PR (#719, open), which records the owner's decision, and the report to the dispatcher, which merges it. **Checked 2026-12-16:** PR #719 carries an `## Owner decision` section, was merged as `782765ae` with `mirror-ci` success, and #707 is closed with the owner's decision in a comment.
- [x] 5.4 After the merge: sync `restrict-kubectl-exec-command-to-get-and-delete`, then this change, into `openspec/specs/`, and archive both. **Done:** #670's change was archived by PR #722; this one is synced and archived 2026-12-16, after its delta was compared with the code on `main` (flag lists, spellings, `--`, refusals).
