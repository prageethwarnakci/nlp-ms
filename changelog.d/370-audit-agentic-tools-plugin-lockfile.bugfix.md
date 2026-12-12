## CI audits the agentic-tools plugin's lockfile, and its current findings are cleared

The `security` job ran `better-npm-audit audit --level moderate` at the repository root only, which never reads `packages/agentic-tools/package-lock.json`: the plugin, shipped as its own image, had 2 high runtime findings and a dev-only vitest 3 chain that never failed CI (#370). A new step, "Run agentic-tools plugin dependency security audit", runs `npm ci --ignore-scripts` then `npx --no-install better-npm-audit audit --level moderate` in `packages/agentic-tools`, so a finding there fails the job like a root finding. `tests/unit/ci/plugin-dependency-audit-step.test.ts` pins the step: same level as the root audit, after the root `npm ci` (which installs `better-npm-audit`), and nothing (`if`, `continue-on-error`, a shell override, `||`, `set +e`) that lets a finding pass.

The plugin's findings, all cleared (`npm audit` in the plugin now reports 0 vulnerabilities):

- `undici` (high, runtime, via `@qdrant/js-client-rest`): the client moves from 1.18.0 to `^1.20.0` (see the #379 fragment), and an `overrides` entry scoped to the client lifts its exact `undici` pin (7.29.1, also vulnerable) to `^7.30.5`.
- `zod` (high, runtime, via `@langchain/core`): the lockfile moves from 4.4.3 to 4.6.7, inside `@langchain/core`'s range. `@langchain/core` itself is unchanged (1.1.46).
- The dev-only vitest 3 chain (`vitest`, `tinypool`, `vite`, `postcss`, `nanoid`, `source-map-js`, `@vitest/mocker`, `esbuild`): the plugin moves to vitest `^4.1.12`, like the root. Its `vitest.config.ts` needed no change, and all of its unit tests pass on vitest 4.
