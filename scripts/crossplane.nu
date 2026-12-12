#!/usr/bin/env nu

# Installs and configures Crossplane with optional cloud provider setup
#
# Examples:
# > main apply crossplane --provider aws
# > main apply crossplane --provider google --app
# > main apply crossplane --provider azure --db-config --github-config --github-user user --github-token token
def --env "main apply crossplane" [
    --provider = none,       # Which provider to use. Available options are `none`, `google`, `aws`, and `azure`
    --app-config = false,    # Whether to apply DOT App Configuration
    --db-config = false,     # Whether to apply DOT SQL Configuration
    --github-config = false, # Whether to apply DOT GitHub Configuration
    --github-user: string,   # GitHub user required for the DOT GitHub Configuration and optinal for the DOT App Configuration
    --github-token: string,  # GitHub token required for the DOT GitHub Configuration and optinal for the DOT App Configuration
    --policies = false,      # Whether to create Validating Admission Policies
    --skip-login = false,    # Whether to skip the login (only for Azure)
    --db-provider = false    # Whether to apply database provider (not needed if --db-config is `true`)
] {

    print $"\nInstalling (ansi green_bold)Crossplane(ansi reset)...\n"

    helm repo add crossplane https://charts.crossplane.io/stable

    helm repo update

    # Optional corporate proxy CA (see .gitignore): present only on machines
    # behind a TLS-intercepting proxy (e.g. Netskope). Crossplane's package
    # manager runs its own Go HTTP client *inside* the crossplane pod to
    # fetch Provider/Configuration OCI packages from xpkg.upbound.io — a
    # separate trust boundary from the kind node's containerd (which only
    # covers images kubelet pulls directly, e.g. the crossplane pod's own
    # image), so packages fail with "x509: certificate signed by unknown
    # authority" even after the containerd fix. The chart has a first-class
    # registryCaBundleConfig.* value for exactly this. No-op when the file
    # is absent, matching the corporateCa.* pattern used for nlp-ms itself.
    mut crossplane_ca_flags = []
    if ("corporate-ca.pem" | path exists) {
        print $"(ansi yellow_bold)Trusting corporate proxy CA for Crossplane package pulls...(ansi reset)"
        kubectl create namespace crossplane-system --dry-run=client -o yaml | kubectl apply -f -
        (
            kubectl create configmap crossplane-corporate-ca
                --namespace crossplane-system
                --from-file=corporate-ca.pem=corporate-ca.pem
                --dry-run=client -o yaml
        ) | kubectl apply -f -
        $crossplane_ca_flags = [
            "--set" "registryCaBundleConfig.name=crossplane-corporate-ca"
            "--set" "registryCaBundleConfig.key=corporate-ca.pem"
        ]
    }

    (
        helm upgrade --install crossplane "crossplane/crossplane"
            --namespace crossplane-system --create-namespace
            --set provider.defaultActivations={"*.m.upbound.io","*.m.crossplane.io"}
            ...$crossplane_ca_flags
            --wait
    )

    mut provider_data = {}
    if $provider == "google" {
        $provider_data = setup google
    } else if $provider == "aws" {
        setup aws
    } else if $provider == "azure" {
        setup azure --skip-login $skip_login
    }

    if $app_config {

        print $"\n(ansi green_bold)Applying `dot-application` Configuration...(ansi reset)\n"

        let version = "v3.0.46"
        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Configuration"
            metadata: { name: "crossplane-app" }
            spec: { package: $"xpkg.upbound.io/devops-toolkit/dot-application:($version)" }
        } | to yaml | kubectl apply --filename -

        if $policies {

            {
                apiVersion: "admissionregistration.k8s.io/v1"
                kind: "ValidatingAdmissionPolicy"
                metadata: { name: "dot-app" }
                spec: {
                    failurePolicy: "Fail"
                    matchConstraints: {
                        resourceRules: [{
                            apiGroups:   ["devopstoolkit.live"]
                            apiVersions: ["*"]
                            operations:  ["CREATE", "UPDATE"]
                            resources:   ["appclaims"]
                        }]
                    }
                    validations: [
                        {
                            expression: "has(object.spec.parameters.scaling) && has(object.spec.parameters.scaling.enabled) && object.spec.parameters.scaling.enabled"
                            message: "`spec.parameters.scaling.enabled` must be set to `true`."
                        }, {
                            expression: "has(object.spec.parameters.scaling) && object.spec.parameters.scaling.min > 1"
                            message: "`spec.parameters.scaling.min` must be greater than `1`."
                        }
                    ]
                }
            } | to yaml | kubectl apply --filename -

            {
                apiVersion: "admissionregistration.k8s.io/v1"
                kind: "ValidatingAdmissionPolicyBinding"
                metadata: { name: "dot-app" }
                spec: {
                    policyName: "dot-app"
                    validationActions: ["Deny"]
                }
            } | to yaml | kubectl apply --filename -

        }

    }

    if ($db_config or $db_provider) and $provider == "google" {

        start $"https://console.cloud.google.com/marketplace/product/google/sqladmin.googleapis.com?project=($provider_data.project_id)"

        print $"\n(ansi yellow_bold)ENABLE(ansi reset) the API.\nPress the (ansi yellow_bold)enter key(ansi reset) to continue.\n"
        input

    }

    if $db_config {

        print $"\n(ansi green_bold)Applying `dot-sql` Configuration...(ansi reset)\n"

        let version = "v2.2.11"
        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Configuration"
            metadata: { name: "crossplane-sql" }
            spec: { package: $"xpkg.upbound.io/devops-toolkit/dot-sql:($version)" }
        } | to yaml | kubectl apply --filename -

    } else if $db_provider {

        apply db-provider $provider

    }

    if $github_config {

        print $"\n(ansi green_bold)Applying `dot-github` Configuration...(ansi reset)\n"

        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Configuration"
            metadata: { name: "devops-toolkit-dot-github" }
            spec: { package: "xpkg.upbound.io/devops-toolkit/dot-github:v0.0.57" }
        } | to yaml | kubectl apply --filename -

    }

    if $db_config or $github_config or $app_config {

        print $"\n(ansi green_bold)Applying Kubernetes and Helm providers...(ansi reset)\n"

        {
            apiVersion: "rbac.authorization.k8s.io/v1"
            kind: "ClusterRole"
            metadata: {
                name: "crossplane-all"
                labels: {
                    "rbac.crossplane.io/aggregate-to-crossplane": "true"
                }
            }
            rules: [{
                apiGroups: ["*"]
                resources: ["*"]
                verbs: ["*"]
            }]
        } | to yaml | kubectl apply --filename -


        {
            apiVersion: "v1"
            kind: "ServiceAccount"
            metadata: {
                name: "crossplane-provider-helm"
                namespace: "crossplane-system"
            }
        } | to yaml | kubectl apply --filename -

        {
            apiVersion: "rbac.authorization.k8s.io/v1"
            kind: "ClusterRoleBinding"
            metadata: {  name: crossplane-provider-helm }
            subjects: [{
                kind: "ServiceAccount"
                name: "crossplane-provider-helm"
                namespace: "crossplane-system"
            }]
            roleRef: {
                kind: "ClusterRole"
                name: "cluster-admin"
                apiGroup: "rbac.authorization.k8s.io"
            }
        } | to yaml | kubectl apply --filename -

        {
            apiVersion: "pkg.crossplane.io/v1beta1"
            kind: "DeploymentRuntimeConfig"
            metadata: { name: "crossplane-provider-helm" }
            spec: { deploymentTemplate: { spec: {
                selector: {}
                template: { spec: {
                    containers: [{ name: "package-runtime" }]
                    serviceAccountName: "crossplane-provider-helm"
                } }
            } } }
        } | to yaml | kubectl apply --filename -

        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Provider"
            metadata: { name: "crossplane-provider-helm" }
            spec: {
                package: "xpkg.upbound.io/crossplane-contrib/provider-helm:v1.0.0"
                runtimeConfigRef: { name: "crossplane-provider-helm" }
            }
        } | to yaml | kubectl apply --filename -

        {
            apiVersion: "v1"
            kind: "ServiceAccount"
            metadata: {
                name: "crossplane-provider-kubernetes"
                namespace: "crossplane-system"
            }
        } | to yaml | kubectl apply --filename -

        {
            apiVersion: "rbac.authorization.k8s.io/v1"
            kind: "ClusterRoleBinding"
            metadata: { name: "crossplane-provider-kubernetes" }
            subjects: [{
                kind: "ServiceAccount"
                name: "crossplane-provider-kubernetes"
                namespace: "crossplane-system"
            }]
            roleRef: {
                kind: "ClusterRole"
                name: "cluster-admin"
                apiGroup: "rbac.authorization.k8s.io"
            }
        } | to yaml | kubectl apply --filename -

        {
            apiVersion: "pkg.crossplane.io/v1beta1"
            kind: "DeploymentRuntimeConfig"
            metadata: { name: "crossplane-provider-kubernetes" }
            spec: { deploymentTemplate: { spec: {
                selector: {}
                template: { spec: {
                    containers: [{ name: "package-runtime" }]
                    serviceAccountName: "crossplane-provider-kubernetes"
                } }
            } } }
        } | to yaml | kubectl apply --filename -

        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Provider"
            metadata: { name: "crossplane-provider-kubernetes" }
            spec: {
                package: "xpkg.upbound.io/crossplane-contrib/provider-kubernetes:v1.0.0"
                runtimeConfigRef: { name: "crossplane-provider-kubernetes" }
            }
        } | to yaml | kubectl apply --filename -

    }

    if $db_config or $app_config or $github_config or $db_provider {
        wait crossplane
    }

    if ($db_config and $provider != "none") or $db_provider {

        if $provider == "google" {
            (
                apply providerconfig $provider
                    --google-project-id $provider_data.project_id
            )
        } else {
            apply providerconfig $provider
        }


    }

    if ($github_user | is-not-empty) and ($github_token | is-not-empty) {

        {
            apiVersion: v1,
            kind: Secret,
            metadata: {
                name: github,
                namespace: crossplane-system
            },
            type: Opaque,
            stringData: {
                credentials: $"{\"token\":\"($github_token)\",\"owner\":\"($github_user)\"}"
            }
        } | to yaml | kubectl apply --filename -

        if $app_config or $github_config {

            {
                apiVersion: "github.upbound.io/v1beta1",
                kind: ProviderConfig,
                metadata: {
                    name: default
                },
                spec: {
                    credentials: {
                        secretRef: {
                            key: credentials,
                            name: github,
                            namespace: crossplane-system,
                        },
                        source: Secret
                    }
                }
            } | to yaml | kubectl apply --filename -

        }

    }

}

