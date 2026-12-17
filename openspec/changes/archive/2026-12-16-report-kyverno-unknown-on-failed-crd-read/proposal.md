## Why

On `main` at `54264c87`, `getKyvernoStatusViaPlugin` (`src/tools/version.ts:736-760`) reads the CustomResourceDefinition `clusterpolicies.kyverno.io` with the plugin's `kubectl_get_resource_json`. When the plugin answers `success: false` (`:744`) or the answer holds a nested `result.success === false` (`:753`), it returns `{ installed: false, policyGenerationReady: false, reason: 'Kyverno CRDs not found in cluster - Kyverno is not installed' }`, whatever the failure was (GitHub #661).

So each of these is reported as "Kyverno is not installed": a Forbidden answer (an operator's own ServiceAccount, or a custom role, without that read; the chart's default rules keep it, see `narrow-plugin-clusterrole`), kubectl's own 30 s command timeout (`packages/agentic-tools/src/tools/base.ts:136`), an API server that cannot be reached, and a plugin that is not available. `kyverno.installed: false` then reaches `summary.kyvernoPolicyGeneration` (`'not-ready'`) and the capability list, and nothing tells the caller that the tool did not know.

Only a NotFound answer for the CRD means "not installed". Any other failure means the tool does not know.

## What Changes

- `src/tools/version.ts`, in `getKyvernoStatusViaPlugin`, the two failure branches of the CRD read only:
  - kubectl's `NotFound` answer for the CRD: the result is the one it is today (`reason: 'Kyverno CRDs not found in cluster - Kyverno is not installed'`).
  - any other failure: `{ installed: false, policyGenerationReady: false, error: 'Kyverno status unknown: the read of the Kyverno CRD failed (<KIND>)' }`, with no `reason`. `<KIND>` is one value of a closed list: `FORBIDDEN`, `KUBECTL_ERROR`, `PLUGIN_NOT_AVAILABLE`, `UNKNOWN_TOOL`, `TOOL_EXECUTION_FAILED`, `PLUGIN_ERROR`. The deployment and the webhook are not read after it.
  - the text matches are kubectl's own NotFound line for this CRD (`Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "clusterpolicies.kyverno.io" not found`) and its `Error from server (Forbidden)` frame, each at the start of a line. A NotFound that names anything else, such as the generic one that kubectl prints when its requests reach a server that is not the API server and that answers 404, is unknown. Nothing else is taken from the text: no raw text, URL, name or credential reaches the result or a log (`design.md` D2 says why a match is needed and why it is narrow).
  - the branch where the plugin call raises is not changed (its redacted exception text stays, GitHub #385).
- `tests/unit/tools/version.test.ts`: the two tests that pin "a failed read is not installed" change, and tests for NotFound, Forbidden, a timeout, the other failures and the plugin codes are added (RED first). `tests/unit/tools/version-dependency-diagnostics.test.ts` gets one test of the whole answer of `handleVersionTool`, for the summary.
- `docs/ai-engine/tools/version.md` (a section on the two states, and the sentence of the "How Much of a Dependency's Error the Report Shows" section that names Kyverno's `error`), `docs/ai-engine/setup/deployment.md` (the sentence that says the tool reports "not installed" without the RBAC rules), and `changelog.d/661-kyverno-unknown-on-failed-crd-read.bugfix.md`.
- A new spec, `version-kyverno-status`, for what the `version` tool reports about Kyverno.
- Not breaking: no new field, value or type in the tool's result (`design.md` D1 lists how that was checked).

## Capabilities

### New Capabilities

- `version-kyverno-status`: how the `version` tool reports Kyverno (installed and ready, not installed, partly installed, unknown), and what it takes from a failed read.

### Modified Capabilities

(none)

## Impact

- Code: one function of `src/tools/version.ts` (its two failure branches of the CRD read, with three private helper functions, two patterns and the list of plugin codes). Tests: `tests/unit/tools/version.test.ts` and one whole-answer test in `tests/unit/tools/version-dependency-diagnostics.test.ts`.
- Behaviour: on a cluster that answers NotFound for the CRD, nothing changes. A failed read of any other kind used to say "not installed" and now says "unknown" with a kind. The success path (the CRD is read) does not change.
- Not covered: a failed read of the Kyverno Deployment or of the webhook configuration still reads as "not ready" (GitHub #692). The plugin does not send a structured kind for a failed kubectl read (GitHub #691); when it does, the text matches go away.
