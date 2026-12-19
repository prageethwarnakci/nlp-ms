Implementation tasks for option A, which the owner chose on 2026-12-18 (`design.md`, "Owner decision"). Each group writes its tests first (`design.md` D10).

## 0. Owner decision

- [x] 0.1 Record the owner's answers in `design.md`. If the answer is B, C or D, rewrite or drop this change before any code.

## 1. Plugin listener (`packages/agentic-tools`)

- [x] 1.1 Unit tests: listener choice, start-up refusals, routes over TLS, `checkContinue`, reload, bad reload, expiry warning, with certificates generated at test time by `openssl` (check which flags the CI runner's `openssl` has before relying on explicit start and end dates).
- [x] 1.2 HTTPS listener and start-up checks (D4).
- [x] 1.3 Reload every 60 s and the expiry warning (D5).

## 2. Client and parser (`src/core`)

- [x] 2.1 Unit tests against a real HTTPS server on loopback: verification, no fallback, per-request bundle, redirects, timeout, the credential-leak routes, the codes (D6, D10).
- [x] 2.2 `caCertFile` in `PluginConfig` and `parsePluginConfig()`; refuse it with a non-`https` URL.
- [x] 2.3 `node:https` transport for entries with `caCertFile`, returning a `Response`.
- [x] 2.4 TLS codes in the transport table, `TLS_LEAF_UNVERIFIED` for `UNABLE_TO_VERIFY_LEAF_SIGNATURE`; the discovery warning.

## 3. Ingestion Job (`src/core/knowledge-ingestion-job.ts`)

- [x] 3.1 Unit tests: manifest with and without the two CA variables.
- [x] 3.2 `caCertFile` in the Job's plugin config, the ConfigMap volume and mount.

## 4. Chart

- [x] 4.1 Render tests: TLS off unchanged, TLS on for all four callers and the plugin, every refusal, builder and admission policy in agreement with and without `corporateCa`.
- [x] 4.2 `values.yaml`, the render guards (D8) and the `https` URL helpers (D3).
- [x] 4.3 Plugin Deployment and Service: Secret volume, variables, probe scheme, port name.
- [x] 4.4 Server, KB sync and KB reconcile: bundle volume and `caCertFile`; the server's two ingest variables.
- [x] 4.5 `job-admission-policy.yaml` (D7).
- [x] 4.6 `NOTES.txt`: TLS state, the DNS name the certificate needs, how to check, and that switching on needs new tokens under new key names.

## 5. Integration and CI

- [x] 5.1 A helper that gives tests the plugin's URL; use it where tests write `http://` today.
- [x] 5.2 One CI job that installs with TLS on and runs `tests/integration/tools/plugin-tls.test.ts` (D10). Done as D10 words it: the job installs in plaintext and then switches TLS on.

## 6. Documentation

- [x] 6.1 Run, then document, in `docs/ai-engine/setup/deployment.md`: the `openssl` and cert-manager recipes, switch on (with new tokens under new key names) and off and roll back, the separate sequence for an external plugin, CA rotation, the mesh alternative with its four conditions; replace "The token travels as plaintext HTTP". The external-plugin sequence and the mesh alternative are documented but were not run, and the guide says so.
- [x] 6.2 `SECURITY.md`, `docs/troubleshooting.md` (the TLS codes), `changelog.d/<name>.feature.md`.