# Deletes Crossplane resources and waits for managed resources to be cleaned up
#
# Examples:
# > main delete crossplane
# > main delete crossplane --kind AppClaim --name myapp --namespace default
def "main delete crossplane" [
    --kind: string,
    --name: string,
    --namespace: string
] {

    if ($kind | is-not-empty) and ($name | is-not-empty) and ($namespace | is-not-empty) {
        kubectl --namespace $namespace delete $kind $name
    }

    print $"\nWaiting for (ansi green_bold)Crossplane managed resources(ansi reset) to be deleted...\n"

    mut command = { kubectl get managed --output name }
    if ($name | is-not-empty) {
        $command = {
            (
                kubectl get managed --output name
                    --selector $"crossplane.io/claim-name=($name)"
            )
        }
    }

    mut resources = (do $command)
    mut counter = ($resources | wc -l | into int)

    while $counter > 0 {
        print $"($resources)\nWaiting for remaining (ansi green_bold)($counter)(ansi reset) managed resources to be (ansi green_bold)removed(ansi reset)...\n"
        sleep 10sec
        $resources = (do $command)
        $counter = ($resources | wc -l | into int)
    }

}

def "main publish crossplane" [
    package: string
    --sources = ["compositions"]
    --version = ""
] {

    mut version = $version
    if $version == "" {
        $version = $env.VERSION
    }

    package generate --sources $sources

    up login --token $env.UP_TOKEN

    up xpkg build --package-root package --output $"($package).xpkg"

    (
        up xpkg push
            $"xpkg.upbound.io/($env.UP_ACCOUNT)/dot-($package):($version)"
    )

    rm --force $"package/($package).xpkg"

    open config.yaml
        | upsert spec.package $"xpkg.upbound.io/devops-toolkit/dot-($package):($version)"
        | save config.yaml --force

}

