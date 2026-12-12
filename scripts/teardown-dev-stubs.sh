#!/bin/bash

##############################################################################
# Remove Stub IC-MS and ID-MS deployments from a dev cluster
#
# Usage:
#   ./scripts/teardown-dev-stubs.sh [--kubeconfig /path/to/kubeconfig]
#
# Environment:
#   KUBECONFIG - Path to dev cluster kubeconfig (optional, can use --kubeconfig flag)
#
# This script:
#   1. Removes stub-ic-ms deployment and service
#   2. Removes stub-id-ms deployment and service
#   3. Keeps the stub-services namespace for reuse
##############################################################################

set -euo pipefail

# Color output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

# Config
STUB_NAMESPACE="stub-services"

# Parse arguments
KUBECONFIG_PATH="${KUBECONFIG:-}"
while [[ $# -gt 0 ]]; do
  case $1 in
    --kubeconfig)
      KUBECONFIG_PATH="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1"
      echo "Usage: $0 [--kubeconfig /path/to/kubeconfig]"
      exit 1
      ;;
  esac
done

# Use current directory as project root
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HELM_DIR="${PROJECT_ROOT}/tests/integration/infrastructure/helm"

echo -e "${YELLOW}[INFO]${NC} Project root: ${PROJECT_ROOT}"

# Validate kubeconfig
if [[ -z "$KUBECONFIG_PATH" ]]; then
  echo -e "${RED}[ERROR]${NC} KUBECONFIG not set. Use --kubeconfig flag or set KUBECONFIG env var"
  exit 1
fi

if [[ ! -f "$KUBECONFIG_PATH" ]]; then
  echo -e "${RED}[ERROR]${NC} Kubeconfig not found: ${KUBECONFIG_PATH}"
  exit 1
fi

export KUBECONFIG="$KUBECONFIG_PATH"
echo -e "${YELLOW}[INFO]${NC} Using kubeconfig: ${KUBECONFIG}"

# Verify kubectl connectivity
echo -e "${YELLOW}[INFO]${NC} Verifying kubectl connectivity..."
if ! kubectl cluster-info &>/dev/null; then
  echo -e "${RED}[ERROR]${NC} Cannot connect to cluster with kubeconfig: ${KUBECONFIG}"
  exit 1
fi
echo -e "${GREEN}[OK]${NC} Connected to cluster"

# Check if namespace exists
echo -e "${YELLOW}[INFO]${NC} Checking if namespace ${STUB_NAMESPACE} exists..."
if ! kubectl get namespace "${STUB_NAMESPACE}" &>/dev/null; then
  echo -e "${YELLOW}[WARN]${NC} Namespace ${STUB_NAMESPACE} does not exist. Nothing to clean up."
  exit 0
fi

# Remove deployments and services
echo -e "${YELLOW}[INFO]${NC} Removing stub service deployments..."

# Delete IC-MS
echo -e "${YELLOW}[INFO]${NC} Deleting stub-ic-ms deployment and service..."
kubectl delete deployment stub-ic-ms \
  --namespace="${STUB_NAMESPACE}" \
  --ignore-not-found=true &>/dev/null || true

kubectl delete service stub-ic-ms \
  --namespace="${STUB_NAMESPACE}" \
  --ignore-not-found=true &>/dev/null || true

echo -e "${GREEN}[OK]${NC} stub-ic-ms removed"

# Delete ID-MS
echo -e "${YELLOW}[INFO]${NC} Deleting stub-id-ms deployment and service..."
kubectl delete deployment stub-id-ms \
  --namespace="${STUB_NAMESPACE}" \
  --ignore-not-found=true &>/dev/null || true

kubectl delete service stub-id-ms \
  --namespace="${STUB_NAMESPACE}" \
  --ignore-not-found=true &>/dev/null || true

echo -e "${GREEN}[OK]${NC} stub-id-ms removed"

# Optionally clean up ConfigMaps (optional - keeping them for potential reuse)
echo -e "${YELLOW}[INFO]${NC} Optionally cleaning up ConfigMaps..."
kubectl delete configmap stub-ic-ms-code \
  --namespace="${STUB_NAMESPACE}" \
  --ignore-not-found=true &>/dev/null || true

kubectl delete configmap stub-id-ms-code \
  --namespace="${STUB_NAMESPACE}" \
  --ignore-not-found=true &>/dev/null || true

echo -e "${GREEN}[OK]${NC} ConfigMaps cleaned up"

# Print summary
echo ""
echo -e "${GREEN}[SUCCESS]${NC} Stub service deployments removed!"
echo -e "${YELLOW}[INFO]${NC} Namespace ${STUB_NAMESPACE} kept for reuse"
echo ""
echo "To completely remove the namespace, run:"
echo "  kubectl delete namespace ${STUB_NAMESPACE}"
echo ""
