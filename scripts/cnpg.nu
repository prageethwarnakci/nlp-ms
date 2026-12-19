#!/usr/bin/env nu

# Installs Cloud-Native PostgreSQL (CNPG) operator
def "main apply cnpg" [] {

     print $"\nInstalling (ansi yellow_bold)Cloud-Native PostgreSQL \(CNPG\)(ansi reset)...\n"

    # --version "0.30.0" is chart cloudnative-pg 0.30.0 (appVersion 1.31.0), the
    # newest in the repository and the one the dev cluster already ran on
    # 2026-12-13 (`helm show chart` and `helm search repo --versions`) -- not an
    # upgrade, just freezing the version. Unpinned, every run takes whichever
    # chart CNPG released last, and the operator's default Postgres image (the
    # audit Postgres uses it while postgres.imageName is empty) changes with it.
    # Keep the three installs (this script, scripts/deploy-dev-complete.sh and
    # tests/integration/infrastructure/run-integration-tests.sh) on one
    # version; bump them together as docs/dev/dev-environment.md says. Quoted so
    # it reads as the string it is, as scripts/kubernetes.nu quotes its version.
    (
        helm upgrade --install cnpg cloudnative-pg
            --repo https://cloudnative-pg.github.io/charts
            --version "0.30.0"
            --namespace cnpg-system --create-namespace --wait
    )

}