def "package generate" [
    --sources = ["compositions"]
] {

    for source in $sources {
        kcl run $"kcl/($source).k" |
            save $"package/($source).yaml" --force
    }

}

def "apply providerconfig" [
    provider: string,
    --google-project-id: string,
] {

    if $provider == "google" {

        {
            apiVersion: "gcp.m.upbound.io/v1beta1"
            kind: "ClusterProviderConfig"
            metadata: { name: "default" }
            spec: {
                projectID: $google_project_id
                credentials: {
                    source: "Secret"
                    secretRef: {
                        namespace: "crossplane-system"
                        name: "gcp-creds"
                        key: "creds"
                    }
                }
            }
        } | to yaml | kubectl apply --filename -

    } else if $provider == "aws" {

        {
            apiVersion: "aws.m.upbound.io/v1beta1"
            kind: "ClusterProviderConfig"
            metadata: { name: default }
            spec: {
                credentials: {
                    source: Secret
                    secretRef: {
                        namespace: crossplane-system
                        name: aws-creds
                        key: creds
                    }
                }
            }
        } | to yaml | kubectl apply --filename -

    } else if $provider == "azure" {

        {
            apiVersion: "azure.m.upbound.io/v1beta1"
            kind: "ClusterProviderConfig"
            metadata: { name: default }
            spec: {
                credentials: {
                    source: "Secret"
                    secretRef: {
                        namespace: "crossplane-system"
                        name: "azure-creds"
                        key: "creds"
                    }
                }
            }
        } | to yaml | kubectl apply --filename -

    }

}

