#!/usr/bin/env nu

# A chart version such as "3.10.0" as one number, so that versions compare part by part.
def kyverno-chart-number [version: string] {
    let parts = ($version | split row "-" | first | split row "." | each {|part| $part | into int })
    ($parts.0 * 1_000_000) + ($parts.1 * 1_000) + $parts.2
}

# Installs Kyverno policy engine for Kubernetes
def "main apply kyverno" [] {

    helm repo add kyverno https://kyverno.github.io/kyverno

    helm repo update

    # --version "3.10.0" (Kyverno v1.20.0) is the chart the integration runner installs
    # (tests/integration/infrastructure/run-integration-tests.sh). It is the first release whose
    # documentation lists Kubernetes 1.36, which Kind creates here (GitHub #608). The pin is exact
    # because a new chart can refuse what `./nlp.nu setup` applies next.
    #
    # Kyverno 1.20 does not enforce kyverno.io policies. Over a release that still holds one, the
    # chart refuses the upgrade, and the installed release keeps enforcing it. Leave that refusal
    # on: delete or migrate the policy, then run this again (docs/dev/dev-environment.md).
    #
    # An installed release that is newer is never moved back: a downgrade changes which policy
    # APIs the cluster serves.
    let installed = (
        helm list --namespace kyverno --filter "^kyverno$" --output json
            | from json
            | default []
            | get --optional 0.chart
            | default ""
            | str replace "kyverno-" ""
    )

    if ($installed | is-not-empty) and (kyverno-chart-number $installed) > (kyverno-chart-number "3.10.0") {
        error make --unspanned {
            msg: $"Kyverno chart ($installed) is already installed and this script installs 3.10.0: it was left as it is, not downgraded. Use a new cluster, or remove that release first."
        }
    }

    (
        helm upgrade --install kyverno kyverno/kyverno
            --version "3.10.0"
            --namespace kyverno --create-namespace
            --wait
    )

}
