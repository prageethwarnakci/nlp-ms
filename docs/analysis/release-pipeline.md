# Release Pipeline (`.github/workflows/release.yml`)

Not part of the original codebase-analysis task 11–20 deep-dive (that track
was scoped to `src/`, `packages/`, and `charts/` — source code and
deployment templates — deliberately excluding `.github/workflows/*` CI/CD
automation, per `architectural-map.md`). Added as part of the
`doc-staleness-audit-2026-07-16` track after the pipeline was actually
exercised for the first time in this fork (package rename + coordinated
v1.0.0 release, 2026-07-15/16) and surfaced three bugs that a pure
static-analysis pass wouldn't have found. Verified against source on
2026-07-16.

## Job structure and dependency graph

Triggered by a `v*` tag push (normal flow) or `workflow_dispatch` with a
`version` input and optional `notes_only` flag (retroactive changelog-only
updates, or re-running after a partial failure without re-publishing
artifacts).

```
prepare
  ├─> build-nlp-ms        ─┐
  ├─> build-agentic-tools  ├─> finalize
  └─> generate-openapi    ─┘

prepare ─> finalize-notes-only   (only when notes_only == 'true')
```

- **`prepare`** — extracts the version (from the tag or the manual input),
  runs `towncrier` to build `docs/CHANGELOG.md` from `changelog.d/`
  fragments (skipped if none exist), commits the changelog, and extracts
  this version's release notes into an uploaded `release-notes` artifact.
- **`build-nlp-ms`** (parallel) — a `Publish to npm` step that, since #99,
  publishes nothing (`package.json` is `"private": true`), then
  builds/pushes the main server image `ghcr.io/prageethwarnak/nlp-ms` (multi-arch,
  `linux/amd64,linux/arm64`).
- **`build-agentic-tools`** (parallel) — builds/pushes the plugin image
  `ghcr.io/prageethwarnak/nlp-ms-agentic-tools`.
- **`generate-openapi`** (parallel) — runs `npm run generate:openapi`,
  uploads `schema/openapi.json` as an artifact for `finalize` to pick back
  up and commit.
- **`finalize`** — waits for all three parallel jobs, bumps
  `package.json`/`server.json`/`charts/Chart.yaml`/`charts/values.yaml`/
  `nlp.nu` to the release version, packages and pushes the Helm chart
  (`oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms`), commits the version
  bump + generated OpenAPI spec back to `main`, and creates/updates the
  GitHub Release.
- **`finalize-notes-only`** — the `notes_only` branch: skips all artifact
  publishing and just creates/updates the GitHub Release notes from the
  already-built changelog. Used for retroactive release-notes fixes without
  re-triggering a full (and non-idempotent-for-Helm/git-push) publish cycle.

## Three bugs fixed 2026-07-15/16

These were only discovered because this fork's first real coordinated
release (package rename to `@prageethw/nlp-ms`, then v1.0.0) exercised
`release.yml` for the first time — none had a test harness to catch them
statically.

### 1. Missing `NLP_MS_GIT_TOKEN` on submodule checkout steps

**Symptom:** any `actions/checkout` step with `submodules: true` failed,
because the default `GITHUB_TOKEN` is scoped to the current repository only
and cannot authenticate the `examples/knowledgebase/im` submodule, which is
a separate repository.

**Fix:** every checkout step that sets `submodules: true` (the `Checkout code`
step of each of `prepare`, `build-nlp-ms`, `build-agentic-tools`,
`generate-openapi`, `finalize` and `finalize-notes-only`) now passes
`token: ${{ secrets.NLP_MS_GIT_TOKEN }}` explicitly.

### 2. Non-idempotent version bump

**Symptom:** `npm version $VERSION --no-git-tag-version` errors if
`package.json` is already at that version — which happens whenever the
workflow is re-triggered after an earlier attempt partially succeeded
(e.g. `build-nlp-ms` bumped and published, then `finalize` failed for an
unrelated reason on the first run).

**Fix (the `Update package.json version` step of `build-nlp-ms` and of `finalize`):** both version-bump
steps now read the current version first and only call `npm version` if it
differs:
```bash
CURRENT_VERSION=$(node -p "require('./package.json').version")
if [ "$CURRENT_VERSION" != "$VERSION" ]; then
  npm version $VERSION --no-git-tag-version
else
  echo "Package.json already at correct version: $VERSION"
fi
```

### 3. Non-idempotent npm publish

**Symptom:** `npm publish` fails with `EPUBLISHCONFLICT` if the version was
already published on a prior (partially-failed) run, blocking any safe
re-trigger.

**Fix (then, in the `Publish to npm` step of `build-nlp-ms`):** checked `npm view`
first and skipped publish if the version was already live (since #99 the step
publishes nothing: `package.json` sets `"private": true` and the step only logs
that the publish is skipped, so this failure can no longer happen):
```bash
if npm view "@prageethw/nlp-ms@$VERSION" version > /dev/null 2>&1; then
  echo "Already published: @prageethw/nlp-ms@$VERSION — skipping"
else
  npm publish --access public
fi
```

## Why these were a scope gap, not an oversight

The original tasks 11–20 static-analysis pass was explicitly bounded to
`src/`, `packages/`, and `charts/` (see `architectural-map.md`'s stated
scope) — `.github/workflows/*` CI/CD automation was out of bounds by
design, since it's operational tooling rather than the shipped product
surface. These bugs were latent and undetected because this fork's release
pipeline had never actually been run end-to-end before the 2026-07-15/16
rename + v1.0.0 cut — a purely-static read of the YAML wouldn't surface
"this only breaks when the workflow is re-triggered after a partial
failure," since that requires an actual failed run to notice.

## Residual risk

- **Submodule auth is a single point of failure.** `NLP_MS_GIT_TOKEN`
  rotation or expiry breaks every checkout step in the workflow with no
  monitoring/alerting on the token's expiry date.
- **Helm chart publish and the final `git push` are still not idempotent.**
  `helm push` (`finalize`'s `Package and push Helm chart` step) and
  `git push origin HEAD:main` (its `Commit version changes` step) have no pre-check equivalent to the npm-publish fix
  above — re-triggering after `finalize` partially succeeds (e.g. Helm
  push succeeds but the GitHub Release step fails) could push a duplicate
  Helm chart revision or hit a conflicting git push. Unlike the npm/version
  fixes, this gap remains open.
- **No format validation on the manual `version` input.** A typo in the
  `workflow_dispatch` `version` field (e.g. `1.0.0.` or `v1.0.0`) fails
  late, inside `build-nlp-ms`/`finalize`, rather than at trigger time.

## See also

- `deployment-configuration.md` — Helm chart topology the `finalize` job
  packages and publishes
- `architectural-map.md` — package/container artifact inventory and the
  original task 11–20 scope boundary
- `risks-and-recommendations.md` — synthesis of the same class of
  operational-configuration-drift findings (e.g. the `capabilityScan`
  default-enabled bug)
