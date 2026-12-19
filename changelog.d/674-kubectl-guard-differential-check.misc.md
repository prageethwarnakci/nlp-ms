## A Check of the kubectl Guard Against a Real kubectl (#674)

The guard of the plugin's kubectl tools reads arguments the way one pinned kubectl reads them, and nothing re-checked that when the pin changed. `node scripts/kubectl-guard-differential.js --kubectl <path>` now does: it fails when the guard allows an argument list that kubectl reads as `exec`, `port-forward`, `proxy` or `cp`, or when an allowed flag takes a value in one and not in the other. The Renovate pull request for that kubectl asks for the run. The tools behave as before.
