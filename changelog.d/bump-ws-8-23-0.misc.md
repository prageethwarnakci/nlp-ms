## Bump `ws` to 8.23.0 (GHSA-37g9-w4hg-h9qr)

`package-lock.json` resolved `ws` at 8.21.0, inside the range affected by `GHSA-37g9-w4hg-h9qr` (high, memory exhaustion DoS via unbounded automatic pong responses; for the 8.x line the advisory is `>= 8.0.0, < 8.23.0`, first patched in 8.23.0). The `Run dependency security audit` step (`better-npm-audit audit --level moderate`) exited 1 on it, so the `Security Analysis` check failed on `main` and on every open PR. It now resolves at 8.23.0, the lowest patched 8.x, as a single deduped copy reached through `@kubernetes/client-node` (directly and via `isomorphic-ws`). `better-npm-audit audit --level moderate` exits 0 and `npm audit` reports 0 vulnerabilities.

The change is lockfile-only and touches one entry, `node_modules/ws`: `package.json` and `.nsprc` are untouched because the dependents' existing ranges (`@kubernetes/client-node@1.4.0` declares `ws ^8.18.2`; `isomorphic-ws@5.0.0` peers on `ws *`) already allow 8.23.0, and 8.23.0 declares the same engines and optional peers (`bufferutil`, `utf-8-validate`) as 8.21.0, with no dependencies. No other package moved. 8.23.1 (the current latest) was not needed.

`ws` is development-only here: `@kubernetes/client-node` is a `devDependency`, its only real importer is the integration test helper `tests/integration/helpers/test-base.ts`, and nothing under `src/` or `packages/` imports `ws`, so the published package is unaffected at runtime.

Verified: `npm ci` accepts the edited lockfile and installs 8.23.0 (tarball sha512 checked against the registry value), `npm ls ws` shows one deduped copy, and `npm run build` is clean. `@kubernetes/client-node` loads against 8.23.0, and a local `ws` client/server round trip works.
