#!/usr/bin/env nu

# common.nu comes first: the scripts after it call its helpers (dotenv-set, check-aws-credential, save-private).
# Nushell binds a command name when it parses the call, so a helper that a later `source` defines is
# not seen: the call parses, then fails when it runs with "Command `dotenv-set` not found".
source scripts/common.nu
source scripts/kubernetes.nu
source scripts/crossplane.nu
source scripts/ingress.nu
source scripts/mcp.nu
source scripts/anthropic.nu
source scripts/openai.nu
source scripts/github.nu
source scripts/kyverno.nu
source scripts/atlas.nu
source scripts/jaeger.nu
source scripts/nlp-ms.nu
source scripts/cnpg.nu
source scripts/grafana-stack.nu
source scripts/stubs.nu

def main [] {}

def "main setup" [
    --stack-version: string = "0.44.0",
    --kyverno-enabled = true,
    --atlas-enabled = true,
    --crossplane-enabled = true,
    --crossplane-provider = none,    # Which provider to use. Available options are `none`, `google`, `aws`, and `azure`
    --crossplane-db-config = false,  # Whether to apply DOT SQL Crossplane Configuration
    --jaeger-enabled = false,
    --grafana-enabled = false,
    # Chart renders a CNPG `Cluster` CRD for the audit-trail Postgres
    # whenever postgres.enabled=true (chart default since PRD #40), so the
    # operator that owns that CRD must exist before `main apply nlp-ms`
    # runs — defaults true to match. Was previously false and applied
    # *after* nlp-ms, which always failed with "no matches for kind
    # Cluster in version postgresql.cnpg.io/v1: ensure CRDs are installed
    # first" unless a caller both overrode the default AND happened to
    # have CNPG already installed from a prior run.
    --cnpg-enabled = true,
    --kubernetes-provider = "kind",
    --build-local = true             # Build the nlp-ms image from local source and deploy it (set false to use the published image)
] {

    rm --force .env

    # Build the local image before creating the cluster so the cluster can load it.
    # The Dockerfile installs the npm package, so it must be built and packed first.
    if $build_local {
        print $"(ansi yellow_bold)Building local nlp-ms image...(ansi reset)"
        rm --force prageethw-nlp-ms-*.tgz
        # A fresh checkout has no node_modules, and the build lints and compiles with them.
        npm ci
        npm run build
        npm pack
        docker build --file Dockerfile --tag nlp-ms-dev-local:latest .

        # The agentic-tools plugin (PRD #343) is a separate image from
        # ghcr.io/prageethwarnak/nlp-ms-agentic-tools, which is a private package.
        # Without this, `main apply nlp-ms` falls back to pulling it from
        # GHCR with no imagePullSecret configured, so the pod sits in
        # ImagePullBackOff (401 Unauthorized) until helm's --wait times out
        # with "context deadline exceeded". Build+load it locally instead,
        # matching the nlp-ms-dev-local pattern above.
        #
        # packages/agentic-tools/Dockerfile does not build anything itself —
        # its header comment says dist/ and node_modules/ are "created by
        # the CI workflow on native amd64" and just COPY'd in. Mirror CI's
        # own pre-build step (.github/workflows/ci.yml) here, or `docker
        # build` fails on every fresh checkout/cluster with "COPY
        # node_modules/ ./node_modules/": not found — confirmed 2026-09-09,
        # this step was previously missing and `main setup` could never
        # succeed on a clean checkout.
        print $"(ansi yellow_bold)Building local agentic-tools image...(ansi reset)"
        rm --force --recursive packages/agentic-tools/dist packages/agentic-tools/node_modules
        do {
            cd packages/agentic-tools
            npm ci
            npm run build
            npm prune --omit=dev
        }
        docker build --file packages/agentic-tools/Dockerfile --tag nlp-ms-agentic-dev-tools-local:latest packages/agentic-tools
    }

    # let provider = main get provider --providers ["azure" "google"]

    let anthropic_data = main get anthropic
    let openai_data = main get openai
    let github_data = main get github

    main create kubernetes $kubernetes_provider --name nlp-ms-dev

    # Load the locally built images into the kind cluster. Named "nlp-ms-dev"
    # (not "nlp-ms" — that name is reserved for a future prod cluster).
    if $build_local {
        print $"(ansi yellow_bold)Loading local images into the kind cluster...(ansi reset)"
        kind load docker-image nlp-ms-dev-local:latest --name nlp-ms-dev
        kind load docker-image nlp-ms-agentic-dev-tools-local:latest --name nlp-ms-dev
    }

    cp kubeconfig-nlp-ms-dev.yaml kubeconfig.yaml

    if $cnpg_enabled { main apply cnpg }

    main apply ingress nginx --provider kind

    if $grafana_enabled {
        main apply grafana-stack nginx 127.0.0.1.nip.io
    }

    if $crossplane_enabled {(
        main apply crossplane --app-config true --db-config true
            --provider $crossplane_provider
    )}

    kubectl create namespace a-team

    kubectl create namespace b-team

    if $kyverno_enabled {

        main apply kyverno

        kubectl apply --filename examples/policies
    }

    if $atlas_enabled {
        main apply atlas
    }

    if $jaeger_enabled {
        main apply jaeger "nginx" "jaeger.127.0.0.1.nip.io"
    }

    if $build_local {
        (
            main apply nlp-ms
                --anthropic-api-key $anthropic_data.token
                --openai-api-key $openai_data.token
                --enable-tracing true
                --stack-version $stack_version
                --image-repository "nlp-ms-dev-local"
                --image-tag "latest"
                --image-pull-policy "Never"
                --agentic-tools-image-repository "nlp-ms-agentic-dev-tools-local"
                --agentic-tools-image-tag "latest"
                --agentic-tools-image-pull-policy "Never"
        )
    } else {
        (
            main apply nlp-ms
                --anthropic-api-key $anthropic_data.token
                --openai-api-key $openai_data.token
                --enable-tracing true
                --stack-version $stack_version
        )
    }

    main print source

}

