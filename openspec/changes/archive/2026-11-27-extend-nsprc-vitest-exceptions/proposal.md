## Why

`.nsprc` has five accepted-advisory entries and every one carries
`"expiry": "2026-12-10"` (`.nsprc:5`, `:10`, `:15`, `:20`, `:25`); each note
ends "Revisit before this expiry." The `Security Analysis` job
(`.github/workflows/ci.yml:610`) runs
`npx --no-install better-npm-audit audit --level moderate`
(`.github/workflows/ci.yml:638`). Measured 2026-11-26 on scratch copies of
`package.json`, `package-lock.json` and `.nsprc` under `./tmp`, never on the
repo files:

- Current `main` with the current `.nsprc`: exit 0 ("All good!"), the five
  exceptions shown active until Thu, 10 Dec 2026, and no advisory outside the
  five reported (saved output: `tmp/audit-now.txt`, git-ignored).
- The same with every expiry set to 2026-11-01: exit 1. So an expired
  exception makes the job fail, and without any action it fails on every PR
  from 2026-12-10 on, whatever the PR touches. That is the failing state this
  change prevents. (The audit prints the expiry as `Thu, 10 Dec 2026
  00:00:00 GMT`; how it treats that exact instant was not measured.)
- The same with only the GHSA-866g-f22w-33x8 entry removed: exit 0. The audit
  table lists that advisory (`@ai-sdk/provider-utils`) at severity low, below
  the moderate threshold, so CI does not need that exception.

The four other entries are all in the vitest chain, which is devDependency
only according to their notes (`.nsprc:4`, `:14`, `:19`, `:24`):
GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr (`tinypool`, critical),
GHSA-qxg6-89mg-rqv8 (`@vitest/mocker`, moderate) and GHSA-82fw-gwwq-j7x9
(`vitest` and `@vitest/mocker`, moderate). Installed `vitest` is 3.2.6 and
`package.json:130` and `:121` have `"vitest": "^3.2.4"` and
`"@vitest/ui": "^3.2.4"`. The notes say the first three need vitest 4.1.12 or
later ("vitest 4.1.12 no longer depends on tinypool") and the fourth needs
vitest 5.0.0. `npm view` on 2026-11-26 gives dist-tags V3 3.2.7, V4 4.1.12 and
latest 5.1.2. Both fixes are major bumps across the whole unit and integration
suite and are not part of this change.

## What Changes

- Remove the GHSA-866g-f22w-33x8 entry from `.nsprc` (`.nsprc:7-11`).
- Extend the expiry of GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr and
  GHSA-qxg6-89mg-rqv8 from `2026-12-10` to `2027-01-15`.
- Extend the expiry of GHSA-82fw-gwwq-j7x9 from `2026-12-10` to `2027-02-10`.
- Keep each kept entry's original `notes` text and append one dated sentence
  that starts "Re-checked 2026-11-26:". `"active"` stays `true`.
- Add changelog fragment `changelog.d/extend-nsprc-vitest-exceptions.misc.md`.
- Not changed: vitest or any other dependency, anything under `@ai-sdk`,
  `engines`, Node versions, CI, the audit level, `package.json` and the
  lockfile. The vitest upgrade is a follow-on change, to be named
  `upgrade-vitest-4` and proposed after this one.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
(none: dependency-audit housekeeping with no spec-level behavior change, so
the change sets `skip_specs: true` in `.openspec.yaml`, as the archived
`ci-audit-fix-2026-10` did. No capability spec in `openspec/specs/` covers
`.nsprc` or the audit: `ls openspec/specs | grep -iE
'audit|nsprc|security|depend'` printed nothing on 2026-11-26.)

## Impact

- `.nsprc`: one entry removed, four entries get a later expiry and one added
  sentence in their notes.
- `changelog.d/extend-nsprc-vitest-exceptions.misc.md`: new fragment.
- CI: the `Security Analysis` job keeps exiting 0 after 2026-12-10, as long as
  no advisory outside the four kept entries appears (the audit would fail and
  list it, as it does for any new advisory).
- No runtime code, dependency or image change, so no exposure change: the four
  packages stay installed as devDependencies exactly as today.
- Other mentions of these advisory ids, of `2026-12-10` or of `.nsprc` (grep
  on 2026-11-26, outside `.nsprc` itself): older changelog fragments under
  `changelog.d/`, `docs/CHANGELOG.md:274` and archived OpenSpec changes.
  `CLAUDE.md` and `docs/troubleshooting.md` have none. The ones found record
  what earlier changes did at the time and are not edited here.