def "apply db-provider" [
    provider: string
] {

    if $provider == "google" {

        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Provider"
            metadata: { name: "provider-gcp-sql" }
            spec: { package: "xpkg.crossplane.io/crossplane-contrib/provider-gcp-sql:v1.14.0" }
        } | to yaml | kubectl apply --filename -

    } else if $provider == "aws" {

        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Provider"
            metadata: { name: "provider-aws-rds" }
            spec: { package: "xpkg.crossplane.io/crossplane-contrib/provider-aws-rds:v1.23.0" }
        } | to yaml | kubectl apply --filename -

        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Provider"
            metadata: { name: "provider-aws-ec2" }
            spec: { package: "xpkg.crossplane.io/crossplane-contrib/provider-aws-ec2:v1.23.0" }
        } | to yaml | kubectl apply --filename -

    } else if $provider == "azure" {

        {
            apiVersion: "pkg.crossplane.io/v1"
            kind: "Provider"
            metadata: { name: "provider-azure-dbforpostgresql" }
            spec: { package: "xpkg.crossplane.io/crossplane-contrib/provider-azure-dbforpostgresql:v1.13.0" }
        } | to yaml | kubectl apply --filename -

    }
}


# Waits for all Crossplane providers to be deployed and healthy
def "wait crossplane" [] {

    print $"\n(ansi green_bold)Waiting for Crossplane providers to be deployed...(ansi reset)\n"

    sleep 60sec

    (
        kubectl wait
            --for=condition=healthy provider.pkg.crossplane.io
            --all --timeout 30m
    )

}

def "setup google" [] {

    mut project_id = ""

    print $"\nInstalling (ansi green_bold)Crossplane Google Cloud Provider(ansi reset)...\n"

    if PROJECT_ID in $env {
        $project_id = $env.PROJECT_ID
    } else {

        gcloud auth login

        $project_id = $"dot-(date now | format date "%Y%m%d%H%M%S")"
        $env.PROJECT_ID = $project_id
        $"export PROJECT_ID=($project_id)\n" | save --append .env

        gcloud projects create $project_id

        start $"https://console.cloud.google.com/billing/enable?project=($project_id)"

        print $"
Select the (ansi yellow_bold)Billing account(ansi reset) and press the (ansi yellow_bold)SET ACCOUNT(ansi reset) button.
Press the (ansi yellow_bold)enter key(ansi reset) to continue.
"
        input

    }

    let sa_name = "devops-toolkit"

    let sa = $"($sa_name)@($project_id).iam.gserviceaccount.com"

    let project = $project_id

    do --ignore-errors {(
        gcloud iam service-accounts create $sa_name
            --project $project
    )}

    sleep 5sec

    (
        gcloud projects add-iam-policy-binding
            --role roles/admin $project
            --member $"serviceAccount:($sa)"
    )

    # gcloud writes the service account's private key into gcp-creds.json. The file is
    # created empty and set to mode 0600 before gcloud writes to it, and set to 0600
    # again after gcloud returns, in case gcloud replaced the file instead of writing
    # into it. It is removed as soon as kubectl is done with it, whether gcloud or
    # kubectl worked or not (issue #553, same as aws-creds.conf in `setup aws`).
    remove-after gcp-creds.json {
        private-file gcp-creds.json

        (
            gcloud iam service-accounts keys
                create gcp-creds.json --project $project
                --iam-account $sa
        )

        chmod 600 gcp-creds.json

        (
            kubectl --namespace crossplane-system
                create secret generic gcp-creds
                --from-file creds=./gcp-creds.json
        )
    }

    { project_id: $project }

}

