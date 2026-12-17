## Context

See proposal.md for the problem and the three sites. What shapes the approach:

- The three calls are written in two languages. `scripts/deploy-dev-complete.sh:510` and `tests/integration/infrastructure/run-integration-tests.sh:1738` are bash with `\` continuations. `scripts/cnpg.nu:9` is a nushell external call inside parentheses, one argument per line and no continuation characters. The integration runner passes no `--wait` (it waits later, with `kubectl wait`), the other two do.
- Helm's `--version` takes "a specific tag (e.g. 1.1.1)" or "a valid range (e.g. ^2.0.0)", and uses the latest version when it is absent (<https://helm.sh/docs/helm/helm_install/>). So the flag must carry an exact version, or it pins nothing.
- The integration runner already pins Kyverno, Prometheus and the Prometheus MCP server with a literal `--version` and a dated comment saying what the number was taken from (`run-integration-tests.sh:1766-1775`, `:2011-2020`, `:2037`). That is the convention in this repository.
- Verified on 2026-12-13 against the chart repository: `helm show chart cloudnative-pg --repo https://cloudnative-pg.github.io/charts --version 0.30.0` gives `version: 0.30.0`, `appVersion: 1.31.0`, `kubeVersion: '>=1.29.0-0'`; `helm search repo --versions` lists 0.30.0 (1.31.0) as the newest, then 0.29.2 (1.30.2), 0.29.1 (1.30.1) and 0.29.0 (1.30.0). The dev cluster already runs `cloudnative-pg-0.30.0`.
- Nushell passes a bare `0.30.0` to an external command as the string `0.30.0` (checked with `nu` 0.112.2 inside a multi-line call like the one in `cnpg.nu`). `scripts/kubernetes.nu:390` quotes its version (`--version "1.30"`).

## Goals / Non-Goals

**Goals:**
- The three sites install the same exact chart version, and a test fails when one of them does not.
- Bumping the version is one deliberate commit, with the steps written down.

**Non-Goals:**
- No change to the Helm release name, namespace or repository, so the install never creates a second operator.
- Not pinning the Postgres image (`postgres.imageName` stays empty): the pinned operator fixes the default image, and an override is still the way to choose another.
- Not pinning the other charts the `scripts/*.nu` files install, and not adding a check that the pin is not stale (see Risks).

## Decisions

**D1. A literal `--version` at each site, and a test that the three agree; not one shared file.** The three sites run in bash, in nushell and in CI's bash, and each would read a shared file its own way (`$(< file)`, `open --raw | str trim`, a `cat`), which is more mechanism than a number that changes a few times a year needs. A literal at the site is what the runner does for its other charts and reads at a glance in the diff. The test closes the weakness of three copies. Alternatives: one file read by all three (rejected as above); a variable in `devbox.json` or `Chart.yaml` (neither is read by the integration runner, and `Chart.yaml` describes this repository's chart, not a tool it needs).

**D2. The value is `0.30.0`, the comment says where it came from.** Each site gets a short comment in the style of `run-integration-tests.sh:1766-1773`: `--version 0.30.0` is chart `cloudnative-pg` 0.30.0, appVersion 1.31.0, the newest in the repository and the one the dev cluster already ran on 2026-12-13 (`helm show chart`, `helm search repo --versions`); it freezes the version and upgrades nothing; and a bump goes through `docs/dev/dev-environment.md`.

**D3. Exact `MAJOR.MINOR.PATCH` only.** The test accepts `--version 0.30.0`, `--version "0.30.0"` and `--version=0.30.0`, and refuses a missing flag, a range or a word (`^0.30`, `~0.30.0`, `>=0.30`, `0.30.x`, `0.x`, `*`, `latest`), a pre-release suffix and two sites that disagree. The nushell site quotes the string, as `kubernetes.nu` does, so a reader does not take it for a number.

**D4. The test finds the call, then reads the flag inside it.** For each file it locates `helm upgrade --install cnpg` and takes the call's own lines: in bash, from that line to the first line that does not end in `\`; in nushell, from that line to the closing `)`. It reads `--version` only inside that span, so a later `--version` of another command (the runner pins Kyverno a few lines below) is never mistaken for the operator's. The extraction is a small function in the test file, tested on fixture strings (a bash call, a nushell call, and the failure shapes of D3), so the test is known to fail when it should. A file with no such call, or two of them, fails: a moved or duplicated install must not pass by silence.

**D5. Docs.** `docs/dev/dev-environment.md` gets a section: the three sites, why the version is pinned, how to bump it (`helm search repo ... --versions` for the newest, `helm show chart ... --version` for what it contains, change all three, run `tests/unit/scripts/cnpg-operator-pin.test.ts`), that a bump can change the operator's default Postgres image and its size, and that `postgres.imageName` overrides it. The commands and their output shown are real, run when the section is written.

## Risks / Trade-offs

- [The pin goes stale, and a future Postgres major arrives that the pinned operator's default image predates (the class of problem of 2026-07-18)] → The bump steps are written down and `postgres.imageName` overrides the image meanwhile. A stale pin is not detected: no check compares it to the newest chart, and none is added here, because that would make CI depend on an external repository. The 2026-07-18 case shows what it looks like, a cluster stuck and never recreated ("Primary instance is being restarted without a switchover", `deploy-dev-complete.sh:496-502`), so the docs name that symptom next to the bump steps.
- [A cluster whose operator is newer than the pin is moved back by the next run of these scripts] → Today none can be, because 0.30.0 is the newest chart. After a future bump a dev cluster that was installed before it is upgraded, not downgraded. Whether Helm moves the operator's CRDs along with a chart version change was not checked here; a bump must read the chart's release notes for CRD changes, and the docs say so.
- [The pinned chart version is removed from the repository] → `helm` fails with a chart-not-found error, loudly, and the fix is a bump.
- [The test reads script text, so a reformatted call could confuse it] → The extraction fails closed: no call found, two calls, or no `--version` inside the call is a failure with the file and line.

## Migration Plan

Nothing to migrate. A cluster that already runs 0.30.0 sees a no-change `helm upgrade`. To roll back, revert the commit. Verify without a cluster: `helm show chart` and `helm template cnpg cloudnative-pg --repo https://cloudnative-pg.github.io/charts --version 0.30.0 --namespace cnpg-system` accept the arguments in the form the scripts use, `bash -n` passes on the two bash files, and `nu` parses `scripts/cnpg.nu`.
