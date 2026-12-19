# Integration Test Coverage & Batch Organization

Codebase-analysis task 19. Assesses test architecture, batch structure, and
coverage against the current 5-tool surface. Verified against source on
2026-07-14.

**Update 2026-07-14 (later same day):** the `integration-batch-playbook`
Task Master tag referenced below is now complete (8/8). Its output —
`docs/integration-test-coverage.md` and `scripts/audit-integration-test-coverage.sh`
— is the load-bearing, maintained reference; this document is the
qualitative snapshot that predates it and is no longer fully current (see
correction below). Defer to `docs/integration-test-coverage.md` for current
batch/CI-matrix/exclusion state.

A deeper, automated version of the orphan-detection audit sketched here was
tracked as its own Task Master initiative — tag `integration-batch-playbook`
(now complete: a permanent `docs/integration-test-coverage.md`, a
`scripts/audit-integration-test-coverage.sh` CI gate, and verification of
documented test exclusions).

## Batch organization: 17 files, 7 local batches, zero orphans (as of this pass)

**Note (2026-07-20):** file count below is stale — actual count is now 18
(new files added by PRD #49/#51 are already covered by the load-bearing
`docs/integration-test-coverage.md`'s glob-based batch matching and pass the
`npm run audit:test-coverage` gate; this qualitative snapshot's table was not
updated). See that doc, not this one, for current state.

`tests/integration/infrastructure/run-integration-tests.sh` defines 7 named
batches:

| Batch | Files | Forks | Timeout |
|---|---|---|---|
| `infra` | `infrastructure.test.ts`, `openapi.test.ts`, `version.test.ts`, `plugin.test.ts`, `plugin-auth.test.ts`, `dispatch-rest-envelope.test.ts` | 3 | 300s |
| `kb` | `manage-knowledge.test.ts`, `knowledge-rest-api.test.ts`, `kb-deduplication.test.ts`, `kb-reingest.test.ts`, `kb-gitknowledgesource-sync.test.ts` | 1 | 480s |
| `intent` | `intent-resolution.test.ts` | 1 | 480s |
| `intent-edge` | `intent-edge-cases-1.test.ts`, `intent-edge-cases-2.test.ts` | 1 | 300s |
| `spec` | `spec-authoring-end-to-end.test.ts` (positive workflow only) | 1 | 300s |
| `spec-edge` | `spec-authoring-end-to-end.test.ts` (negative cases only) | 1 | 300s |
| `authentication` | `auth-rejection.test.ts`, `mcp-client-auth.test.ts`, `copilot-provider.test.ts` | 3 | 300s |

`spec`/`spec-edge` deliberately split one physical file into two
`describe`-scoped batches (recent commit `10726292`, "split spec batch into
spec and spec-edge" — same pattern as this session's earlier
`intent-edge-cases-1`/`-2` split, both done to keep any single batch's
timeout headroom comfortable rather than for isolation reasons). `kb` and
the two AI-heavy batches (`intent`, `intent-edge`) run with `forks: 1`
(sequential) because they mutate shared state — the Qdrant `knowledgeBase`
collection (`kb`) or share one MCP server process under AI load
(`intent`/`intent-edge` explicitly ordered to not run concurrently per the
script's own comments).

Cross-checking every file under `tests/integration/**/*.test.ts` (17 total)
against the 7 batches above: **zero orphans** — every file is claimed by
exactly one batch (`spec-authoring-end-to-end.test.ts` by two, split along
`describe` blocks, which is intentional double-coverage of one file, not an
orphan or duplicate-run risk). This is a clean state worth preserving — the
`integration-batch-playbook` CI gate (once it lands) exists specifically to
keep it that way as new test files get added.

## CI runs a different, finer-grained grouping than local batches

`.github/workflows/ci.yml`'s integration-test matrix regroups the same
files into **10** jobs, by explicit `tests:` file-name lists rather than
mirroring the 7 local batch names:

| CI job | Files |
|---|---|
| `version` | `version` |
| `base-group-1` | `manage-knowledge`, `auth-rejection` |
| `base-group-2` | `openapi`, `plugin`, `dispatch-rest-envelope` |
| `infrastructure` | `infrastructure` |
| `knowledge-rest-api` | `knowledge-rest-api` |
| `intent-resolution` | `intent-resolution` |
| `intent-edge-cases` | `intent-edge-cases-1`, `intent-edge-cases-2` |
| `kb-deduplication-reingest` | `kb-deduplication`, `kb-reingest` |
| `mcp-client-auth` | `mcp-client-auth` |
| `spec` | `spec-authoring-end-to-end` |

**Correction:** at the time this section was written, tracing the 17 files
through the table above left two absent from CI: `copilot-provider.test.ts`
and `kb-gitknowledgesource-sync.test.ts`, both then believed to be
deliberate exclusions. `integration-batch-playbook` task 5's verification
pass (later the same day) found the `kb-gitknowledgesource-sync` exclusion
reason — "writes real commits against an external GitHub repo" — was false:
the file only calls this server's own REST API; the GitHub URL is an inert
label string, never fetched or pushed to. The exclusion was lifted; it now
runs in CI as its own matrix job (`kb-gitknowledgesource-sync`). Only
`copilot-provider.test.ts` remains a genuine, verified-accurate exclusion.
See `docs/integration-test-coverage.md` for the current, correct table.

Maintaining two independently-evolving groupings (local batch script vs.
CI matrix) for the same 17 files is still a light structural maintenance
burden even though nothing is currently out of sync — every new test file
needs a placement decision in both places, and nothing enforces they stay
consistent as files are added. This is the generalized version of what
`integration-batch-playbook` task 6/7's audit script targets (currently
scoped to local-batch-vs-file-list; extending it to also diff CI-matrix
coverage would close the loop completely).

## Coverage: no gap found for any of the 5 live tools

Spot-checked each of the 5 registered MCP tools (task 11) against test
coverage:

- `version` — `version.test.ts` (integration) + presumably unit coverage.
- `manageKnowledge`/`askQueries` — `manage-knowledge.test.ts`,
  `knowledge-rest-api.test.ts`, `kb-deduplication.test.ts`,
  `kb-reingest.test.ts`, `kb-gitknowledgesource-sync.test.ts` (task 13).
- `resolveIntent` — `intent-resolution.test.ts` (19 core tests) +
  `intent-edge-cases-1/2.test.ts` (41 edge/security/validation tests, task
  12's two-path reconciliation and dispatch-gating logic).
- `dispatchIntent` — no *dedicated* integration test file, but exercised
  end-to-end via `intent-resolution.test.ts`'s resolve→dispatch flows and
  `dispatch-rest-envelope.test.ts` (REST response-shape only); backed by
  five separate **unit** test files
  (`tests/unit/tools/dispatch-intent{,-input-validation,-output-schema,-execution,-override}.test.ts`)
  covering the confirmation-token/override/error-mapping logic in isolation
  (task 12). Not a coverage gap, just split across unit and integration
  layers differently than the other tools.

The dead/orphaned infrastructure found in tasks 15–16 (external MCP client
tool-loop wiring, `PluginManager`/`McpClientManager.createToolExecutor()`,
`internal-tools.ts`) has **no test coverage gap to close** for the simple
reason that it has no live code path to test — the auth layer underneath it
(`mcp-client-auth.test.ts`, verified passing this session) is legitimately
tested; the unreachable consumption layer above it isn't, because nothing
calls it in production either. Testing dead code isn't a gap — removing the
dead code (task 16's recommendation) is the more useful fix than adding
tests for a code path with no caller.
