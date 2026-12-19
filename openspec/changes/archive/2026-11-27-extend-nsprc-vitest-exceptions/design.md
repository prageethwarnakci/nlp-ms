## Context

See `proposal.md` for the failure and the measurements (all taken 2026-11-26
on scratch copies under `./tmp`). The gate is `better-npm-audit audit --level
moderate` (`.github/workflows/ci.yml:638`), which reads `.nsprc` for accepted
advisories. An exception past its `expiry` stops applying (measured: exit 1
with every expiry set to 2026-11-01).

History of the five entries: the two older ones, GHSA-82fw-gwwq-j7x9 and
GHSA-866g-f22w-33x8, are described in the archived change
`openspec/changes/archive/2026-11-26-ci-audit-fix-2026-10/design.md:5-7`. That
change added the three vitest-chain entries (task 5.1 in its `tasks.md`) with
the same 2026-12-10 expiry "so the vitest upgrade is revisited once" (its
`design.md:72-73`), and its archive notes list all five as still open
(`tasks.md:45`).

What each remaining entry is, severities as the audit table printed them on
2026-11-26 and the fix as the `.nsprc` note states it (not re-verified today):

| Advisory | Package | Severity | Cleared by (per note) | Expiry now | Expiry after |
|----------|---------|----------|------------------------|------------|--------------|
| GHSA-5gmw-xhrv-c9v3 | `tinypool` | critical | vitest 4.1.12+ (`.nsprc:19`) | 2026-12-10 | 2027-01-15 |
| GHSA-85c8-ppgw-ccpr | `tinypool` | critical | vitest 4.1.12+ (`.nsprc:24`) | 2026-12-10 | 2027-01-15 |
| GHSA-qxg6-89mg-rqv8 | `@vitest/mocker` | moderate | vitest 4.1.12+ or 5.x (`.nsprc:14`) | 2026-12-10 | 2027-01-15 |
| GHSA-82fw-gwwq-j7x9 | `vitest`, `@vitest/mocker` | moderate | vitest 5.0.0 (`.nsprc:4`) | 2026-12-10 | 2027-02-10 |
| GHSA-866g-f22w-33x8 | `@ai-sdk/provider-utils` | low | `@ai-sdk/*` family bump (`.nsprc:9`) | 2026-12-10 | entry removed |

Versions (2026-11-26): installed vitest 3.2.6; `package.json:130` has
`"vitest": "^3.2.4"` and `:121` has `"@vitest/ui": "^3.2.4"`. `npm view`
dist-tags: V3 3.2.7, V4 4.1.12, latest 5.1.2. Node engines: vitest@4.1.12
`^20.0.0 || ^22.0.0 || >=24.0.0`; vitest@5.1.2 `^22.12.0 || ^24.0.0 ||
>=26.0.0`; this repo says `"node": ">=20.0.0"` (`package.json:95`). The Node
floor of vitest 5.0.0 itself was not looked up.

## Goals / Non-Goals

**Goals:**
- The `Security Analysis` job does not turn red on 2026-12-10 because of an
  expiry, and the `.nsprc` file lists only exceptions CI actually needs.
- Every kept exception has an expiry that leaves time for the change that
  clears it, and a note that says it was re-checked.

**Non-Goals:**
- The vitest upgrade itself (follow-on `upgrade-vitest-4`, not part of this
  change), and any later vitest 5.x move.
- Any `@ai-sdk` or `ai` change, including the `vercel-provider.ts` work the
  GHSA-866g note says a real fix needs.
- Any `engines`, Node version or CI change.
- Changing the audit level, `package.json` or `package-lock.json`.

## Decisions

**D1. Remove the GHSA-866g-f22w-33x8 entry.** On 2026-11-26 the audit table
lists it at severity low, and the audit exits 0 with that entry removed (and
everything else unchanged), so at CI's moderate level the entry excepts
nothing. *Alternatives:* keep it and extend the expiry, rejected because it
excepts nothing CI reports and its "Accepted as an interim condition" note
(`.nsprc:9`) would keep describing a problem CI does not see; let it lapse on
2026-12-10, rejected because it leaves an entry in the file that CI does not
need until then. What is not concluded:
the October note says bumping the whole `@ai-sdk/*` family breaks the
tool-call loop in `src/core/providers/vercel-provider.ts` (`.nsprc:9`); that
finding is not re-run here, and the advisory itself stays unfixed. I do not
know whether it was rated moderate when the entry was added in October, so the
removal says nothing about that. If its severity is raised to moderate or
above later, the audit fails again and an exception can be re-added.

