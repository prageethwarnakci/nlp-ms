#!/bin/bash

##############################################################################
# Deploy Stub IC-MS and ID-MS to a dev cluster for e2e testing
#
# Usage:
#   ./scripts/deploy-stubs-to-dev.sh [--kubeconfig /path/to/kubeconfig]
#
# Environment:
#   KUBECONFIG - Path to dev cluster kubeconfig (optional, can use --kubeconfig flag)
#
# This script:
#   1. Validates kubeconfig exists
#   2. Creates stub-services namespace (idempotent)
#   3. Loads stub server code into ConfigMaps
#   4. Applies Helm manifests from tests/integration/infrastructure/helm/
#   5. Waits for deployments to be ready
#   6. Tests connectivity via curl /health
#   7. Cleans up on error
##############################################################################

set -euo pipefail

# Color output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

# Config
STUB_NAMESPACE="stub-services"
TIMEOUT_SECONDS=300
HEALTH_CHECK_TIMEOUT=5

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
STUBS_DIR="${PROJECT_ROOT}/tests/integration/infrastructure"
HELM_DIR="${STUBS_DIR}/helm"

echo -e "${YELLOW}[INFO]${NC} Project root: ${PROJECT_ROOT}"
echo -e "${YELLOW}[INFO]${NC} Stubs directory: ${STUBS_DIR}"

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

# Create namespace (idempotent)
echo -e "${YELLOW}[INFO]${NC} Creating namespace ${STUB_NAMESPACE}..."
kubectl create namespace "${STUB_NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f -
echo -e "${GREEN}[OK]${NC} Namespace ${STUB_NAMESPACE} ready"

# Load stub server code into ConfigMaps
echo -e "${YELLOW}[INFO]${NC} Loading stub server code into ConfigMaps..."

# Validate stub server files exist
if [[ ! -f "${STUBS_DIR}/stub-ic-ms-server.js" ]]; then
  echo -e "${RED}[ERROR]${NC} stub-ic-ms-server.js not found in ${STUBS_DIR}"
  exit 1
fi

if [[ ! -f "${STUBS_DIR}/stub-id-ms-server.js" ]]; then
  echo -e "${RED}[ERROR]${NC} stub-id-ms-server.js not found in ${STUBS_DIR}"
  exit 1
fi

# Create ConfigMaps (or update if they already exist)
echo -e "${YELLOW}[INFO]${NC} Creating ConfigMap stub-ic-ms-code..."
kubectl create configmap stub-ic-ms-code \
  --from-file="${STUBS_DIR}/stub-ic-ms-server.js" \
  --namespace="${STUB_NAMESPACE}" \
  --dry-run=client -o yaml | kubectl apply -f -
echo -e "${GREEN}[OK]${NC} ConfigMap stub-ic-ms-code ready"

echo -e "${YELLOW}[INFO]${NC} Creating ConfigMap stub-id-ms-code..."
kubectl create configmap stub-id-ms-code \
  --from-file="${STUBS_DIR}/stub-id-ms-server.js" \
  --namespace="${STUB_NAMESPACE}" \
  --dry-run=client -o yaml | kubectl apply -f -
echo -e "${GREEN}[OK]${NC} ConfigMap stub-id-ms-code ready"

# Apply Helm manifests
echo -e "${YELLOW}[INFO]${NC} Applying Helm manifests..."

if [[ ! -f "${HELM_DIR}/stub-ic-ms.yaml" ]]; then
  echo -e "${RED}[ERROR]${NC} stub-ic-ms.yaml not found in ${HELM_DIR}"
  exit 1
fi

if [[ ! -f "${HELM_DIR}/stub-id-ms.yaml" ]]; then
  echo -e "${RED}[ERROR]${NC} stub-id-ms.yaml not found in ${HELM_DIR}"
  exit 1
fi

echo -e "${YELLOW}[INFO]${NC} Applying stub-ic-ms.yaml..."
kubectl apply -f "${HELM_DIR}/stub-ic-ms.yaml"
echo -e "${GREEN}[OK]${NC} stub-ic-ms.yaml applied"

echo -e "${YELLOW}[INFO]${NC} Applying stub-id-ms.yaml..."
kubectl apply -f "${HELM_DIR}/stub-id-ms.yaml"
echo -e "${GREEN}[OK]${NC} stub-id-ms.yaml applied"

# Wait for deployments to be ready
echo -e "${YELLOW}[INFO]${NC} Waiting for deployments to be ready (timeout: ${TIMEOUT_SECONDS}s)..."

# Wait for IC-MS deployment
echo -e "${YELLOW}[INFO]${NC} Waiting for stub-ic-ms deployment..."
if kubectl rollout status deployment/stub-ic-ms \
  --namespace="${STUB_NAMESPACE}" \
  --timeout="${TIMEOUT_SECONDS}s" 2>&1; then
  echo -e "${GREEN}[OK]${NC} stub-ic-ms deployment ready"
