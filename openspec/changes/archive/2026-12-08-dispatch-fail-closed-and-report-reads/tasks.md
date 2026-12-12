## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #328, the archived changes `close-dispatch-target-id-gaps`, `bound-dispatch-path-and-ai-id-trailing-dot`,
      `encode-target-ids-in-dispatch-path` and `summary-uses-catalogue-class-and-dry-run-status`, PR #321's two tests, and Engram
      #937 and #920; map each decision to file:line on `c6ca6fd0` (`design.md` Context)
- [x] 1.2 List every test and runner that dispatches with a base URL unset (task 4)

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/dispatch-unset-base-urls.test.ts`: flip #321's facts (refusal naming the variable, no request built
      or sent, every mode, audit row, input refusals unchanged, ID-MS fallback kept, resolveIntent unchanged)
- [x] 2.2 `tests/unit/clients/intent-management-client.test.ts`: no base URL throws and sends nothing
- [x] 2.3 `tests/unit/tools/intent-resolution-target-id-gate.test.ts`: the MCP parse keeps `target.id`, and an MCP override then
      confirm reaches `/intent/int-777`
- [x] 2.4 `tests/unit/tools/dispatch-report-reads.test.ts` (new): classifier phrasings and negatives; resolveIntent readiness
      and `TARGET_ID_REQUIRED`; both placeholders filled and encoded; refusals for missing and invalid ids; dry run equals the real
      read; audit row path within the bound; the missing-id message names every key
- [x] 2.5 Existing files that pinned the report-read refusal: `dispatch-intent-target-id-gaps.test.ts`,
      `operation-dispatcher.test.ts`, `operation-dispatcher-path-encoding.test.ts`
- [x] 2.6 `tests/integration/tools/dispatch-target-id-path.test.ts`: a report read of an intent created in the run reaches the stub
      IC-MS (list, then one report). Validated by the PR's CI run (no local cluster)

      Red, each file alone on the unmodified code: dispatch-unset-base-urls 13 of 20 failed; intent-management-client 3 of 87;
      intent-resolution-target-id-gate 3 of 14; dispatch-report-reads 62 of 75; operation-dispatcher 4 of 39. The 76th
      dispatch-report-reads test (a read naming only its report id is resolved) was added after mutation M8 survived (3.6).
      Green: all of them, and path-encoding 379, target-id-gaps 79, the proxy test 23, signed-body 41.

## 3. Fix

- [x] 3.1 Remove both defaults; `BASE_URL_NOT_CONFIGURED` refusal in `dispatchIntent` (D1); required `baseUrl` in the client (D2)
- [x] 3.2 `target.id` in `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` and `OperationTarget` (D3)
- [x] 3.3 One missing-id check and message (D4)
- [x] 3.4 `pathIds`, `fillPath`, `targetIdPathProblem`, `targetIdMissing` (D5)
- [x] 3.5 Report branch in `classifyOperation`; the read early return and `TARGET_ID_REQUIRED` condition (D6)
- [x] 3.6 Mutation-check each fix: revert, see its test fail, restore. M1 no refusal in dispatchIntent: 11 of 20 failed; M2 no
      client check: 3 of 87; M3 schema without `id`: 3 of 14; M4 the old message: 1 of 76; M4b no central missing-id check:
      4; M5 report paths filled by targetIdOf: 28; M6 no report branch: 16; M7 `TARGET_ID_REQUIRED` back to `!targetIdOf`: 4;
      M8 the read early return back to three keys: 1 (it survived until the 76th test was added); M9 intent id read from the
      first "intent": 2 (dispatch-report-reads unless named)

- [x] 3.7 Cross-agent review CR-001: `normalizeAIOperation`'s `cleanTarget` keeps a non-empty string `target.id`, as `OperationTarget`
      now declares it (`operation-reconcile.test.ts`: red 2 of 15, green 15; M10 `cleanTarget` without `id`: 2 of 15 failed). Its
      only caller is the operation-classification evaluation runner, which does not score targets

## 4. Tests and runners that relied on the default

- [x] 4.1 Set `IC_MS_BASE_URL` in each unit test file that dispatches with no base URL set, and list them in the PR:
      `dispatch-intent-output-schema.test.ts`, `intent-resolution-operation-core-fields.test.ts`,
      `intent-resolution-operation-object-shape.test.ts`, `intent-resolution-spec-activation-body.test.ts` (found by running each
      of the 80 unit test files that import the touched modules alone). Runners: the chart, `npm run dev:deploy` and the
      integration runner already set both; `npm run test:integration:server` sets neither, and its dispatches are now refused

## 5. Docs, chart, catalogue, changelog

- [x] 5.1 Chart comments: `charts/values.yaml` `intent.dispatch`, `charts/templates/deployment.yaml`
- [x] 5.2 `docs/analysis/deployment-configuration.md`, `docs/nlp-natural-language-guide.md` (the target-id paragraph),
      `docs/analysis/intent-resolution-pipeline.md`
- [x] 5.3 Catalogue `summary` of the two report reads
- [x] 5.4 Changelog fragment `changelog.d/328-dispatch-fail-closed-and-report-reads.bugfix.md`

## 6. Checks

- [x] 6.1 `openspec validate dispatch-fail-closed-and-report-reads --strict`
- [x] 6.2 Each touched unit test file alone; `npm run build`; `npm run lint`; `npm run typecheck:tests` at or under 78 (76:
      `OperationTarget.id` removed two TS2353 errors in `dispatch-intent.test.ts`, and the baseline is lowered to match)
- [x] 6.3 Doc guards alone: `tests/unit/docs/doc-code-paths.test.ts`, `tests/unit/openspec/cited-change-paths.test.ts`
- [x] 6.4 Cross-Agent Review and CI (PR #335 merged as dd4e7719 with all 20 checks passed; the review findings were not re-read at archive time)