**D2. Extend GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr and GHSA-qxg6-89mg-rqv8
from 2026-12-10 to 2027-01-15.** All three are cleared by vitest 4.1.12 or
later, which is the follow-on `upgrade-vitest-4` (proposed after this change,
not part of it). 2027-01-15 is 36 days past the current expiry and 50 days
from 2026-11-26: long enough that a migration that slips does not turn CI red
on 2026-12-10, short enough to keep the pressure on. *Alternatives:* extend
all four remaining entries to one later date, rejected because the three that
a vitest 4.1.12 bump clears would then have no earlier deadline; do the vitest
upgrade now with no extension, rejected because it leaves 14 days to the
2026-12-10 cliff for a major bump of the whole suite, validated only by CI
runs of about 20 minutes each (figure given for this change, not re-measured);
do nothing, rejected because CI then fails from 2026-12-10 on every PR
(measured, see `proposal.md`). Known and not decided here: vitest@4.1.12's
engines exclude Node 21 and 23 while `package.json:95` is `>=20.0.0`; the
upgrade change checks whether that matters.

**D3. Extend GHSA-82fw-gwwq-j7x9 to 2027-02-10.** Per its note it is cleared
only by vitest 5.0.0 (`.nsprc:4`). The Node floor of vitest@5.1.2 (`^22.12.0
|| ^24.0.0 || >=26.0.0`) is above `package.json:95`, so moving there needs its
own decision about `engines` and docs, and about any CI or Docker Node
version. CI's setup-node steps use `24.x` (`.github/workflows/ci.yml:54`,
`:360`, `:628`), which is inside that range; other workflows, the Dockerfile
and developers' local Node were not checked. That decision belongs in a later,
separate change. 2027-02-10 is 26 days after the D2 date and 76 days from
2026-11-26. *Alternatives:* give it the D2 date, rejected because it would
force the vitest 5.x and Node-floor decision into `upgrade-vitest-4` or turn
CI red on 2027-01-15; leave it at 2026-12-10, rejected because clearing it
needs the separate vitest 5.x decision above, which is a later change.

**D4. Notes: keep the original text, append one dated sentence.** Each kept
entry keeps its `notes` string as is and gets a final sentence that starts
"Re-checked 2026-11-26:", says the audit still reports the advisory, and gives
the new expiry. `"active"` stays `true` and the file must stay valid JSON. The
exact sentences are in `tasks.md` 2.3. *Alternative:* rewrite the notes,
rejected because the original text is the record of why each exception exists
(the verification and the breakage findings) and rewriting it loses that for
no gain.

## Risks / Trade-offs

- [Extending fixes nothing: the three critical and moderate packages stay
  installed as devDependencies] -> Exposure is unchanged: the notes say they
  are dev-only and never shipped in the Docker image, and the verification
  task re-checks `npm ls tinypool @vitest/mocker vitest --omit=dev --all`
  (run as `--package-lock-only`, see `tasks.md` 3.3).
- [The follow-on slips past 2027-01-15 and CI hits the same cliff] -> The date
  is visible in `.nsprc` and in the audit output, and a task in this change
  lists opening `upgrade-vitest-4` before 2027-01-15. The date is earlier than
  the vitest 5 one on purpose.
- [A new advisory appears in the vitest chain that no entry covers] -> The
  audit fails and prints it, exactly as it does today for any new advisory;
  re-run the audit immediately before pushing, because the result at push time
  is what counts.
- [Removing GHSA-866g is read as "fixed"] -> D1 and the changelog fragment say
  the advisory is unfixed and why the entry is not needed; if its severity
  reaches moderate the audit fails again and the entry can be re-added.
- [`.nsprc` is edited by hand and breaks as JSON] -> The verification task
  parses it with Node and requires exactly four entries.

## Migration Plan

No data migration and no deploy step: the change is `.nsprc` plus a changelog
fragment, read by the CI audit step (`.github/workflows/ci.yml:638`). Rollback
is reverting the commit, which restores the 2026-12-10 expiries (CI then fails
after that date) and the GHSA-866g-f22w-33x8 entry.

## Open Questions

- Should the follow-on target vitest 4.1.12 first (this design's assumption,
  see D2) or go straight to 5.x together with an `engines` change? It is
  decided in `upgrade-vitest-4`. Either answer leaves this change valid: the
  entries a finished upgrade clears are deleted, and the rest keep their dates.