else
  echo -e "${RED}[ERROR]${NC} stub-ic-ms deployment failed to become ready"
  echo -e "${YELLOW}[INFO]${NC} Troubleshooting: Check pod logs with:"
  echo "  kubectl logs -n ${STUB_NAMESPACE} -l app=stub-ic-ms"
  exit 1
fi

# Wait for ID-MS deployment
echo -e "${YELLOW}[INFO]${NC} Waiting for stub-id-ms deployment..."
if kubectl rollout status deployment/stub-id-ms \
  --namespace="${STUB_NAMESPACE}" \
  --timeout="${TIMEOUT_SECONDS}s" 2>&1; then
  echo -e "${GREEN}[OK]${NC} stub-id-ms deployment ready"
else
  echo -e "${RED}[ERROR]${NC} stub-id-ms deployment failed to become ready"
  echo -e "${YELLOW}[INFO]${NC} Troubleshooting: Check pod logs with:"
  echo "  kubectl logs -n ${STUB_NAMESPACE} -l app=stub-id-ms"
  exit 1
fi

# Test connectivity
echo -e "${YELLOW}[INFO]${NC} Testing connectivity to stub services..."

# Get pod names
IC_MS_POD=$(kubectl get pods -n "${STUB_NAMESPACE}" -l app=stub-ic-ms -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || echo "")
ID_MS_POD=$(kubectl get pods -n "${STUB_NAMESPACE}" -l app=stub-id-ms -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || echo "")

if [[ -z "$IC_MS_POD" ]]; then
  echo -e "${RED}[ERROR]${NC} Could not find IC-MS pod"
  exit 1
fi

if [[ -z "$ID_MS_POD" ]]; then
  echo -e "${RED}[ERROR]${NC} Could not find ID-MS pod"
  exit 1
fi

echo -e "${YELLOW}[INFO]${NC} IC-MS pod: ${IC_MS_POD}"
echo -e "${YELLOW}[INFO]${NC} ID-MS pod: ${ID_MS_POD}"

# Test IC-MS health
# Uses 127.0.0.1, not localhost: node:20-alpine's /etc/hosts maps
# "localhost" to ::1 only (no IPv4 entry), and the stub server binds IPv4
# only (0.0.0.0), so wget resolving "localhost" to ::1 gets a deterministic
# "Connection refused" even though the pod's own readinessProbe (which
# targets the pod IP directly, not a hostname) passes fine.
echo -e "${YELLOW}[INFO]${NC} Testing IC-MS health endpoint..."
if kubectl exec -n "${STUB_NAMESPACE}" "${IC_MS_POD}" -- \
  wget -q -O- http://127.0.0.1:3000/health --timeout="${HEALTH_CHECK_TIMEOUT}" &>/dev/null; then
  echo -e "${GREEN}[OK]${NC} IC-MS /health responds"
else
  echo -e "${RED}[ERROR]${NC} IC-MS /health check failed"
  echo -e "${YELLOW}[INFO]${NC} Pod logs:"
  kubectl logs -n "${STUB_NAMESPACE}" "${IC_MS_POD}" || true
  exit 1
fi

# Test ID-MS health
echo -e "${YELLOW}[INFO]${NC} Testing ID-MS health endpoint..."
if kubectl exec -n "${STUB_NAMESPACE}" "${ID_MS_POD}" -- \
  wget -q -O- http://127.0.0.1:3001/health --timeout="${HEALTH_CHECK_TIMEOUT}" &>/dev/null; then
  echo -e "${GREEN}[OK]${NC} ID-MS /health responds"
else
  echo -e "${RED}[ERROR]${NC} ID-MS /health check failed"
  echo -e "${YELLOW}[INFO]${NC} Pod logs:"
  kubectl logs -n "${STUB_NAMESPACE}" "${ID_MS_POD}" || true
  exit 1
fi

# Print summary
echo ""
echo -e "${GREEN}[SUCCESS]${NC} Stub services deployed and ready!"
echo ""
echo "Service endpoints (in-cluster):"
echo "  IC-MS: stub-ic-ms.${STUB_NAMESPACE}:3000"
echo "  ID-MS: stub-id-ms.${STUB_NAMESPACE}:3001"
echo ""
echo "Useful commands:"
echo "  View IC-MS logs:     kubectl logs -n ${STUB_NAMESPACE} -l app=stub-ic-ms -f"
echo "  View ID-MS logs:     kubectl logs -n ${STUB_NAMESPACE} -l app=stub-id-ms -f"
echo "  Get pod details:     kubectl get pods -n ${STUB_NAMESPACE} -o wide"
echo "  Port-forward IC-MS:  kubectl port-forward -n ${STUB_NAMESPACE} svc/stub-ic-ms 3000:3000"
echo "  Port-forward ID-MS:  kubectl port-forward -n ${STUB_NAMESPACE} svc/stub-id-ms 3001:3001"
echo "  Cleanup stubs:       ./scripts/teardown-dev-stubs.sh"
echo ""
