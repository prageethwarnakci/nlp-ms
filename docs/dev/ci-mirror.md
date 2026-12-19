# CI mirror

**CI can run in a second, public repository, `prageethwarnakci/nlp-ms`, while it is switched off for good in `prageethwarnak/nlp-ms`, and the result still shows on the pull request. The mirror holds only what CI needs: one snapshot commit per branch, no history, with company text masked.**

GitHub issue #570. Developer-facing: how the mirror is wired, what it holds and hides, what credentials it needs, and why CI is switched off in this repository.

## What it does

- `.github/workflows/mirror.yml` publishes, for `main` and every `agent/**` branch, one **parentless snapshot commit** to the mirror on every push. Nothing else goes: no history, no tag, no other branch, no pull request, no issue, no secret, no package.
- A snapshot is the branch tip's tree minus the paths in `scripts/mirror-rules/exclude.txt`, with text masked by `scripts/mirror-rules/redactions.txt`. The submodule pointer, file modes and binary files are unchanged. The commit has a fixed author, the source commit's date, and the message `Source-Commit: <sha>`, so the same input gives the same commit SHA and a repeated run pushes nothing.
- **Fail closed.** After masking and before any push, the new tree is searched for every word in `scripts/mirror-rules/denylist.txt`, in file contents (binary files too), symlink targets and file names, and every branch name is checked too. A branch with a hit in its tree is not pushed (its previous snapshot stays), the other branches are, and the run fails naming the file and line, never the text. A branch whose name has a hit is not published at all, and a ref of that name in the mirror is deleted. A search that fails, as opposed to finding nothing, stops the run before anything is pushed.
- `.github/workflows/ci.yml` also runs on every branch push. In the mirror that is how a branch gets CI: the mirror holds branches but never receives this repository's pull requests. In the mirror CI never runs for a pull request opened there, and does not upload the failure logs, because the mirror is public.
- Two mirror-only jobs in `ci.yml`, `report-pending` and `report-to-source`, post a `mirror-ci` commit status to the source commit named in the snapshot's `Source-Commit:` line. The pull request here shows it, so `gh pr checks` and the merge rule in `AGENTS.md` work unchanged.
- In this repository `ci.yml` is switched off for good (the owner's decision, 2026-12-11) with `gh workflow disable`, which needs no commit. The guard on its root jobs keeps the extra push trigger from starting a second run next to the `pull_request` run if the owner ever reverses the decision.

The mirror is public because a public repository gets free GitHub-hosted runner minutes. That is the whole reason for the filtering: whatever reaches the mirror, and whatever its CI prints, is readable by anyone.

## Use when

- CI runs in `prageethwarnakci` and never here (it is off here for good).
- You need to know why a pull request here has a `mirror-ci` check and no `CI Pipeline & Security` run.
- `mirror.yml` or the mirror's CI has stopped working, or the sync reports a deny-listed hit.
- You add a file or a string that must not reach the public mirror.

## How a push flows

| Step | Where | What happens |
|---|---|---|
| 1 | this repository | `main` or an `agent/**` branch is pushed. `mirror.yml` starts. |
| 2 | this repository | It checks out `scripts/` of the **default branch** (the script and the rules always come from there, so a push to a stale branch cannot publish with old rules). A manual dispatch uses the branch it was started on. |
| 3 | this repository | `scripts/mirror-to-ci-repo.sh` reads the tip of every `main` and `agent/*` branch, builds and checks a snapshot of each, and pushes the changed ones with `MIRROR_PUSH_TOKEN`. A branch or tag the mirror holds that is not in that set is deleted. |
| 4 | the mirror | The push of a branch starts `ci.yml`. `report-pending` posts `mirror-ci: pending` to the source commit. |
| 5 | the mirror | `build` (lint, type-checks, unit tests), `images` (builds and uploads the Docker images), `audit-test-coverage` and `security` start together. The `integration-test` jobs start when `images` and `audit-test-coverage` have succeeded: they do not wait for `build`, which runs beside them (GitHub issue #746). |
| 6 | the mirror | `report-to-source` runs after the five jobs and after `report-pending`, so the pending status can never overwrite it, and posts `mirror-ci` as `success`, `failure` or `error` with a link to the run. |

Because the integration jobs do not wait for `build`, a failing lint, type-check or unit test no longer stops them: the run goes on to the end (about 150 runner-minutes in the runs measured) unless a newer push cancels it, and `mirror-ci` is `failure` all the same, because `build`'s result counts. A failed `images` job starts no integration job, and `mirror-ci` is `failure` too.

The five job results reach `scripts/post-mirror-ci-status.sh` as five named variables (`RESULT_BUILD`, `RESULT_IMAGES`, `RESULT_AUDIT`, `RESULT_INTEGRATION`, `RESULT_SECURITY`), so a job that did not report cannot hide behind the others. The final state is `success` only when all five succeeded, `failure` when any failed, and `error` for anything else (cancelled, skipped, nothing reported). The source commit is the one `Source-Commit:` line of the checked-out snapshot's message; the script takes no SHA from the environment, so a status can only go to the commit the snapshot names.

## The rules

All three files are in `scripts/mirror-rules/`. That directory is never published (it holds the text it hides). A line that starts with `#` and a blank line are ignored.

| File | What it holds | If it is wrong |
|---|---|---|
| `exclude.txt` | Paths the mirror does not get: one per line, a trailing `/` means a directory. | A test that needs the path fails in the mirror's CI. Take the path off the list (and add masking if it holds company text). |
| `redactions.txt` | Ordered, literal, case-sensitive `LEFT=>RIGHT` rules applied to text files. Put the specific rules first. A rule that is not `LEFT=>RIGHT` stops the sync. | Text is left unmasked, and `denylist.txt` stops the branch. |
| `denylist.txt` | Words that must not remain, matched in any case in contents and file names. An empty list stops the sync. | A word missing here is a leak nobody checks for. Add every string you mask. |

The rules apply to every file the mirror gets, so a source file and the test that checks it are changed the same way and keep agreeing.

### When a new string must be hidden

1. Add the word to `denylist.txt` and a rule to `redactions.txt` (or the path to `exclude.txt`).
2. Run `npx vitest run --config=vitest.unit.config.ts tests/unit/ci/mirror-rules-real-tree.test.ts`. It snapshots your working tree, runs the real script with the real rules, and fails when anything on the deny list is left, when a rule's replacement contains a denied word, or when masked data files stop parsing.
3. A pull request that adds a string the rules do not mask fails that test in its own CI, while it is still private.

### When a docs/ link points at an excluded path

A link from a file under `docs/` to a path in `exclude.txt` resolves here and goes nowhere in the mirror, which does not receive that path. A link to a heading of it (`SECURITY.md#...`) also fails the mirror's "docs/ link only to headings that exist" test in `tests/unit/docs/doc-code-paths.test.ts`; that is how PR #650 found the first one, only after a mirror run (GitHub issue #713). `tests/unit/docs/doc-links-to-excluded-paths.test.ts` finds every such link on your machine, before the push, whether or not it names a heading:

```text
npx vitest run --config=vitest.unit.config.ts tests/unit/docs/doc-links-to-excluded-paths.test.ts
```

A hit names the doc, the link, the path it resolves to and the rule that leaves it out. This is what it printed for the one link the real tree held when the test was added:

```text
docs/CHANGELOG.md links to "../prds/587-github-copilot-provider.md", which is prds/587-github-copilot-provider.md; the CI mirror leaves it out (rule "prds/" in scripts/mirror-rules/exclude.txt)
```

Fix it as PR #650 did: name the file without linking it (write the path in backticks), or take the path off `exclude.txt`. Links with a scheme, in-page anchors, links inside fenced code and links from a doc the mirror does not receive are not hits. Run the test when you add a path to `exclude.txt`, too: it fails on the links that the new rule cuts off.

The test asks "is this path left out?" with the matcher in `tests/unit/ci/_helpers/mirror-exclude-rules.ts`, the same one `mirror-rules-real-tree.test.ts` compares with the files the real script leaves out of the real tree, so the test and the mirror agree on what is excluded. The scan of the real docs is skipped in the mirror itself, which holds no `exclude.txt`.

### Local dry run

The script runs against any two repositories, so it can be tried with local paths and no token. A bare, empty repository stands in for the mirror:

```text
$ git init --bare --quiet -b main ./tmp/local-mirror.git
$ SOURCE_URL=/path/to/this/checkout MIRROR_URL=$PWD/tmp/local-mirror.git bash scripts/mirror-to-ci-repo.sh
Mirror is up to date: 2 snapshot(s) built, 2 pushed, 0 ref(s) deleted, 0 blocked.
```

Run again, it pushes nothing, because the snapshots have the same SHAs. Over this repository's tree the snapshot of a branch holds 1746 of 2071 files and none of the deny-listed words.

## Credentials

| Name | Kind | Held in | What it can do |
|---|---|---|---|
| `MIRROR_PUSH_TOKEN` | secret, fine-grained personal access token | this repository | Contents and Workflows, read and write, on the mirror repository only. Workflows is needed because the mirror holds `.github/workflows/` files and GitHub refuses a push that changes them without it. |
| `SOURCE_STATUS_TOKEN` | secret, token | the mirror | Write commit statuses on this repository only. |
| `AI_PROVIDER_KEY`, `SUBMODULE_TOKEN` | secrets | the mirror | What `ci.yml` needs. `AI_PROVIDER_KEY` is the Copilot token; with it empty the integration tests are skipped. `SUBMODULE_TOKEN` is a user token that can read the private `examples/knowledgebase/im` submodule and pull the private qdrant image from GHCR. |
| `EMBEDDINGS_API_KEY` | secret | the mirror | Embeddings through Copilot instead of OpenAI: the same Copilot token as `AI_PROVIDER_KEY`. Used only while `OPENAI_API_KEY` is empty (`docs/troubleshooting.md`, "Embeddings without OPENAI_API_KEY"). Set `OPENAI_API_KEY` instead if you prefer OpenAI embeddings; it wins when set. |
| `LOG_MASK_VALUES` | secret | the mirror | The words to hide in the mirror's public CI logs, one per line: the employer's name in each capitalization you use, the work email, and the employer's domain. The first step of every CI job registers each line with `::add-mask::`, and the runner then shows it as `***` in the rest of that job's log (it matches exactly and case-sensitively, so list each form). The words live only in this secret, never in a file. Unset here, so the step does nothing in this repository. |
| `AI_PROVIDER`, `AI_MODEL`, `EMBEDDINGS_BASE_URL` | variables | the mirror | `AI_PROVIDER` and `AI_MODEL` are copied from this repository. `EMBEDDINGS_BASE_URL` is `https://api.githubcopilot.com`. |

Deliberately not set in the mirror: `NLP_MS_GIT_TOKEN`, `GHCR_TOKEN`, `NPM_TOKEN`. `release.yml` and `build-qdrant-test-image.yml` publish images, the Helm chart and release notes to this repository's GHCR, and they must never run in the mirror. They are disabled there as well, so this is a second lock.

`MIRROR_PUSH_TOKEN` is reachable by anyone who can push a branch to this repository, because a push runs the workflow file of the pushed commit. That is the same trust as the other secrets here. It is why the token is limited to the mirror repository. `mirror.yml` is never triggered by a pull request.

A deploy key would have been the narrower credential, but the organization disables them. Adding one to the mirror failed:

```text
$ gh repo deploy-key add ./tmp/mirror_key.pub -R prageethwarnakci/nlp-ms --allow-write --title "nlp-ms source to mirror push"
HTTP 422: Validation Failed (https://api.github.com/repos/prageethwarnakci/nlp-ms/keys)
Deploy keys are disabled for this repository
```

## Setting the mirror up

Do these in order. **Never make the mirror public before the checks below pass.** A repository that was ever public with a commit in it keeps that commit fetchable by its SHA, even after a force-push, so a mirror that once held this repository's history must be deleted and created again.

1. Create `prageethwarnakci/nlp-ms` **empty and private**, with issues, wiki and projects off and a neutral description. Turn Actions off until the secrets exist, so the first push does not start `ci.yml` without them. Check that it holds no refs (`gh api repos/prageethwarnakci/nlp-ms/branches` is empty).
2. Create `MIRROR_PUSH_TOKEN` and `SOURCE_STATUS_TOKEN`, and set the secrets and variables from the credentials table (`gh secret set NAME -R owner/repo`; the value is read from the prompt and never passes through a chat).
3. Set `LOG_MASK_VALUES` in the mirror (a multi-line value: `gh secret set LOG_MASK_VALUES -R prageethwarnakci/nlp-ms < words.txt`, with one word per line in a file kept outside the repository) before the first CI run. Publish: push to a `main` or `agent/**` branch here. Until the change is merged, a push uses the script and rules of the pushed commit (a workflow cannot be started by hand before its file is on the default branch); afterwards `mirror.yml` can also be started with `workflow_dispatch`. With Actions still off in the mirror, the push starts nothing there.
4. Turn Actions on in the mirror and leave only `ci.yml` enabled (`gh workflow disable <file> -R prageethwarnakci/nlp-ms` for the others; the workflow list is empty until the first snapshot is pushed, so this comes after step 3). Check with `gh workflow list -R prageethwarnakci/nlp-ms --all`.
5. Check the private mirror:
   - `git ls-remote https://github.com/prageethwarnakci/nlp-ms` lists only `refs/heads/main` and `refs/heads/agent/*`, and each branch has one commit with no parent.
   - A search of every branch tree for the deny-listed words finds nothing: `git grep -a -i -l -F -f <denylist> <branch>`.
   - The mirror's CI finished and a `mirror-ci` status appeared on a pull request here.
   - The logs of a full CI run, downloaded with `gh run view <id> --log -R prageethwarnakci/nlp-ms`, contain no deny-listed word and no text of the private `im` submodule.
6. Make the repository public (`gh repo edit prageethwarnakci/nlp-ms --visibility public --accept-visibility-change-consequences`), and set: workflow token read-only, approval required for **all** outside collaborators before their workflows run, the shortest log retention.
7. Only then switch CI off here (`gh workflow disable ci.yml -R prageethwarnak/nlp-ms`).

## CI is off here for good

`ci.yml` is disabled in this repository (`disabled_manually`) and stays that way: the owner decided on 2026-12-11 that CI runs in the mirror permanently, so this private repository's Actions minutes are not used. Nothing in the repository switches it back on, and GitHub does not re-enable a manually disabled workflow on its own. Check the state with `gh workflow list -R prageethwarnak/nlp-ms --all`.

A pull request here therefore has no `CI Pipeline & Security` check, only `mirror-ci`. Do not run `gh workflow enable ci.yml` or dispatch CI here. Reversing the decision is the owner's call: `gh workflow enable ci.yml -R prageethwarnak/nlp-ms` would bring back the `pull_request` and `main` runs here (about 180 private minutes per run) next to the mirror's runs, and the guard on the root jobs keeps a branch push from running twice.

## Known limitations

- **The mirror is a filtered, masked snapshot, not a copy.** A test can pass here and fail there because of masking or a missing path. The mirror's first full run is where that shows up; fix it in the rules, not by weakening the test.
- **Masking hides names, not origin.** Text that describes where this repository comes from, in words the rules do not name, is published. The deny list is only as good as its entries. Whether the repository may be public at all is the owner's decision, not something masking decides.
- **Public logs.** The mirror's CI logs and run metadata are readable by anyone. CI checks out the private `im` submodule at run time, and a failing test could print part of it. The failure-log artifacts (`nlp-ms-pod-log-*`, `kb-ingest-job-logs-*`) are not uploaded in the mirror, but step logs are. The `LOG_MASK_VALUES` secret hides the words you list (see Credentials) and is a safety net, not a filter for everything: it hides only exact matches of the lines you gave it, and not text that merely identifies the source in other words. Keep `im` content out of test failure messages, and scan a full run's logs before making the mirror public.
- **A branch cut before this change merged** has no `mirror.yml` and no branch-push trigger in its tree. The daily schedule publishes it, but the mirror will not run CI for it until the branch is rebased onto `main`. With CI off here, such a pull request has no check at all.
- **Only `main` and `agent/**` get CI in the mirror.** A branch with another name is not published, so it gets no `mirror-ci` status. Push a maintainer branch under `agent/` to get one.
- **A newer push cancels the run in progress on a branch, but not on `main`** (issue #594). On a branch the pull request's head has moved on, so the older run is replaced. On `main` a run in progress finishes, and one run waits behind it; a newer push normally replaces the waiting one, though GitHub orders waiting runs by when they start waiting and does not guarantee that order. So when several commits land on `main` within one run's length (about 20 minutes), the commit in progress gets a full run and a `mirror-ci` status, one later commit gets the next run, and the commits in between get neither, instead of a misleading `error` from a cancelled run. The later commit that runs is usually, not always, the latest one: if the newest commit on `main` must be tested, start CI on it by hand with `gh workflow run ci.yml -R prageethwarnakci/nlp-ms --ref main`.
- **A push made with `GITHUB_TOKEN`** does not start a workflow, so only the daily `mirror.yml` schedule publishes it.
- **`mirror-ci` is one combined status**, not one check per job. The per-job detail is in the mirror's Actions tab; the status's Details link goes to that run.
- **A docs-only branch runs CI in the mirror.** The `pull_request` trigger here ignores `**/*.md`, `docs/**`, `changelog.d/**`, `openspec/**`, `examples/knowledgebase/**` and `.dot-agent-deck.toml`; the `push` trigger has no such filter on purpose, because a path filter on a push looks only at that push, so a changelog commit pushed after a code commit would start no run and leave the pull request head without a `mirror-ci` status. Branch-level selection is the job of the deferred OpenSpec change `risk-based-ci-job-selection`.
- **A fork pull request gets no CI while `ci.yml` is off here.** The mirror receives only this repository's branches, and never runs CI for a pull request opened in the mirror. Running a fork's code in the mirror automatically would give unreviewed code the mirror's secrets. A maintainer who has reviewed the code pushes the branch to this repository under `agent/`, which publishes it to the mirror and runs CI there.
- **The push run here is skipped, and its skipped jobs show on the pull request.** `ci.yml` now also runs here on a branch push, and the guard on the root jobs skips it. It is harmless, but a tool that looks up a check by name sees two rows.
- **A push made directly to the mirror is overwritten or deleted** by the next sync, except for pull request refs, which are left alone.
- **The `im` submodule** still points at `prageethwarnak/im`, so `SUBMODULE_TOKEN` must be a user token that can read it. An organization-bound token fails at checkout in the mirror.
- **Mirror runs use the `prageethwarnakci` organization's quota where one applies** (hosted standard runners are free in a public repository; AI provider calls from the tests are not).

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `mirror.yml` fails with "The MIRROR_PUSH_TOKEN secret is not set" | the secret is missing in this repository | `gh secret set MIRROR_PUSH_TOKEN -R prageethwarnak/nlp-ms` |
| `mirror.yml` shows the warning "The default branch has no scripts/mirror-to-ci-repo.sh yet" and publishes nothing | the change is not merged, so a push has no script to publish with (the run is green on purpose) | start the workflow with `workflow_dispatch` on the branch that has it; a dispatch on a branch without the script fails |
| `mirror.yml` push is rejected with a message about workflow files | the token lacks the Workflows permission | create the token again with Contents and Workflows, read and write |
| `mirror.yml` fails with "Not published: <branch> holds deny-listed text in <file>:<lines>" | text on the deny list is left after masking | add a rule to `redactions.txt` (or the path to `exclude.txt`); the previous snapshot of that branch stays in the mirror meanwhile |
| `mirror.yml` fails naming a rules file | the rules directory is missing a file, the deny list is empty, or a redaction line is not `LEFT=>RIGHT` | fix the file it names |
| `mirror.yml` fails with "Refusing to prune the mirror" | the source had no `main` or `agent/*` branch | look at the clone step; the mirror was left untouched |
| a test fails in the mirror and passes here | it reads an excluded path or a masked string | see "The rules"; the first full run in the private mirror is where to find these. A `docs/` link into an excluded path is found locally: see "When a docs/ link points at an excluded path" |
| the mirror run fails at checkout | `SUBMODULE_TOKEN` is missing or cannot read the `im` submodule | `gh secret set SUBMODULE_TOKEN -R prageethwarnakci/nlp-ms` with a user token |
| `report-pending` or `report-to-source` fails naming `SOURCE_STATUS_TOKEN` | the secret is missing in the mirror, or cannot write commit statuses here | `gh secret set SOURCE_STATUS_TOKEN -R prageethwarnakci/nlp-ms` |
| `report-*` fails with "needs exactly one 'Source-Commit:' line" | the checked-out commit is not a snapshot made by the script | look at who pushed to the mirror; the next sync replaces it |
| no `mirror-ci` status on a pull request | the branch is not `main` or `agent/**`, was cut before this change, or `mirror.yml` has not published it yet | rebase onto `main`; check `gh run list -R prageethwarnakci/nlp-ms --branch <branch>` |

Rotate a token by creating the new one and running the same `gh secret set` again; nothing else changes.
