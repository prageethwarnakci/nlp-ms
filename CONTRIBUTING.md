# Contributing to nlp-ms

Thank you for your interest in contributing to nlp-ms! We welcome contributions from the community.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Ways to Contribute](#ways-to-contribute)
- [Getting Started](#getting-started)
- [Development Workflow](#development-workflow)
- [Pull Request Process](#pull-request-process)
- [Coding Standards](#coding-standards)
- [Commit Sign-off](#commit-sign-off)
- [Communication](#communication)

## Code of Conduct

This project adheres to a [Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code.

## Ways to Contribute

There are many ways to contribute:

- **Report bugs** - File detailed bug reports with reproduction steps
- **Suggest features** - Propose new features or improvements
- **Write code** - Submit bug fixes or new features
- **Improve documentation** - Fix typos, clarify content, add examples
- **Review pull requests** - Provide feedback on proposed changes
- **Answer questions** - Help other users in issues or discussions
- **Write tests** - Improve test coverage

## Getting Started

1. **Fork the repository** on GitHub
2. **Clone your fork** locally:
   ```bash
   git clone https://github.com/YOUR_USERNAME/nlp-ms.git
   cd nlp-ms
   ```
3. **Add upstream remote**:
   ```bash
   git remote add upstream https://github.com/prageethwarnak/nlp-ms
   ```
4. **Install dependencies** exactly as `package-lock.json` records them, the same way CI does:
   ```bash
   npm ci
   ```
   Use `npm install` only when you are changing dependencies.

## Development Workflow

1. **Create a branch** for your changes:
   ```bash
   git checkout -b feature/your-feature-name
   ```

2. **Make your changes** - Write code, add tests, update docs

3. **Test your changes** - Run `npm test`, and the unit tests of what you changed (see [Unit tests](#unit-tests))

4. **Commit your changes**:
   ```bash
   git commit -m "Description of your changes"
   ```
   Use `git commit -s` to sign off your commits (required)

5. **Push to your fork**:
   ```bash
   git push origin feature/your-feature-name
   ```

6. **Open a Pull Request** on GitHub

### Unit tests

The repository has two unit test suites. Neither needs a cluster.

| Suite | Tests | Package and config | Run from |
|-------|-------|--------------------|----------|
| Server | `tests/unit/` | the root `package.json`, `vitest.unit.config.ts` (vitest 4) | the repository root |
| agentic-tools plugin | `packages/agentic-tools/tests/unit/` | `packages/agentic-tools/package.json`, its own `package-lock.json` and `vitest.config.ts` (vitest 4) | `packages/agentic-tools/` |

The plugin is its own npm package, so the root `npm run test:unit` does not run its tests: `vitest.unit.config.ts` includes only `tests/unit/**/*.test.ts`. Install the plugin's dependencies from its lockfile and run its suite in its own directory:

```bash
cd packages/agentic-tools
npm ci
npm run test:unit
```

```text
> @prageethw/nlp-ms-agentic-tools@1.0.0 test:unit
> vitest run

 ✓ tests/unit/qdrant-base.test.ts (18 tests) 5ms
 ✓ tests/unit/write-guard.test.ts (10 tests) 17ms
 ✓ tests/unit/tools/execute-kubectl-utf8-chunks.test.ts (12 tests) 16ms
 ✓ tests/unit/tools/knowledge.test.ts (9 tests) 7ms
 ✓ tests/unit/vector-tools.test.ts (143 tests) 28ms
 ✓ tests/unit/tools.test.ts (88 tests) 9ms
 ✓ tests/unit/server.test.ts (9 tests) 30ms
 ✓ tests/unit/qdrant-operations.test.ts (85 tests) 254ms

 Test Files  8 passed (8)
      Tests  374 passed (374)
```

To run one file, give vitest its path from the same directory:

```bash
npx vitest run tests/unit/server.test.ts
```

```text
 ✓ tests/unit/server.test.ts (9 tests) 25ms

 Test Files  1 passed (1)
      Tests  9 passed (9)
```

For one server unit test file, run vitest from the repository root with the root config, for example `npx vitest run --config=vitest.unit.config.ts tests/unit/ci/plugin-unit-tests-step.test.ts`.

Vitest does not type-check, and neither the plugin's build (its `tsconfig.json` excludes `tests/`) nor the root `npm run typecheck:tests` (root `src/` and `tests/` only) reaches the plugin's tests. Type-check them, with the plugin's own strict compiler settings over its `src/` and `tests/` (`tsconfig.test.json`, no output written), from the same directory after `npm ci`:

```bash
npm run typecheck:tests
```

```text
> @prageethw/nlp-ms-agentic-tools@1.0.0 typecheck:tests
> tsc -p tsconfig.test.json

```

It prints nothing more and exits 0 when there are no errors. Unlike the root check, it has no baseline: any error fails it.

In CI, the `build` job runs both suites on every run of `.github/workflows/ci.yml` (a pull request to `main` or a push to `main` that changes a file outside its `paths-ignore` list; a plugin source, test or manifest file is never on that list): the "Run unit tests" step (the root `npm run test:unit`), then the "Run agentic-tools plugin unit tests" step (`npm ci --ignore-scripts` and `npm run test:unit` in `packages/agentic-tools`; the suite does not need dependency install scripts), then the "Type-check agentic-tools plugin tests" step (`npm run typecheck:tests` in `packages/agentic-tools`). The Docker images are not built in this job: the separate `images` job builds and uploads them, and the integration jobs wait for that job and not for `build` (GitHub issue #746). A failure of any of these steps fails the job. `tests/unit/ci/plugin-unit-tests-step.test.ts` fails if the plugin test step is removed, can be skipped, or can pass when its tests fail, and `tests/unit/ci/plugin-typecheck-tests-step.test.ts` does the same for the type-check step and fails if the plugin's `tsconfig.test.json` stops covering its tests or loosens its compiler settings.

## Changelog Fragments

This project uses [towncrier](https://github.com/twisted/towncrier) for release notes. When making changes, create a changelog fragment file to describe your contribution.

### Creating a Fragment

Create a file in `changelog.d/` with this naming pattern:

```
changelog.d/<issue-number>-<short-description>.<type>.md
```

**Examples**:
- `331-towncrier-release-notes.feature.md`
- `328-dashboard-http-api.feature.md`
- `456-fix-query-timeout.bugfix.md`

**Types**:
- `feature` - New features
- `bugfix` - Bug fixes
- `breaking` - Breaking changes
- `doc` - Documentation improvements
- `misc` - Other changes

### Fragment Content

Describe what the feature or fix IS (not "added X" diary-style). Use a title and description format. Length should match the complexity of the change.

When applicable, link to relevant documentation under `docs/` in this repo.

**Example** (`changelog.d/331-towncrier-release-notes.feature.md`):
```markdown
**Towncrier-based release notes system**

Contributors create changelog fragments that get combined into rich
release notes at release time, replacing the previous empty release notes.
```

### When to Create Fragments

- **PRD completions**: The `/prd-done` workflow creates fragments automatically
- **Bug fixes**: Create manually when fixing bugs
- **Other changes**: Create for any user-visible change

Fragments are combined into `CHANGELOG.md` when a release is created.

## Pull Request Process

### Before Submitting

- Ensure your code follows the project's coding standards
- Add or update tests for your changes
- Verify all tests pass: `npm test`
- Run the linter and the test type-check: `npm run lint` and `npm run typecheck:tests` (see [Lint and type-check](#lint-and-type-check))
- Update documentation as needed
- Keep pull requests focused on a single concern

### PR Description

Include in your pull request description:

- **What** - Summary of changes
- **Why** - Motivation and context
- **How** - Implementation approach
- **Testing** - How you tested the changes
- **Related Issues** - Link any related issues (e.g., "Fixes #123")

### Review Process

1. Automated checks will run on your PR
2. Maintainers will review your changes
3. Address any feedback or requested changes
4. Once approved, a maintainer will merge your PR

## Coding Standards

Follow the project's coding style enforced by `npm run lint`, which lints `src/`, `tests/` and the agentic-tools plugin package (`packages/agentic-tools/src` and `packages/agentic-tools/tests`). Test code is also type-checked, by `npm run typecheck:tests`.

### Lint and type-check

Run `npm ci` first, so that your local tool versions match `package-lock.json` (typescript-eslint 8.73.0 at the time of writing). A different install, such as an older shared `node_modules`, can report errors that CI does not, or the other way round.

| Command | Covers | Baseline of existing errors |
|---------|--------|-----------------------------|
| `npm run lint` | `src/`, `tests/`, `packages/agentic-tools/src` and `packages/agentic-tools/tests` | `eslint-suppressions.json`, counted per file and rule; it has entries for `tests/` only |
| `npm run typecheck:tests` | `src/` and `tests/`, through `tsconfig.test.json` | `typecheck-tests-baseline.json`, counted per file and TypeScript error code |
| `npm run build` | `src/` only | none |

The test code already had errors when these checks were added. A baseline records them, so a check fails only on errors beyond it:

- **New errors fail.** A file with more errors of a rule (or TypeScript error code) than its baseline records fails, and so does a file with no baseline entry. A new test file must not add lint or type errors. Copying or renaming a test file that has baselined errors does the same, because its errors count as new under the new path.
- **Fixing an error never fails.** Both checks pass when a count is below the baseline. The type-check also prints a note that the baseline can be lowered.
- **Line numbers are not recorded**, so editing code above a baselined error never fails a check.
- **`src/` and the plugin package have no baseline entries**, so an error in `src/` or in `packages/agentic-tools/` fails. The plugin is linted with the root `eslint.config.js` and needs neither a config nor an install of its own for it. Its own unit tests and test type-check (`npm run typecheck:tests` inside `packages/agentic-tools/`) are separate CI steps.
- **The build is unchanged.** `npm run build` and the `tsc` it runs still cover `src/` only, and the build's own lint (the `prebuild` script runs `lint:src`) covers `src/` only, so the tests and the plugin package are linted once, by `npm run lint`.

In CI, the `build` job runs `npm run lint`, then `npm run build`, then `npm run typecheck:tests`, in that order. A failure of either check fails the job.

CI does not run the integration tests for a pull request from a fork, because a fork pull request has no access to the repository secrets, and there is no manual workflow for it. Whether the `build` job gets through its checkout for a fork pull request is not established: the checkout clones the private `examples/knowledgebase/im` submodule with `SUBMODULE_TOKEN`, a secret that a fork pull request does not receive, and no fork pull request has run CI yet. To have a fork's change tested, a maintainer pushes the branch to this repository (so the normal CI run applies) or runs the integration runner locally.

A passing type-check:

```text
$ npm run typecheck:tests

> @prageethw/nlp-ms@1.0.0 typecheck:tests
> node scripts/check-test-types.js

Type-check of src/ and tests/: 107 error(s), none above the baseline typecheck-tests-baseline.json.
```

The type-check does not depend on a build: it gives the same result whether `dist/` exists or not, so there is no need to run `npm run build` before it or `npm run clean` after it.

A new test file that contains `export const probe: number = 'not a number';` fails it, naming the file, the error code, the count and the first line:

```text
Type errors above the baseline typecheck-tests-baseline.json:
  tests/unit/tmp-probe-types.test.ts: TS2322 has 1, baseline 0, first at line 1
Run `npx tsc -p tsconfig.test.json --pretty false` for the full messages.
Fix the new errors. Raising the baseline needs `npm run typecheck:tests:update -- --allow-increase`, a reviewer, and a ceiling edit in tests/unit/ci/static-check-baselines.test.ts.
```

A new test file that contains `export const probe = (value: any) => value;` fails `npm run lint` with a line like this under the file's path:

```text
  1:30  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any
```

#### Tighten a baseline when you fix errors

Fixing errors leaves the baselines loose. Lower them in the same change, so that a fixed error cannot later be replaced by a new one unnoticed:

```bash
npm run lint:tighten             # eslint src/ tests/ --prune-suppressions
npm run typecheck:tests:update   # rewrites typecheck-tests-baseline.json from the current errors
```

Commit the changed baseline file with your fix. Both commands only lower a baseline. `npm run typecheck:tests:update` refuses (it exits non-zero, lists the offenders and leaves the file unchanged) when a count would rise, when a file and error code would appear, or when the baseline file does not exist. With the scratch test file from above still in place, it prints:

```text
Refusing to raise the baseline typecheck-tests-baseline.json: these would rise or appear (file unchanged):
  tests/unit/tmp-probe-types.test.ts: TS2322 has 1, baseline 0, first at line 1
Run `npx tsc -p tsconfig.test.json --pretty false` for the full messages.
Fix the errors, or rerun with `--allow-increase` and edit the ceiling in tests/unit/ci/static-check-baselines.test.ts in the same change.
```

#### Raise a baseline on purpose

Raising a baseline is for a toolchain upgrade that changes the error counts, or for re-recording a renamed test file. It is not a way to absorb the errors of your own change; fix those instead.

```bash
npm run lint:baseline                           # eslint tests/ --suppress-all
npm run typecheck:tests:update -- --allow-increase
```

`npm run lint:baseline` records the current errors of `tests/`: it creates the suppressions file when it is absent, overwrites the counts of files that still have errors and never deletes an entry. `--allow-increase` lets the type baseline rise, and is the only way to create it.

> **Warning:** raising a baseline needs a reviewer, and an edit to the ceiling constants `LINT_ERROR_CEILING` and `TYPE_ERROR_CEILING` at the top of `tests/unit/ci/static-check-baselines.test.ts` in the same change. That unit test fails when a baseline records more errors in total than its ceiling, so the increase is visible in the review. Tightening a baseline needs no edit there.

To regenerate both baselines from scratch, for example after a toolchain upgrade, run this in a clean `npm ci` install: delete `eslint-suppressions.json` and `typecheck-tests-baseline.json`, then run `npm run lint:baseline`, then `npm run typecheck:tests:update -- --allow-increase`. The result should equal the committed files byte for byte until the toolchain changes.

## Commit Sign-off

All commits must be signed off to certify that you have the right to submit the code under the project's license.

Add the `-s` flag when committing:

```bash
git commit -s -m "Your commit message"
```

This adds a "Signed-off-by" line:

```
Signed-off-by: Your Name <your.email@example.com>
```

Learn more at [https://developercertificate.org/](https://developercertificate.org/)

## Communication

- **Issues** - Report bugs and request features via [GitHub Issues](https://github.com/prageethwarnak/nlp-ms/issues)
- **Discussions** - Ask questions in [GitHub Discussions](https://github.com/prageethwarnak/nlp-ms/discussions)

---

Thank you for contributing to nlp-ms!
