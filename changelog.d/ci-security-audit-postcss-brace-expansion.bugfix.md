## Fix CI Security Analysis Failure

CI's `Security Analysis` job (`better-npm-audit`) was failing on two advisories beyond the existing documented `@hono/node-server` exception: `postcss` path traversal (`GHSA-r28c-9q8g-f849`) and `brace-expansion` DoS (`GHSA-mh99-v99m-4gvg`).

`postcss` (transitive via `vitest` > `vite`, dev-only) had a non-breaking fix available — bumped 8.5.15 → 8.5.23. `brace-expansion` (transitive via `eslint`'s own dependency tree, dev-only) currently has no fix available upstream for any published version, so it's documented as an exception in `.nsprc`, matching the existing `@hono/node-server` entry: every consuming path is a devDependency that never ships in the production Docker image, and none of them process externally-supplied glob patterns.
