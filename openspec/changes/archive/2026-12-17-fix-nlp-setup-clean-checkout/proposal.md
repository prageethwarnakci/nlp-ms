## Why

`./nlp.nu setup` with its defaults does not finish on a clean checkout of `main` (0d75069e, run on 2026-12-16):

- `nlp.nu` runs `npm run build` without ever installing the root dependencies, so the run stops at `eslint: command not found`. It installs them only for `packages/agentic-tools`.
- `scripts/kyverno.nu` installs the newest Kyverno chart. Chart 3.10.0 (Kyverno v1.20.0) refuses `kyverno.io/v1 ClusterPolicy`, so `kubectl apply --filename examples/policies` fails and setup stops before `main apply nlp-ms`.

## What Changes

- `main setup` runs `npm ci` before `npm run build` when it builds locally (`--build-local`, the default). `--build-local false` installs nothing, as before.
- `scripts/kyverno.nu` installs chart 3.8.2 (Kyverno v1.18.2), the version the integration runner already pins.
- `tests/unit/scripts/nlp-nu-main-setup.test.ts` runs the real `nlp.nu` with stub tools and checks both.

Alternative not taken: migrating `examples/policies` to `policies.kyverno.io` types. It is a rewrite of three policies whose behaviour would have to be re-verified, and the integration tests would stay on 3.8.2 anyway.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

This is tooling for a dev cluster, so the change sets `skip_specs: true`.

## Impact

- `nlp.nu`, `scripts/kyverno.nu`, one new unit test, `docs/dev/dev-environment.md`, one changelog fragment. No MCP tool schema, REST shape or chart value changes.
- `npm ci` replaces `node_modules` of the checkout on every `setup`.
- On a cluster that already has a newer Kyverno chart, `./nlp.nu apply kyverno` stops with a message and changes nothing (review CR-001).
