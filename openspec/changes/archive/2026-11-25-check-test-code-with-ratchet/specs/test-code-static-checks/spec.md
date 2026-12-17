## Purpose
Defines how the repository's test code is linted and type-checked in CI: errors that already exist are recorded in a baseline, errors beyond the baseline fail the check, and a baseline can be tightened but not silently loosened.

## ADDED Requirements

### Requirement: New lint errors in test code fail the lint check
`npm run lint` SHALL lint `src/` and `tests/` with the repository's existing ESLint configuration and rules, SHALL fail when any file has more errors of a rule than the committed baseline records for that file, and SHALL NOT fail because of errors that the baseline records. `src/` SHALL have no baseline entries, so an error in `src/` fails as it does today.

#### Scenario: A new test file with a forbidden `any`
- **WHEN** a new test file under `tests/` contains a use of `any` that `@typescript-eslint/no-explicit-any` reports
- **THEN** `npm run lint` exits non-zero and reports that file

#### Scenario: The existing test files
- **WHEN** `npm run lint` runs on the repository after the baseline is committed and no test file has changed
- **THEN** it exits zero

#### Scenario: A baselined file gains an error of a baselined rule
- **WHEN** a test file that the baseline records with three `no-explicit-any` errors gets a fourth
- **THEN** `npm run lint` exits non-zero and reports that file's errors of that rule

#### Scenario: An error is fixed
- **WHEN** a test file with baselined errors has one of them fixed and the baseline is not updated
- **THEN** `npm run lint` still exits zero, and a documented command lowers the baseline to match

#### Scenario: An error in `src/`
- **WHEN** a file under `src/` has a lint error
- **THEN** `npm run lint` exits non-zero, because the baseline has no entry for it

### Requirement: New type errors in test code fail the type-check
`npm run typecheck:tests` SHALL type-check `src/` and `tests/` with the repository's TypeScript settings and compare the errors, counted per file and per TypeScript error code and without regard to line numbers, with a committed baseline. It SHALL fail when any file and error-code pair has more errors than the baseline records, or is not in the baseline, and SHALL NOT fail because of errors that the baseline records. The configuration it uses SHALL include every `.ts` file under `tests/`, test files and helpers alike, and no file outside `src/` and `tests/`. It SHALL fail, not pass, when the type-check cannot run, when `tsc` reports an error that belongs to no file, or when the baseline cannot be read.

#### Scenario: The configuration includes every test file
- **WHEN** the resolved type-check configuration is listed
- **THEN** it contains every `.ts` file under `tests/` that exists on disk, including every `*.test.ts` file, and no file outside `src/` and `tests/`

#### Scenario: A new type error in a new test file
- **WHEN** a new test file contains a type error
- **THEN** `npm run typecheck:tests` exits non-zero and names the file and the error code

#### Scenario: One more error of a baselined code in a baselined file
- **WHEN** a file the baseline records with two `TS2345` errors gets a third
- **THEN** `npm run typecheck:tests` exits non-zero

#### Scenario: Lines move
- **WHEN** a baselined error moves to another line of the same file
- **THEN** `npm run typecheck:tests` exits zero

#### Scenario: Fewer errors than the baseline
- **WHEN** a file has fewer errors of a code than the baseline records
- **THEN** `npm run typecheck:tests` exits zero and prints that the baseline can be lowered with the documented command

#### Scenario: The type-check cannot run
- **WHEN** `tsc` exits non-zero without reporting any error that belongs to a file, or the baseline file is missing or malformed
- **THEN** `npm run typecheck:tests` exits non-zero

#### Scenario: Updating the baseline cannot silently raise it
- **WHEN** the documented update command is run and a file would end with more errors of a code than the baseline records
- **THEN** the command refuses and exits non-zero unless an explicit override flag is given

#### Scenario: The baseline file is missing
- **WHEN** the type-check runs without its baseline file, or the update command runs without it and without the override flag
- **THEN** the command exits non-zero, and with the override flag the update command creates the file

### Requirement: The baselines have a visible ceiling
A unit test SHALL fail when either committed baseline records more errors in total than a ceiling constant in that test, and each ceiling SHALL start at the total its baseline had when it was created (807 lint errors and 110 type errors when measured on main `3be37ac5`), so that raising a baseline requires a visible change to a test constant as well as to the baseline file.

#### Scenario: A regenerated baseline absorbs new errors
- **WHEN** a baseline is regenerated so that its total exceeds the ceiling
- **THEN** the unit test fails until the ceiling is edited in the same change

#### Scenario: A baseline is tightened
- **WHEN** a baseline's total drops below the ceiling
- **THEN** the unit test passes

### Requirement: The baselines are generated with the lockfile's tool versions
The committed baselines SHALL be reproducible by a documented procedure: in a clean `npm ci` install of the commit that contains them, with no `dist/` directory, deleting both baseline files and running the documented generation commands SHALL produce files that equal the committed ones byte for byte.

#### Scenario: Regeneration in a clean install
- **WHEN** both baseline files are deleted after `npm ci` on the merged commit and the documented generation commands are run
- **THEN** the regenerated files equal the committed files byte for byte

### Requirement: Both checks run on every code change in CI and in the manual fork-PR workflow
The `build` job of the CI workflow SHALL run the lint check (now covering `tests/`) and the type-check, and the manual fork-PR workflow (`test-fork-pr.yml`, run by a maintainer on a pull request from a fork) SHALL run both in the same order, and a failure of either SHALL fail the job. Both SHALL run on a PR that changes only files under `tests/`. The build step's own lint (`prebuild`) SHALL stay on `src/`, so that the tests are linted once and a build does not depend on the lint state of `tests/`.

#### Scenario: A PR that changes only a test file
- **WHEN** a PR changes only a file under `tests/` and adds a lint error
- **THEN** the CI `build` job fails at the lint step

#### Scenario: A pull request from a fork run through the manual workflow
- **WHEN** a maintainer runs the manual fork-PR workflow on a pull request that adds a type error to a test file
- **THEN** the workflow fails at the type-check step

#### Scenario: The build does not lint the tests a second time
- **WHEN** `npm run build` runs
- **THEN** its `prebuild` lint covers `src/` only

### Requirement: The documentation states what each check covers and how to tighten it
The contributor documentation SHALL state that `npm run lint` covers `src/` and `tests/` with a baseline, that `npm run typecheck:tests` type-checks `src/` and `tests/` with a baseline, that `npm run build` and `tsc` for the build still cover `src/` only and that the build's own lint covers `src/` only, and the command that tightens each baseline.

#### Scenario: A contributor looks up the commands
- **WHEN** a contributor reads the contributor guide
- **THEN** it names both checks, what each covers, and the two baseline-tightening commands
