Execution order (one session, one worktree; targeted test runs only, each file on its own, never the full unit or integration suites; tests are written and seen RED before any implementation file is edited):

- Group 1 (setup, reproduction, measurement, design) before group 2 (the rest of the tests, RED) before group 3 (implementation) before group 4 (docs) and group 5 (verification), then group 6 (review and pull request). In group 2 the new exports exist only as stubs (`updatePayload` / `updatePayloadGuarded` that throw "not implemented", the two error classes and the message), so each test fails on its own assertion and not on a missing import.

## 1. Setup, reproduction and measurement

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-278-delete-vs-flip` on branch `agent/dispatch-issue-278-delete-vs-flip`, based on `main` at `f6da3ba2`, clean `git status`, root and plugin dependencies installed (`npm ci` in both)
- [x] 1.2 `tests/unit/core/_helpers/knowledge-store-fake.ts` extended: `vector_update_payload` (updates only an existing point, the guard, `UNKNOWN_TOOL` for an older plugin, `payloadUpdates(mode)`), `missingUpdates`, `via` on each write record, `vector_delete_all` and `collection_stats` for `deleteAll`, `hold` over several tools, `pointsOf(uri)`
- [x] 1.3 `tests/unit/core/knowledge-lifecycle-delete-interleavings.test.ts`: the eight interleavings of design Context (a delete beside the ingest cutover, a rollback's activation, a rollback's retire, the reconciler; the git-sync worker's delete and `deleteAll`; a chunk deleted under the cutover and under the reconciler by something else), run alone on `main`: 8 failed, every failure an assertion; end states recorded in design Context
- [x] 1.4 Qdrant v1.15.5 measured on a throwaway `qdrant/qdrant:v1.15.5` container (REST, and the plugin's locked client 1.18.0 on Node 22): overwrite payload of an existing, a never-existing and a deleted point, of a missing collection, the js-client's error, 300 concurrent delete-and-write rounds for an upsert and for an overwrite, write-log order of a 404'd update; container removed (design Context, N1 to N7)
- [x] 1.5 Mechanism decided and written: design D1 to D7; `openspec validate stop-lifecycle-flips-recreating-deleted-chunks --strict` passes before any implementation starts

## 2. Tests first (RED)

- [x] 2.1 Stubs so the tests compile: `updatePayload` / `updatePayloadGuarded` in `packages/agentic-tools/src/qdrant/operations.ts` (throw "not implemented"), the `GuardedUpdate` type; `LifecycleChunkMissingError`, `LifecyclePayloadUpdateUnsupportedError` and `PAYLOAD_UPDATE_UNSUPPORTED_MESSAGE` in `src/core/knowledge-lifecycle-guard.ts`
- [x] 2.2 Delete-interleavings file, more cases: a flip writes only the payload (the vector kept; no `vector_get`, no `vector_store` for a flip); a plugin with the guard but without the tool (`payloadUpdates('unknown-tool')`): rollback writes nothing and says so, the reconciler skips `unguarded-plugin` writing nothing, the cutover stores its version, retires nothing, warns once, and a superseded ingest reports `retired: false`; a plugin replaced by one without the tool during a rollback (it says it may be partly applied); a stale guard still refuses an update; a rollback whose activations keep finding deleted chunks is bounded by the 5 attempts; and, added during 3.6 because its mutant survived the rest, a fresh read without a guard token makes the cutover write no flip even when its writes would reach a newer pod
- [x] 2.3 Existing KB unit files move from the flip's old calls to the new one, assertions unchanged: `knowledge-lifecycle-interleavings.test.ts` (gates on `vector_get` and the failure injected on a guarded `vector_store` name `vector_update_payload`); its older-plugin cases change on purpose (design D4): the cutover against `guards('none')` retires nothing, a plugin replaced by an older one makes no write in the rollback, the reconciler and the cutover, a rolling update's reads-only overlap makes no write; `knowledge-cutover-reconciler.test.ts` (gates, the call-order check, the injected write failure; `no-active-version` reached through `payloadUpdates('ignores-guard')`); the plugin fakes of `knowledge-ingestion.test.ts`, `knowledge-ingestion-concurrent-version.test.ts` and `knowledge-ingestion-version-claim.test.ts` answer a guarded read with a token and `vector_update_payload` as a current plugin does, and the retire assertions read that call
- [x] 2.4 Plugin `tests/unit/vector-tools.test.ts`: `vector_update_payload` calls `updatePayload` without `guard` and `updatePayloadGuarded` with it and passes the answers through (`{ id, updated }`, `{ id, updated, guardToken }`, `{ id, updated: false, refused: true }`); a payload that is not an object and each wrong `guard` shape are tool errors that call nothing; a Qdrant failure is a tool error; the schema declares `collection`, `id`, `payload`, `guard` and requires the first three; `tools.test.ts` lists the tool
- [x] 2.5 Plugin `tests/unit/qdrant-operations.test.ts` (client mocked): `updatePayload` calls `overwritePayload` with `points: [id]`, the payload and `wait: true` and answers `true`; a 404 for a point or a collection answers `false`; another failure throws; `updatePayloadGuarded`: a current token updates and is replaced, a stale one calls nothing and answers refused, a 404 and a failure replace the token too, the failure rejects and releases the next call, a guarded `vector_store` and a guarded update of one key share the lock and the tokens
- [x] 2.6 Run each changed test file alone and record RED for the right reason (an assertion, not a missing import)

## 3. Implementation

- [x] 3.1 Plugin: `updatePayload` / `updatePayloadGuarded` in `operations.ts` (`store`, `storeGuarded` unchanged), `vector_update_payload` in `vector.ts` (validation, schema, description) and in `VECTOR_TOOLS`; verify 2.4 and 2.5 GREEN; plugin `npm run build` clean
- [x] 3.2 `setChunksLifecycleState`: one `vector_update_payload` per chunk (no `vector_get`), the answers of design D3, returns `{ notUpdated, missing }`
- [x] 3.3 `rollback`: a deleted chunk on activation reads again within the 5 attempts; the plugin without the tool fails closed with a message that says whether anything was written
- [x] 3.4 Ingest cutover: deleted chunks not counted; no token or `UNKNOWN_TOOL` writes no flip and warns once; the unguarded fallback for a read without a token removed
- [x] 3.5 Reconciler: a deleted chunk stops the run `changed-concurrently`, counted neither way; `UNKNOWN_TOOL` stops it `unguarded-plugin`; module comment
- [x] 3.6 Verify 2.2 and 2.3 GREEN; mutation checks of every rule (plugin: the 404 mapping, the token check, rotation on 404 and on failure, the shared lock, validation; server: the update instead of the upsert, missing on retire vs activate, each caller's handling, the older-plugin branches); each mutant must turn a test RED; restore
- [x] 3.7 Each alone, unchanged or changed as 2.3 lists and passing: `knowledge-lifecycle-interleavings`, `knowledge-cutover-reconciler`, `knowledge-cutover-plan`, `knowledge-ingestion`, `knowledge-ingestion-version-claim`, `knowledge-ingestion-concurrent-version`, `knowledge-ingest-conflict`, `knowledge-ingestion-job`, `tests/unit/tools/manage-knowledge.test.ts`, `tests/unit/jobs/knowledge-reconcile-worker.test.ts`; plugin `vector-tools`, `qdrant-operations`, `write-guard`, `qdrant-base`, `tools`

## 4. Documentation and changelog

- [x] 4.1 `docs/knowledge-ingestion-architecture.md`: flips are payload-only updates that never recreate a deleted chunk; what each operation does when a chunk was deleted under it; the deploy order and the older-plugin behavior of the cutover
- [x] 4.2 `docs/troubleshooting.md`: the older-plugin rows (cutover retires nothing; rollback's error; the reconciler's `unguarded-plugin`), a rollback that answers "Version N does not exist" beside a delete
- [x] 4.3 `changelog.d/278-lifecycle-flips-never-recreate-deleted-chunks.bugfix.md`

## 5. Verification

- [x] 5.1 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` at or below its baseline (78); plugin `npm run build` clean, `packages/agentic-tools/node_modules` left with its dev dependencies
- [x] 5.2 `openspec validate stop-lifecycle-flips-recreating-deleted-chunks --strict`

## 6. Review and pull request

- [x] 6.0 Review findings fixed test-first (RED then GREEN, each mutation-checked): CR-001 the reconciler whose winner a running delete removed is `changed-concurrently`, not `no-active-version`; CR-002 a rollback whose target lost a chunk to a running delete answers that the version does not exist whole instead of restoring the rest; CR-003 the cutover's older-plugin warning no longer claims chunks stay active when it had none to retire
- [x] 6.1 Commit on the branch, push, open the PR (`fix(knowledge): ...`, body `Closes #278`) and the Cross-Agent Review request (`type: code`) together; run the reviewer (`codex exec`, falling back to the `reviewer` subagent); fix findings until the review is terminal
- [ ] 6.2 CI: report the result (a test failure is reported, not re-run) Status (archive, #306): left unticked. PR #282 merged as `2c173c4d`; its body records that `tests/integration/tools/version.test.ts` failed CI on the plugin's tool count and was updated to 17, but not the result of the final CI run. (GitHub lists 20 passing checks on the PR, Kody skipped.)
- [x] 6.3 Save the Engram decision `architecture/kb-lifecycle-flip-never-recreates` (status `proposed`)
