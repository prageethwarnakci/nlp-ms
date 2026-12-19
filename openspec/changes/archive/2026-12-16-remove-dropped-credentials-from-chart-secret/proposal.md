## Why

The chart wrote the Secret it owns with `stringData`. `helm upgrade` computes deletions by comparing the previous manifest with the new one, and the API server stores a Secret as `data`, so a key that a later manifest stopped listing was deleted from a field the live object does not have. A credential removed from the values, for example because it was revoked, stayed in the cluster, and the server, which reads each key with `optional: true`, received it again after every restart (GitHub issue #641).

Reproduced on a Kind cluster (Kubernetes 1.35.0) with Helm 3.20.2 (client-side apply) and Helm 4.2.0 (server-side apply): after `secrets.auth.token` was removed and the server restarted, its pod still held the old value in `NLP_MS_AUTH_TOKEN` and answered 200 to it.

## What Changes

- `charts/templates/secret.yaml` renders `data` with base64 values in place of `stringData`. The keys, the values the pods read and the condition under which the chart renders the Secret are unchanged.
- From then on an upgrade or a rollback removes a key that its manifest stops listing, **when the previous revision was already written with `data`**.
- **BREAKING** for an operator whose later upgrades omit a credential they supplied before (while still supplying another): the key is now removed. Removing `secrets.auth.token` leaves the server without authentication after its next restart, as a fresh install without the value does.
- **BREAKING** under server-side apply (a release installed with Helm 4): a chart-rendered key edited by hand makes the next upgrade fail with a field conflict, until `--force-conflicts`. Before, the edit was silently overwritten.
- Keys already left behind, and keys removed in the very upgrade that changes to `data`, are **not** removed while that upgrade supplies at least one credential. The deployment guide gives the `kubectl` commands. An upgrade that leaves no credential deletes the whole Secret, on either template.

This settles a question the issue leaves to the owner, so the pull request stops at the human design gate.

## Capabilities

### New Capabilities

- `chart-owned-secret`: what the chart writes into the Secret it owns, and what an upgrade or a rollback does to its keys.

### Modified Capabilities

None.

## Impact

- `charts/templates/secret.yaml`; a comment in `charts/values.yaml`.
- `docs/ai-engine/setup/deployment.md`; a changelog fragment.
- Tests: `tests/unit/helm/secret-data.test.ts`, `tests/integration/infrastructure/secret-credential-removal.test.ts`.
- No change to the server, the MCP tool schemas or the REST API. `scripts/nlp-ms.nu` and `scripts/deploy-dev-complete.sh` create the Secret themselves and pass every `secrets.*` value empty, so the chart renders none for them.
- Pull request #650 adds two keys (the plugin tokens) to the same template. Whichever merges second writes them under `data`.
