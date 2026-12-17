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

    # --version "3.8.2" (Kyverno v1.18.2) is the chart the integration runner installs
    # (tests/integration/infrastructure/run-integration-tests.sh). Unpinned, every run took the
    # newest chart, and Kyverno 1.20 (chart 3.10.0) refuses the kyverno.io/v1 ClusterPolicy files
    # of examples/policies, which stopped `./nlp.nu setup` before nlp-ms was installed. Migrate
    # those policies before raising this to 3.10.0 or later.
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

    if ($installed | is-not-empty) and (kyverno-chart-number $installed) > (kyverno-chart-number "3.8.2") {
        error make --unspanned {
            msg: $"Kyverno chart ($installed) is already installed and this script installs 3.8.2: it was left as it is, not downgraded. Use a new cluster, or remove that release first."
        }
    }

    (
        helm upgrade --install kyverno kyverno/kyverno
            --version "3.8.2"
            --namespace kyverno --create-namespace
            --wait
    )

}
