## CI Disk Pressure Fix

The `integration-test` job's heavier matrix legs (`version`, `audit-trail-e2e`, `intent-resolution`, `intent-edge-cases` — the only ones that don't skip Prometheus/Kyverno/CNPG) started failing repo-wide with `DiskPressure`/pod eviction during cluster bring-up, unrelated to any code change. Added a disk-reclaim step at the start of the job that removes preinstalled toolchains this repo never uses (Android SDK, .NET, GHC/Haskell, CodeQL, etc.) from the `ubuntu-latest` runner before anything else runs.
