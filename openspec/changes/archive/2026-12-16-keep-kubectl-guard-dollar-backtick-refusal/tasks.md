## 1. Setup

- [x] 1.1 Work happens in the worktree `nlp-ms-dispatch-fix-677-resume` on branch `agent/dispatch-fix-677-resume`. The first unit's work, saved as one commit (`fef42566`, on `59ddb2a7`), was fast-forwarded onto it. Verified 2026-12-16: `git rev-parse HEAD` printed `fef425668ca45529b3680b26cbd8a637e9aeb581`, `git status --short` printed nothing, and `origin/main` was still `59ddb2a7`.
- [x] 1.2 `openspec validate keep-kubectl-guard-dollar-backtick-refusal --strict` passes (run it again after each change to the artifacts). Verified 2026-12-16 after the last edit of the artifacts.
- [x] 1.3 Engram searched for `architecture/kubectl-exec-command-guard` (#3106): it did not yet hold the reason for this refusal, which 6.2 adds. A search of `tests/integration` for the `error` and for the text of this refusal finds no row that names it (the rows of `plugin.test.ts` that read a refusal of this guard compare `Command '<command>' is not allowed` and the help-flag error only), so no cluster run is made. Verified 2026-12-16 by the two searches.

## 2. Tests first

- [x] 2.1 `packages/agentic-tools/tests/unit/kubectl-exec.test.ts`: the helper `expectExpanding` compares the whole `message` (written out again in the test, as the flag lists are), which pins that the message gives the reason and says nothing of a shell expanding the argument. No input is added, removed or moved between refused and allowed, and no test is added: the file has the same 320 cases. Verified 2026-12-16 by running the file against the guard of `59ddb2a7`: 12 of 320 failed, all of them in the group "an argument that holds $ or a backtick is refused" (RED); against the new guard 320 of 320 pass.

## 3. The texts of the code

- [x] 3.1 `packages/agentic-tools/src/tools/kubectl-guard.ts`: the message that `expandingArgument` returns and the header comment carry the statement of design.md. Verified 2026-12-16: the file of the unit tests passes with all of its cases (GREEN), and with comments removed the diff of the file is the new constant `DOLLAR_BACKTICK_REASON` and the `message` line of `expandingArgument` (4.3).
- [x] 3.2 `packages/agentic-tools/src/tools/kubectl-exec.ts`: the comment that says the refusal waits for #677 says what is decided. Verified 2026-12-16: every added and removed line of the diff of the file is a `//` comment line.

## 4. No behaviour change

- [x] 4.1 A script (not committed) records every call that the unit cases make to `checkKubectlArgs`, runs the old and the new guard on the same arguments in the same process, and compares the verdict and the `error` of a refusal. Verified 2026-12-16: 344 calls recorded, no difference in verdict, kind or `error`, and no difference in any result other than the `message` of a `$` or backtick refusal (14 calls, whose first clause is the same).
- [x] 4.2 The same comparison on each argument list of up to three elements over a fixed vocabulary. Verified 2026-12-16: 151,740 lists over a vocabulary of 53, the same two results as 4.1. Three deliberately broken copies of the new guard (no check of `$`, `proxy` not refused, a wrong position in the message) are each reported as different (48,824, 11,358 and 67,133 lists), so the comparison can fail.
- [x] 4.3 The old and the new guard, transpiled with their comments removed, differ in the new constant `DOLLAR_BACKTICK_REASON` and in the `message` line of `expandingArgument`, and nowhere else. Verified 2026-12-16 with the diff of the two outputs.

## 5. Texts outside the code

- [x] 5.1 The changelog fragment `changelog.d/677-keep-guard-refusal-of-dollar-and-backtick.misc.md` quotes the statement. Verified 2026-12-16: the file exists, and the test of cited change folders passes (11 of 11).
- [x] 5.2 The sentences of the fragments of #645 and #657 that say the refusal waits for a decision, or that its message names a shell, say what is now true. Verified 2026-12-16 with a search of `changelog.d` for the old words: what is left in them is dated history ("Until GitHub issue #657, the plugin ran kubectl through `sh -c`", "named a shell when this change was made").
- [x] 5.3 Each of the words `any`, `only`, `exactly`, `every`, `never`, `always` and `cannot` in the texts written here has the evidence it needs. Verified 2026-12-16 with a search of the changed files for them, and a line for each in the review request.

## 6. Review and PR

- [x] 6.1 One terra review pass over the diff, with every finding reported in that pass. Verified 2026-12-16: `gpt-6.1-terra` at medium reasoning effort, recommendation APPROVE, no finding, `Settled: yes`, `Doubts: none`; the review file has a `## Review Response` and no `CR-` finding.
- [x] 6.2 Engram #3106 holds the reason for the refusal as the owner's decision, by `mem_update` and not a second memory (#3107 had one sentence that called the decision open corrected in the same way). Verified 2026-12-16 with `mem_get_observation` (the same id and topic key, `Verified: 2026-12-16`, one memory for the topic key).
- [x] 6.3 One push, the PR with an "Owner decision (2026-12-15)" section, the merge watcher armed. Verify with `gh pr view` (mirror-ci passes, the description ends with the author line) and the merge. **Archive check 2026-12-16:** ticked with one deviation: two pushes, not one. The first head (d50db577) got `mirror-ci` failure and the PR description puts it on the dependency advisory of #688 alone; the second (2b48fb32) passed. The PR has the "Owner decision (2026-12-15)" section, its description ends with the author line, it was squash-merged as eb357a63 and #677 is closed. Whether a merge watcher was armed is not visible in any record read.
- [x] 6.4 A later unit archives this change, which syncs its delta into the living spec. Not done here: this change does not edit `openspec/specs/`. **Archive check 2026-12-16:** this change is archived and its delta synced by the pull request that carries this note.