def "main destroy" [
    --qdrant-run = true,
] {

    main destroy kubernetes kind --name nlp-ms-dev

    # `kind delete cluster` always exits 0 even for a name that doesn't
    # exist, so existence has to be checked up front rather than branching
    # on its exit code afterwards.
    if (kind get clusters | lines | any {|c| $c == "nlp-ms-test" }) {
        print $"(ansi yellow_bold)Destroying test cluster \(nlp-ms-test\)...(ansi reset)"
        kind delete cluster --name nlp-ms-test
        rm --force kubeconfig-test.yaml
    }

}

def "main redeploy" [
    --cluster: string = "nlp-ms-dev",
    --namespace: string = "nlp-ms",
    --stack-version: string = "0.44.0"
] {

    print $"(ansi yellow_bold)Building local image...(ansi reset)"
    rm --force prageethw-nlp-ms-*.tgz
    npm run build
    npm pack

    print $"(ansi yellow_bold)Building docker image...(ansi reset)"
    docker build --file Dockerfile --tag nlp-ms-dev-local:latest .

    print $"(ansi yellow_bold)Loading image into kind cluster...(ansi reset)"
    kind load docker-image nlp-ms-dev-local:latest --name $cluster

    print $"(ansi yellow_bold)Restarting deployment...(ansi reset)"
    kubectl rollout restart deployment/nlp-ms --namespace $namespace

    kubectl rollout status deployment/nlp-ms --namespace $namespace --timeout=120s

    print $"(ansi green_bold)Redeploy complete!(ansi reset)"

}

def "main build qdrant-image" [
    version: string,
    --container: string = "qdrant",
    --repo: string = "ghcr.io/prageethwarnak/nlp-ms/qdrant"
    --latest-version: string = "latest"
] {

    print "Extracting data from running Qdrant container..."

    # Remove existing qdrant_storage directory if it exists at root
    if (ls . | where name == "qdrant_storage" and type == "dir" | length) > 0 {
        rm --recursive --force qdrant_storage
    }

    # Extract data from the running Qdrant container to root directory
    docker container cp $"($container):/qdrant/storage" ./qdrant_storage

    # Verify the data was extracted successfully
    if (ls . | where name == "qdrant_storage" and type == "dir" | length) == 0 {
        error make { msg: "Failed to extract qdrant_storage from container" }
    }

    print $"Building multi-arch qdrant image with version ($version)..."
    docker buildx build --platform linux/amd64,linux/arm64 --file Dockerfile-qdrant --build-arg $"VERSION=($version)" --tag $"($repo):($version)" --tag $"($repo):($latest_version)" --push .

    print "Cleaning up extracted data files..."
    rm --recursive --force qdrant_storage

    print $"Multi-arch image built and pushed successfully: ($repo):($version) and ($repo):latest"
}
