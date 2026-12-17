## Why

Written after the fact (GitHub #763). PR #759 (merge commit `4a8edbcc`, `Closes #692`) added the requirement below to the live spec `openspec/specs/version-kyverno-status/spec.md` directly, with no change under `openspec/changes/`. The owner decided on 2026-12-17 to record it as a change and to leave the live spec's text as it is.

The fault #759 fixed (GitHub #692): after the `version` tool found the Kyverno CRD, any failed read of the Deployment `kyverno-admission-controller` or of the ValidatingWebhookConfiguration `kyverno-resource-validating-webhook-cfg` (`getKyvernoStatusViaPlugin`, `src/tools/version.ts`) was reported as `installed: true` with a reason "... is not ready", whatever the failure was (Forbidden, kubectl's 30 s timeout, a plugin not available), although Kyverno may have been ready. #661 fixed the same fault for the CRD read. Only a NotFound answer for the object means "not ready"; any other failure means the tool does not know.

## What Changes

What #759 shipped, which this change records and does not redo:

- `src/tools/version.ts`:
  - NotFound for the object is "not ready", with the result it had before.
  - Any other failed read of the Deployment or of the webhook configuration is `{ installed: false, policyGenerationReady: false, error: 'Kyverno status unknown: the read of the Kyverno Deployment|webhook configuration failed (<KIND>)' }`, with no `reason`, `version` or `webhookReady`. `<KIND>` is from the closed list the CRD read already has.
  - The webhook configuration is not read after an unknown Deployment, and an unknown read makes the status unknown whatever the other read answered.
  - The kind is read from the plugin's `errorKind` (GitHub #691, PR #757) first, and from kubectl's text, as for the CRD, only when the plugin sends no `errorKind` or a value that is not one of its four.
  - The CRD read is not moved to `errorKind`.
- `tests/unit/tools/version.test.ts`, `tests/unit/tools/version-dependency-diagnostics.test.ts` and the new `tests/unit/tools/version-kyverno-plugin-boundary.test.ts`.
- `docs/ai-engine/tools/version.md`, `docs/ai-engine/setup/deployment.md` and `changelog.d/692-version-failed-reads.bugfix.md`.
- The requirement "A failed read of the Kyverno Deployment or webhook configuration is not ready only when the cluster says it does not exist", with five scenarios, in the live spec.

What this change does:

- It carries that one requirement and its five scenarios as an ADDED delta, with the wording of the live spec.
- It is archived with `openspec archive --skip-specs`, because the requirement is already in the live spec: the live spec is not edited, and the requirement is not added a second time.

What this change does not do:

- It changes no source, test, chart, script or doc file, and adds no requirement.
- It does not carry the two other edits that #759 made to the live spec in place: the sentence of its `## Purpose` (it now names #692) and one phrase of the requirement "The Kyverno result keeps its shape" (`error` set with no `reason` now means the tool does not know whether Kyverno is "installed or ready"; before it said "installed"). They stay in the live spec as #759 left them and are not part of this change's delta.
- Not breaking: #759 added no field, value or type to the `version` result, and no MCP tool schema or REST path changed (`design.md` D5).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `version-kyverno-status`: a requirement is added that says what the `version` tool reports when a read of the Kyverno Deployment or webhook configuration fails. The requirement is already in the live spec; this change is its record.

## Impact

- Code, tests, docs and chart: none by this change. They were changed by #759.
- OpenSpec: a new folder under `openspec/changes/archive/` and a changelog fragment of type `doc`. `openspec/specs/` is not changed by the archive.
- Behaviour: none changes. #759's behaviour: on a cluster that answers NotFound for the Deployment or the webhook configuration nothing changes; any other failed read used to say "not ready" and now says "unknown" with a kind.
