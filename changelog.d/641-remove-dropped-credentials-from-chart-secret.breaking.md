A credential that you take out of the Helm values now leaves the Secret the chart owns on `helm upgrade` or `helm rollback` (GitHub issue #641). The chart wrote that Secret with `stringData`, so Helm never removed a key: a credential revoked and removed from the values stayed in the cluster, and the server received it again after a restart. The chart now writes `data`. The key names and the values the pods read are unchanged.

**Keys already left behind are not removed, and neither is a credential you drop in the same upgrade that brings this change.** (An upgrade that leaves no credential at all still deletes the whole Secret, keys added by hand included, as it did before.) After upgrading, list the keys of the Secret, remove by hand the ones your values no longer supply, and restart the server. The commands are under "Removing or changing a credential" in `docs/ai-engine/setup/deployment.md`.

You also need to act if:

- an upgrade command of yours omits a credential that an earlier one supplied, while it supplies another. If the first upgrade with this chart supplied it, a later one that omits it removes the key. Pass every credential on every upgrade, or use `--reuse-values`.
- you remove `secrets.auth.token`. The server then accepts requests **without a token** after its next restart, as a fresh install without that value does. Before, the old token stayed in force.
- your release was installed with Helm 4 (server-side apply) and you edit a key of the chart's Secret by hand. The next `helm upgrade` now fails with a field conflict instead of silently overwriting the edit; `--force-conflicts` overwrites it.