# Makes `path` a file that only its owner can read, before any secret is written
# into it. `save` alone creates a file with the process umask (world-readable at
# the usual 022), and an existing file keeps the mode it has, so the file is
# created empty, its mode is set, and only then is the content written.
def private-file [path: string] {
    if not ($path | path exists) { "" | save $path }
    chmod 600 $path
}

# Runs `body` with `path` as a credentials file that lives only as long as `body`
# needs it. Whatever is at `path` first is removed, so `body` always makes a new
# regular file: a file from an earlier run is replaced, and so is a symlink, which
# `save` and `chmod` would otherwise write through, leaving the secret at the
# link's target for good. After `body`, `path` is removed whether `body` worked or
# not. If `body` failed, that failure is raised again once the file is gone, as it
# was: the error keeps the place it came from and the failing tool's exit code,
# which a new error made from its message alone would lose (`nu` would exit 1).
def remove-after [path: string, body: closure] {
    let failure = try { rm --force $path; do $body; null } catch {|err| $err }
    rm --force $path
    if $failure != null { error make $failure.raw }
}

def "setup aws" [] {

    print $"\nInstalling (ansi green_bold)Crossplane AWS Provider(ansi reset)...\n"

    let access_key_id = if AWS_ACCESS_KEY_ID in $env {
        $env.AWS_ACCESS_KEY_ID
    } else {
        input $"(ansi yellow_bold)Enter AWS Access Key ID: (ansi reset)"
    }
    let secret_access_key = if AWS_SECRET_ACCESS_KEY in $env {
        $env.AWS_SECRET_ACCESS_KEY
    } else {
        input $"(ansi yellow_bold)Enter AWS Secret Access Key: (ansi reset)"
    }

    # Nothing is written before both values are known to be usable, so a run that
    # fails here leaves no half-filled .env behind.
    check-aws-credential AWS_ACCESS_KEY_ID $access_key_id
    check-aws-credential AWS_SECRET_ACCESS_KEY $secret_access_key

    # dotenv-set (scripts/common.nu) replaces an existing line for the key instead
    # of appending another copy on every run, and keeps the other lines.
    private-file .env
    dotenv-set AWS_ACCESS_KEY_ID $access_key_id
    dotenv-set AWS_SECRET_ACCESS_KEY $secret_access_key

    let credentials_file = $"[default]
aws_access_key_id = ($access_key_id)
aws_secret_access_key = ($secret_access_key)
"

    # The Secret holds one key, `creds`, the one the ClusterProviderConfig in
    # `apply providerconfig` reads (secretRef.key: creds). It is read from the file
    # below, so neither AWS value is in kubectl's argv, where `ps` and
    # /proc/<pid>/cmdline show it to other users on the host (issue #501).
    # Do not add --from-literal for the keys: nothing reads accessKeyID or
    # secretAccessKey.
    # The file is created empty and set to mode 0600 before a key is written to it,
    # and removed as soon as kubectl is done with it, whether kubectl worked or not;
    # a kubectl failure is raised again afterwards (issues #527, #553).
    remove-after aws-creds.conf {
        private-file aws-creds.conf
        $credentials_file | save aws-creds.conf --force

        (
            kubectl --namespace crossplane-system
                create secret generic aws-creds
                --from-file creds=./aws-creds.conf
        )
    }

}

def "setup azure" [
    --skip-login = false
] {

    print $"\nInstalling (ansi green_bold)Crossplane Azure Provider(ansi reset)...\n"

    mut azure_tenant = ""
    if AZURE_TENANT not-in $env {
        $azure_tenant = input $"(ansi yellow_bold)Enter Azure Tenant: (ansi reset)"
    } else {
        $azure_tenant = $env.AZURE_TENANT
    }
    $"export AZURE_TENANT=($azure_tenant)\n" | save --append .env

    if $skip_login == false { az login --tenant $azure_tenant }

    let subscription_id = (az account show --query id -o tsv)

    # The file holds the service principal's clientSecret. It is created empty and set
    # to mode 0600 before az writes to it, and removed as soon as kubectl is done with
    # it, whether az or kubectl worked or not (issue #553, same as aws-creds.conf in
    # `setup aws`).
    remove-after azure-creds.json {
        private-file azure-creds.json

        (
            az ad sp create-for-rbac --sdk-auth --role Owner
                --scopes $"/subscriptions/($subscription_id)"
                | save azure-creds.json --force
        )

        (
            kubectl --namespace crossplane-system
                create secret generic azure-creds
                --from-file creds=./azure-creds.json
        )
    }

}
