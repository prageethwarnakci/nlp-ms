## Context

See proposal.md for the problem and for why this change exists after the work. Everything below states what PR #759 (GitHub #692) decided and shipped; this change makes no new decision. The sources are the merged code (file and line numbers are those of `main` at `bd632557`, which holds #759), the description of PR #759, GitHub issue #692, and the docs and changelog fragment that #759 added.

- **Where the reads are.** `getKyvernoStatusViaPlugin` (`src/tools/version.ts:870`) reads the CRD, then the Deployment `kyverno-admission-controller` in the `kyverno` namespace, then the ValidatingWebhookConfiguration `kyverno-resource-validating-webhook-cfg`, each with the plugin's `kubectl_get_resource_json`. The CRD read was settled by #661 (change `report-kyverno-unknown-on-failed-crd-read`): NotFound is "not installed" and any other failure is unknown with a kind. Before #759 the other two reads had no failure branch of their own: a failed read left the ready flag false, and the tool said "not ready".
- **What a failed read carries.** The plugin sends a failed kubectl read as a nested `{ success: false, error, message }` and, since #691 (PR #757), an optional `errorKind` of `NotFound`, `Forbidden`, `Timeout` or `Other` (`packages/agentic-tools/src/tools/base.ts:35,50,317`). A call that comes back as a failure that is no kubectl answer is `{ success: false, error: { code } }` with the plugin manager's or the plugin's code.
- **Why NotFound alone is not proof for the CRD.** A NotFound reason does not say which object is missing, and the generic NotFound that kubectl prints when its requests reach a server that is not the API server (the plugin's own HTTP server, for one) carries the same reason (comment of `CRD_NOT_FOUND_LINE`, `src/tools/version.ts:732-746`).

## Goals / Non-Goals

**Goals:**
- A failed read of the Deployment or of the webhook configuration is "not ready" only when the cluster says the object does not exist.
- Any other failed read is reported as unknown, with the kind of the failure from the closed list of #661, and with no text of the failure.
- No new field, value or type in the tool's result.

**Non-Goals:**
- The CRD read. #759 left it text-only, as #661 made it.
- Any new kind. The list stays `FORBIDDEN`, `KUBECTL_ERROR`, `PLUGIN_NOT_AVAILABLE`, `UNKNOWN_TOOL`, `TOOL_EXECUTION_FAILED`, `PLUGIN_ERROR`.
- Reporting a missing Deployment together with a webhook read that failed (see Risks).
- Any change to the plugin: #691 had already added `errorKind`.

## Decisions

**D1. Unknown has the shape the CRD read gave it.** `{ installed: false, policyGenerationReady: false, error: 'Kyverno status unknown: the read of the Kyverno <READ> failed (<KIND>)' }`, with no `reason`, `version` or `webhookReady`; `<READ>` is `Deployment` or `webhook configuration` (`kyvernoStatusUnknown`, `src/tools/version.ts:836`). `error` without `reason` already means "the tool does not know" for the CRD, so a client that tells the two apart needs nothing new. `installed: false` for an unknown Deployment read although the CRD exists is #661's shape, kept (see Risks).

**D2. The plugin's `errorKind` is read first, and the text only when there is none.** `kyvernoObjectFailureKind` (`src/tools/version.ts:805`): `NotFound` is "not ready", `Forbidden` is `FORBIDDEN`, `Timeout` and `Other` are `KUBECTL_ERROR`, whatever the text says, so `Other` with the object's NotFound line in its text stays unknown. When `errorKind` is absent or is not one of the four, the kind comes from kubectl's text as for the CRD (`kubectlFailureKind`, `:777`): the object's own NotFound line at the start of a line is "not ready", a line that starts `Error from server (Forbidden)` is `FORBIDDEN`, anything else is `KUBECTL_ERROR`. The two per-object lines are `DEPLOYMENT_NOT_FOUND_LINE` and `WEBHOOK_NOT_FOUND_LINE` (`:755-757`), narrow in the way `CRD_NOT_FOUND_LINE` is: kubectl's NotFound line for exactly that object. The text stays as the fallback for a plugin that sends no `errorKind` (an older one), and a text that does not match reads as unknown, the safe direction (the comment of the two lines). `errorKind` wins over the text both ways because #757's report asked that `Other` be unknown, never "not ready" (#759's description); the list of kinds does not grow (comment of `kyvernoObjectFailureKind`, `src/tools/version.ts:794-804`).

**D3. The CRD read does not move to `errorKind`.** A NotFound reason does not say which object is missing and has the same reason as the generic 404 of a server that is not the API server, so `errorKind: NotFound` cannot say that the CRD is absent. The CRD keeps its text match (`CRD_NOT_FOUND_LINE`). For the Deployment and the webhook configuration `errorKind: NotFound` is accepted alone, on an assumption and not on proof: that the CRD read just before it was answered by the API server. If kubectl's requests changed servers between the two calls, a generic NotFound would read as "not ready", which is what the tool said for every failed read before #759. The code, the docs, the spec requirement and the changelog fragment all say so.

**D4. The check stops at the first unknown read, and an unknown read wins.** After an unknown Deployment the webhook configuration is not read (`src/tools/version.ts` returns at the first `UNKNOWN`), and an unknown webhook read is unknown whatever the Deployment answered, with the Deployment's `version` left out. A mixed answer (Deployment NotFound, webhook configuration Forbidden) is therefore unknown and does not report the missing Deployment: the simplest rule that never claims more than it knows, and reporting both would need a new field.

**D5. The result keeps its contract.** `summary.kyvernoPolicyGeneration` stays `ready` or `not-ready`, and `kyverno-policy-generation` stays out of `summary.capabilities`, for an unknown status, as #661 chose for the CRD. "Not ready" (a `reason`) and "unknown" (an `error`) are told apart inside the `kyverno` object. No new field, value or type; no MCP tool schema (`RESOLVE_INTENT_TOOL_*_SCHEMA`) and no REST path changed, which #759's description states.

**D6. How the branches are tested, and why there is no integration run.** The branches are reached only by a failed read, so they are pinned by unit tests with the plugin mocked (`tests/unit/tools/version.test.ts`, one whole-answer test in `tests/unit/tools/version-dependency-diagnostics.test.ts`) and by a boundary test that runs the real `PluginManager`, `PluginClient` and plugin registry against an in-process stub plugin (`tests/unit/tools/version-kyverno-plugin-boundary.test.ts`), so that the nested `errorKind` is shown to survive JSON over HTTP with no cluster. The real plugin handler cannot run in the root unit suite, because CI runs the root unit tests before the plugin's dependencies are installed (#759's description). `tests/integration/tools/version.test.ts:245-253` runs with Kyverno installed and ready, asserts `kyverno.installed` and `kyverno.policyGenerationReady` are `true`, and reads `kyverno.reason` only inside a failure message, so a cluster run reaches none of the changed branches and no existing integration test asserts any text #759 added. #759 ran no integration test.

**D7. What #759 chose not to do.** It did not move the CRD read to `errorKind` (D3). It did not add a kind: `Timeout` and `Other` map to the existing `KUBECTL_ERROR`, and the list of kinds does not grow. It did not give `summary.kyvernoPolicyGeneration` a value for "unknown": the live spec has `ready` and `not-ready` only (D5). #759's description and code state each of these; none is an alternative this change weighs afresh.

## Risks / Trade-offs

- [A generic NotFound from a server that is not the API server, answered between the CRD read and a later read] → The CRD read just before it is expected to have been answered by the API server, so such an answer ends the check as unknown first; the case in which the server changed between the two calls reads as "not ready", the old behaviour (D3).
- [kubectl's NotFound wording for a Deployment or a ValidatingWebhookConfiguration was not measured against a real API server] → With a current plugin the wording is not used. A different wording from an older plugin reads as unknown, the safe direction (comment of the two lines, `src/tools/version.ts:749-754`).
- [A mixed answer is unknown and does not report a missing Deployment] → Accepted (D4): reporting both would need a new field.
- [`installed: false` for an unknown Deployment or webhook read although the CRD exists] → Accepted: it is the unknown shape of #661, and `error` set with no `reason` tells a client the tool does not know.
- [An account of the operator's own that cannot read the Deployment or the webhook configuration] → It now gets `(FORBIDDEN)` where it got "not ready"; `docs/ai-engine/setup/deployment.md` (the RBAC table) and `docs/ai-engine/tools/version.md` say which `get` rules the check needs.

## Migration Plan

Nothing to migrate. To roll back, revert #759: a failed read of the Deployment or the webhook configuration reads as "not ready" again. This change is documentation only and has nothing to roll back; archiving it with `--skip-specs` leaves `openspec/specs/version-kyverno-status/spec.md` as #759 left it.
