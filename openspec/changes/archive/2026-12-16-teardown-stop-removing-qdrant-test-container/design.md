## Context

See proposal.md for the problem. What shapes the approach:

- The block is one contiguous piece of `teardown-cluster.sh` (`:67-74`, plus the blank line at `:75`), between the removal of the rendered Kind config (`:60-65`) and the removal of the two images (`:76-86`). It shares no variable with the lines around it, and the script runs under `set -e` (`:14`), so a failing `docker rm -f` ended the script before the images were removed.
- GitHub #615 left it alone on purpose (its `tasks.md` 3.3 and 7.2, its `design.md:99`), and its unit tests pinned it: `tests/unit/ci/cluster-identity-teardown.test.ts` has a `docker rm -f qdrant-test` case for two identities and, in two places, the exact list of calls, which includes the `docker ps -a` of the block.
- The unit test runs the real script in a scratch directory with recording stubs of `kind` and `docker` first on `PATH` (`tests/unit/ci/_helpers/cluster-identity-harness.ts`, `recording-tool-stub.sh`); `STUB_DOCKER_PS` is what `docker ps` prints. No cluster, image or container is touched.
- `tests/unit/openspec/cited-change-paths.test.ts` scans `src/`, `tests/`, `changelog.d/` and `docs/` for the folder of an OpenSpec change, and fails once that folder has been archived. Nothing outside `openspec/` cites this change's folder.

## Goals / Non-Goals

**Goals:**
- With a `docker` whose `ps -a` lists a container named `qdrant-test`, the teardown makes no `docker rm` call, for the default identity and for another cluster name.
- No comment, document or script message that a reader takes as current says that the teardown removes a Qdrant container.

**Non-Goals:**
- No other line of `teardown-cluster.sh`, and nothing in `run-integration-tests.sh`: GitHub #656 (a guard against deleting a cluster in use) changes both in another unit, and #672, #681, #653, #669 and #673 are filed follow-ups of #615.
- No replacement cleanup of containers: the cluster's own node containers are `kind delete cluster`'s to remove, as before.
- No Kind cluster is created, deleted or reused, and no integration test is written: the script is test infrastructure and the stubbed unit test runs the real script.

## Decisions

**D1. Delete the block, not guard it.** It is the issue's expected outcome. Alternatives: require that the container comes from the image the old runner used (`ghcr.io/vfarcic/dot-ai-demo/qdrant:tests-latest`, `b4adec10`) before removing it (rejected: the runner starts no such container any more, so the check protects a case that does not occur in the tests, and a developer's own container of that image would still be removed); keep the block behind a new `NLP_MS_TEST_*` setting (rejected: #615 has just made the cluster's identity one setting, and a setting that is off by default has no user); remove only a container that carries a label the runner puts on it (rejected: the runner puts none, and a label for a container the runner no longer starts is the same dead code).

**D2. The test goes into the existing teardown test file, and it checks more than the absence of a call.** The case sits where the removal was pinned, so the two are one `describe` and the helpers (`teardown()`, `OVERRIDE_SETTINGS`, the `STUB_DOCKER_PS` of the stub) are reused; a new file would copy them, and the new-code duplication gate counts test files. It asserts, for the default identity and for another name, with `docker ps -a` listing `qdrant-test`: no `docker rm` call; no call at all that names `qdrant-test` (which catches `docker container rm`, `docker stop` and `docker kill` as well); exit status 0 and the closing message, so that a script that stopped before the old place of the block cannot pass; and no `Qdrant` in the output, because the guide quotes that output. The sandbox of a run sits under the checkout, and a checkout whose own name holds `qdrant-test` (this unit's worktree does) put that name into `--kubeconfig=<checkout>/tmp/...` and into the output, so the case drops the run's directory from both before it compares: a test of what the script did must not depend on where it ran. The two exact lists of calls lose the `docker ps -a`: they fail until the block is gone, which is part of the RED. Rejected: "no `docker` call but `images` and `rmi`", which would also forbid any later check that lists containers for a reason of the cluster, when the issue asks for no `docker rm`.

**D3. Which text changes.** A reader takes as current: the guide, the changelog fragment of #615 (released notes are written from the fragments, and this one would say that the teardown removes the container next to a fragment that says it does not), the header of the unit test, and the scenario in the delta spec of the #615 change. That change is merged and not archived, and `openspec/specs/` holds no `integration-test-cluster-identity` spec yet, so archiving it creates the spec from that delta, and the scenario would become a requirement that the teardown removes `qdrant-test`. A `MODIFIED` delta here would have nothing to modify, an `ADDED` one would duplicate a requirement, and either depends on the order of two archives. So the scenario is corrected in place, in the one sentence that lists the step and the clause that names a failing `docker rm -f`; the requirement and its other scenarios are untouched. The guide's recorded transcript is the capture of the run of 2026-12-14, which printed `ℹ️  Qdrant test container does not exist`; it cannot be recorded again without a cluster, so the line is dropped from it and the sentence that introduces it says so, rather than keeping a line that the script no longer prints. Left as they are, because each records what was found or decided on its date and stays true as that record: `design.md` (`:14`, `:99`) and `tasks.md` (`:29`, `:54`) of the #615 change, the idle checks of the session of 2026-12-14 in the guide (`:620`, which looked for a container of that name and found none), closed PRDs, and archived changes.

**D4. A bugfix fragment, with the by-hand command.** The behavior of a test script changes in one way a user can see: a container of that name is left in place. The fragment says so and names `docker rm -f qdrant-test` for anyone who still has one from the runner of before 2025-11-26.

## Risks / Trade-offs

- [Someone relied on the teardown to remove the `qdrant-test` container of the old runner] → The runner stopped starting it on 2025-11-26 (`13008d57`), so one that exists now is a leftover of an old checkout, or somebody else's; the fragment gives the command for the first case.
- [A textual conflict with `fix-656-cluster-in-use-guard`, which edits other lines of this script] → The deletion is one hunk and no line outside it moves. `origin/main` is merged before the push, and whichever of the two merges second resolves the conflict, if any.
- [The new test passes without testing anything, because the script stops before the old place of the block] → It asserts exit status 0 and the closing message, and the two exact lists pin every call the script makes.
- [The guide, the fragment or the spec keeps a sentence that says the teardown removes the container] → After the change, `grep -rn qdrant-test` outside `node_modules` is read line by line: every remaining hit is either one of the records left on purpose (D3), a file name, a pod name or an archived text (tasks 3.5).
- [Deleting from the guide's recorded transcript is an edit of a capture] → It is the only edit of that capture, the intro sentence names it, and the unit test asserts that the script prints nothing about Qdrant, so the transcript cannot claim more than the script does.

## Migration Plan

Nothing to migrate. To roll back, revert the commit: the block returns with its hazard, and the old lists of calls with it.

## Open Questions

None.
