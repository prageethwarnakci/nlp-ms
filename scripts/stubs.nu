#!/usr/bin/env nu

# Deploys IC-MS and ID-MS stub services to dev cluster for e2e testing
#
# Examples:
# > main deploy stubs
# > main deploy stubs --kubeconfig /path/to/kubeconfig
def "main deploy stubs" [
    --kubeconfig: string = ""
] {

    print $"\nDeploying (ansi yellow_bold)IC-MS/ID-MS Stub Services(ansi reset)...\n"

    # Use provided kubeconfig or fall back to KUBECONFIG env var
    let kb_path = if ($kubeconfig | is-empty) {
        $env.KUBECONFIG? | default ""
    } else {
        $kubeconfig
    }

    # Validate kubeconfig is set
    if ($kb_path | is-empty) {
        print $"(ansi red_bold)[ERROR](ansi reset) KUBECONFIG not set. Either:"
        print "  1. Set KUBECONFIG environment variable"
        print "  2. Pass --kubeconfig /path/to/kubeconfig"
        exit 1
    }

    # Validate kubeconfig exists
    if not ($kb_path | path exists) {
        print $"(ansi red_bold)[ERROR](ansi reset) Kubeconfig not found: ($kb_path)"
        exit 1
    }

    # Call the bash deployment script
    let deploy_script = "scripts/deploy-stubs-to-dev.sh"

    if not ($deploy_script | path exists) {
        print $"(ansi red_bold)[ERROR](ansi reset) Deployment script not found: ($deploy_script)"
        exit 1
    }

    try {
        bash $deploy_script --kubeconfig $kb_path
    } catch { |err|
        print $"(ansi red_bold)[ERROR](ansi reset) Stub deployment failed"
        exit 1
    }

    print $"\n(ansi green_bold)[SUCCESS](ansi reset) Stub services deployed and ready!\n"

}
