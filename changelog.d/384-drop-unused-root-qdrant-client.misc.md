## The root package no longer installs an unused Qdrant client

The root `package.json` declared `@qdrant/js-client-rest` (`^1.15.0`, locked at 1.16.2 with `undici` 6.29.1), but no root code loaded it: the server reaches Qdrant only through the agentic-tools plugin's `vector_*` and `collection_*` tools, and the plugin has its own client (`^1.20.0`, #379). The root dependency is removed (`npm uninstall`), which drops three packages from the root lockfile and the server image: the client, `@qdrant/openapi-typescript-fetch` and the top-level `undici` 6, whose `Agent` fails every call on Node 26 (#379). The root `npm audit` result is unchanged (one low, `minimatch`, dev-only); the root installs 238 production packages instead of 241 (#384).

- New `tests/unit/core/qdrant-client-plugin-only.test.ts` fails when the root `package.json` or `package-lock.json` declares or installs an `@qdrant/*` package, or when a file under `src/`, `scripts/`, `tests/` or `examples/` imports, requires or mocks one.
- The comment at the top of `src/db/client.ts` no longer says the root uses the Qdrant client directly.
