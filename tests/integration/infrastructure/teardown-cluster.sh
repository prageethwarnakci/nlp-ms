#!/bin/bash

# Integration Test Cluster Teardown
# Destroys the dedicated Kind test cluster and cleans up resources
#
# Which cluster (GitHub #615): the one of the cluster identity (cluster-identity.sh, next to this script), the project's default
# unless NLP_MS_TEST_CLUSTER names another. Only that cluster, its kubeconfig, its rendered Kind config and its two images are
# removed. A kubeconfig that is not the cluster's own (the derived file, or one inside ./tmp/<name>/) is refused when the library is
# read, so a setting left over in a shell cannot make this script remove the default cluster's or another cluster's kubeconfig; the
# limits of that check are in cluster-identity.sh. To tear down a run that used a name, give the same settings:
#   NLP_MS_TEST_CLUSTER=<name> ./tests/integration/infrastructure/teardown-cluster.sh
# (and NLP_MS_TEST_KUBECONFIG if the run set one). Paths are relative to the directory this script is started in, as before.
#
# While another run on this machine is using the cluster (GitHub #656, cluster-users.sh) it removes nothing and exits 1;
# --force-delete-cluster tears it down all the same.

set -e

# The library is found next to this script, whatever directory it is started in (CDPATH='' keeps cd from following $CDPATH).
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd) || exit 1
# shellcheck source-path=SCRIPTDIR source=cluster-identity.sh
source "${SCRIPT_DIR}/cluster-identity.sh" || exit 1
# shellcheck source-path=SCRIPTDIR source=cluster-users.sh
source "${SCRIPT_DIR}/cluster-users.sh" || exit 1

FORCE_DELETE_CLUSTER=false
for arg in "$@"; do
    if [[ "$arg" == "--force-delete-cluster" ]]; then FORCE_DELETE_CLUSTER=true; fi
done

CLUSTER_NAME="${NLP_MS_TEST_CLUSTER}"
case "${NLP_MS_TEST_KUBECONFIG}" in
    /*) KUBECONFIG_PATH="${NLP_MS_TEST_KUBECONFIG}" ;;
    ./*) KUBECONFIG_PATH="$(pwd)/${NLP_MS_TEST_KUBECONFIG#./}" ;;
    *) KUBECONFIG_PATH="$(pwd)/${NLP_MS_TEST_KUBECONFIG}" ;;
esac

echo "🧹 Tearing down integration test cluster..."
echo "ℹ️  Integration test cluster: $(cluster_identity_summary)"

# Check if Kind is installed
if ! command -v kind &> /dev/null; then
    echo "❌ Kind is not installed"
    exit 1
fi

# Refuse while another run uses the cluster, before anything of it is removed (GitHub #656). The claim records this
# teardown first, so that a run that starts during it is refused. A run that has not created its cluster yet counts too.
cluster_users_claim_delete 'teardown' "$FORCE_DELETE_CLUSTER" || exit 1

# Delete Kind cluster if it exists
if kind get clusters | grep -qxF -- "${CLUSTER_NAME}"; then
    echo "🗑️  Deleting Kind cluster: ${CLUSTER_NAME}"
    # Use --kubeconfig to avoid touching the user's main kubeconfig (which may be malformed)
    # The second attempt repeats the delete when the first failed, and names the same kubeconfig: without --kubeconfig it would
    # edit the file that the caller's KUBECONFIG (or ~/.kube/config) names (GitHub #672).
    if kind delete cluster --name="${CLUSTER_NAME}" --kubeconfig="${KUBECONFIG_PATH}" 2>/dev/null || \
       kind delete cluster --name="${CLUSTER_NAME}" --kubeconfig="${KUBECONFIG_PATH}" 2>/dev/null; then
        echo "✅ Cluster deleted successfully"
    else
        echo "⚠️  Could not delete cluster (may already be gone)"
    fi
else
    echo "ℹ️  Cluster ${CLUSTER_NAME} does not exist"
fi

# Remove test kubeconfig if it exists. -L as well as -f: -f follows a link, so it is false for one that leads nowhere, which would then stay
# (GitHub #681). A link is removed as a link and what it leads to stays; a directory is left alone, as before.
if [[ -f "${KUBECONFIG_PATH}" || -L "${KUBECONFIG_PATH}" ]]; then
    echo "🗑️  Removing test kubeconfig: ${KUBECONFIG_PATH}"
    rm "${KUBECONFIG_PATH}"
    echo "✅ Kubeconfig removed successfully"
else
    echo "ℹ️  Test kubeconfig does not exist"
fi

# Remove the Kind configuration the runner rendered for this cluster, and ./tmp/<name>/ when nothing else is left in it
# (after the kubeconfig above, which lives there for a cluster that is not the default one)
if [[ -f "${NLP_MS_TEST_KIND_CONFIG}" ]]; then
    echo "🗑️  Removing rendered Kind config: ${NLP_MS_TEST_KIND_CONFIG}"
fi
cluster_identity_remove_rendered_config

# Clean up Docker test images
echo "🗑️  Cleaning up Docker test images..."
if docker images --format "table {{.Repository}}:{{.Tag}}" | grep -qxF -- "${NLP_MS_TEST_IMAGE}"; then
    echo "  Removing ${NLP_MS_TEST_IMAGE}..."
    docker rmi -f "${NLP_MS_TEST_IMAGE}" 2>/dev/null && echo "  ✅ ${NLP_MS_TEST_IMAGE} removed" || echo "  ⚠️  Failed to remove ${NLP_MS_TEST_IMAGE}"
fi

if docker images --format "table {{.Repository}}:{{.Tag}}" | grep -qxF -- "${NLP_MS_TEST_AGENTIC_IMAGE}"; then
    echo "  Removing ${NLP_MS_TEST_AGENTIC_IMAGE}..."
    docker rmi -f "${NLP_MS_TEST_AGENTIC_IMAGE}" 2>/dev/null && echo "  ✅ ${NLP_MS_TEST_AGENTIC_IMAGE} removed" || echo "  ⚠️  Failed to remove ${NLP_MS_TEST_AGENTIC_IMAGE}"
fi

# Clean up any remaining test namespaces (in case of cleanup failures)
echo "🧹 Cleaning up any remaining test resources..."

# List any Kind clusters that might be test-related
echo "Remaining Kind clusters:"
kind get clusters || echo "No Kind clusters found"

echo ""
echo "✅ Integration test cluster teardown complete!"
echo ""