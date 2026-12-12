## Context

The workflow checks out `refs/pull/<n>/head` with `submodules: true`, runs `npm ci`, lint, build, type-check and `npm run test:integration`, then comments on the PR. Run 47946174658 (2026-12-08) failed at checkout. The issue's own first diagnosis (missing `AI_PROVIDER`/`AI_MODEL`) was only the third of three breaks; the second is the embeddings key that `validate_environment` requires.

## Goals / Non-Goals

**Goals:**
- No workflow, doc, test or live spec in the repository claims that fork PRs can be tested by a maintainer-dispatched workflow.

**Non-Goals:**
- A replacement mechanism. If one is wanted it is a separate decision (it needs a token model that does not hand `SUBMODULE_TOKEN` or AI keys to fork code).
- Editing historical records.

## Decisions

### D1. Retire, do not repair
Repairing needs `SUBMODULE_TOKEN`, an embeddings key and the AI provider variables inside a job that runs untrusted code from a fork; that code can read all of them. The owner chose retirement on 2026-12-08. Alternative rejected: repair with the submodule skipped and secrets passed; the integration suite needs the submodule's knowledge base, and the secrets are exposed regardless.

### D2. State the current state where the instruction lived
The `ci.yml` messages and `CONTRIBUTING.md` said to use the workflow. They now say that fork PRs are not integration-tested by CI and that a maintainer pushes the branch to the main repository or runs the integration runner locally. This describes what is possible today, not a new process.

The text does not say that a fork PR gets the `build` job. Its checkout uses `submodules: true` and `token: ${{ secrets.SUBMODULE_TOKEN }}` (`ci.yml`, first step of `build`), the submodule `examples/knowledgebase/im` is private, and a fork PR receives no repository secrets, so the job most likely fails at checkout (the retired workflow failed at the same step, run 47946174658). That is not verified, because no fork PR has run CI, and it is out of scope: this change does not alter any CI step or condition. The `ci.yml` warning and notice are steps after that checkout, so they appear only if a run gets that far.

### D3. Tests
`static-check-baselines.test.ts` pins the shape of `ci.yml` and of the fork workflow; the fork rows go. `workflow-run-step-injection.test.ts` reads every file in the workflow directory, so deleting the file shrinks its case list. No existing test enumerates workflows by name beyond those two, so no new test is added (the `ci.yml` wording is a log message and is not pinned).

## Risks / Trade-offs

- [Fork PRs may not even get the `build` job (checkout needs `SUBMODULE_TOKEN`)] -> Not claimed anywhere; stated as not established in `CONTRIBUTING.md`. If fork PRs should get lint, type-check and unit tests, that is a separate decision (submodule access without a secret) and a new issue.
- [A maintainer follows an old link to the workflow] -> The Actions entry disappears; the messages in `ci.yml` and `CONTRIBUTING.md` give the current route.
- [A hidden reference remains] -> A repository-wide grep for `test-fork-pr` and `Test Fork PR` after the change; only history remains.
