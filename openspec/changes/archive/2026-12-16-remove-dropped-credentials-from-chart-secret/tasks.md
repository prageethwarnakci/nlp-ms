## 1. Tests first

- [x] 1.1 Helm unit test: the Secret is `data` with the supplied values, and no `stringData` (RED on main)
- [x] 1.2 Cluster test: upgrade, rollback, first upgrade from `stringData`, rollback to it (RED on main)

## 2. Implementation

- [x] 2.1 Render `data` with `toString | b64enc` in `charts/templates/secret.yaml`
- [x] 2.2 Note in `charts/values.yaml`

## 3. Verification on a cluster

- [x] 3.1 Reproduce the defect with a running server, before and after a restart, on Helm 3.20.2 and Helm 4.2.0
- [x] 3.2 Upgrade, rollback and hand-edit transitions on both (design.md, "Measured behaviour")

## 4. Documentation

- [x] 4.1 Deployment guide: removing or changing a credential, with commands that were run
- [x] 4.2 Changelog fragment

## After GitHub #619 (PR #650) merged

- [x] Write the two plugin token keys under `data` too (git merged them there unencoded, without a conflict); unit and cluster tests red first
- [x] Correct the statements #619 wrote about keys staying in the Secret (guide, `SECURITY.md`, troubleshooting, its changelog entry, the analysis note)
