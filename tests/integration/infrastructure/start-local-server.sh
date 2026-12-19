#!/usr/bin/env bash
# Start nlp-ms on the host, on port 3456, against the integration test cluster (kubeconfig-test.yaml), able to dispatch
# (GitHub issue #349). Run it from the repository root with `npm run test:integration:server`, after `npm run build`.
# The integration runner does not use it: it deploys nlp-ms into the cluster itself.
#
# What a dispatch needs, and where it comes from:
#   DISPATCH_TOKEN_SECRET   Your environment, never this repository. nlp-ms signs dispatch verdicts and confirmation
#                           tokens with it, and dispatches nothing without it, so this script refuses to start when it
#                           is unset. Any random value works locally: export DISPATCH_TOKEN_SECRET="$(openssl rand -hex 32)"
#   IC_MS_BASE_URL          Your environment, or the local IC-MS stub at http://localhost:3000:
#                           node tests/integration/infrastructure/stub-ic-ms-server.js
#   ID_MS_BASE_URL          Your environment, or the local ID-MS stub at http://localhost:3001:
#                           node tests/integration/infrastructure/stub-id-ms-server.js
#   IC_MS_BEARER_TOKEN      Your environment (ID_MS_BEARER_TOKEN too, if ID-MS needs its own). The IC-MS stub refuses a
#                           create without a bearer token and accepts any value, so the script warns when it is unset.
#   IMS_PROXY_WRITES_ENABLED  Your environment. Unset, the /intentManagement/v5 proxy refuses every write (GitHub issue
#                           #805). The cluster the runner deploys turns it on; this script does not, since IC_MS_BASE_URL can
#                           name a real IC-MS.
#   NLP_MS_AUTH_TOKEN       Your environment: the bearer token clients must send. With no token nlp-ms refuses every request
#                           (GitHub issue #806), so this script refuses to start unless it is set, or NLP_MS_AUTH_DISABLED=true
#                           is, which serves anyone who can reach the port. The script never sets either one.
# AI provider keys and every other setting also come from your environment.
#
# The server listens on port 3456, or on NLP_MS_LOCAL_PORT when that is set (a PORT in your environment is not used),
# so a second one, like the integration test of this script, can run beside it.
# It works against the test cluster of NLP_MS_TEST_CLUSTER (default nlp-ms-test) and NLP_MS_TEST_KUBECONFIG; see cluster-identity.sh.
set -euo pipefail

if [[ -z "${DISPATCH_TOKEN_SECRET:-}" ]]; then
  echo 'test:integration:server: DISPATCH_TOKEN_SECRET is not set, and without it nlp-ms dispatches nothing.' >&2
  echo '  Set it in your environment (it is never written in the repository), for example:' >&2
  # shellcheck disable=SC2016 # a command for the reader to run, printed as written
  echo '  export DISPATCH_TOKEN_SECRET="$(openssl rand -hex 32)"' >&2
  exit 1
fi

if [[ -z "${NLP_MS_AUTH_TOKEN:-}" && "${NLP_MS_AUTH_DISABLED:-}" != "true" ]]; then
  echo 'test:integration:server: NLP_MS_AUTH_TOKEN is not set, and without it nlp-ms refuses every request.' >&2
  echo '  Set it in your environment, for example:' >&2
  # shellcheck disable=SC2016 # a command for the reader to run, printed as written
  echo '  export NLP_MS_AUTH_TOKEN="$(openssl rand -hex 32)"' >&2
  echo '  or set NLP_MS_AUTH_DISABLED=true to serve anyone who can reach this port.' >&2
  exit 1
fi

server_port="${NLP_MS_LOCAL_PORT:-3456}"
if ! [[ "$server_port" =~ ^[0-9]{1,5}$ ]] || (( 10#$server_port < 1 || 10#$server_port > 65535 )); then
  echo "test:integration:server: NLP_MS_LOCAL_PORT must be a port number from 1 to 65535, not '${server_port}'." >&2
  exit 1
fi

export IC_MS_BASE_URL="${IC_MS_BASE_URL:-http://localhost:3000}"
export ID_MS_BASE_URL="${ID_MS_BASE_URL:-http://localhost:3001}"
echo "test:integration:server: dispatching to IC-MS at ${IC_MS_BASE_URL} and ID-MS at ${ID_MS_BASE_URL}" >&2
if [[ -z "${IC_MS_BEARER_TOKEN:-}" ]]; then
  echo 'test:integration:server: IC_MS_BEARER_TOKEN is not set: creates go out without a bearer token, and the IC-MS stub refuses them (401).' >&2
fi

# The kubeconfig is the one of the integration test cluster identity (GitHub #615): ./kubeconfig-test.yaml, or the one of the
# cluster NLP_MS_TEST_CLUSTER names, so a local server can run against a cluster beside the default one. The library is
# found next to this script; a setting it refuses stops the script before anything is started.
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd) || exit 1
# shellcheck source-path=SCRIPTDIR source=cluster-identity.sh
source "${SCRIPT_DIR}/cluster-identity.sh" || exit 1
export KUBECONFIG="${NLP_MS_TEST_KUBECONFIG}"
export PORT="$((10#$server_port))"
export NLP_MS_SESSION_DIR=./tmp/sessions
export TRANSPORT_TYPE=http
export QDRANT_URL=http://localhost:6335
export QDRANT_CAPABILITIES_COLLECTION=capabilities-policies
# The server exits at startup when its session directory does not exist, as in a fresh checkout.
mkdir -p "${NLP_MS_SESSION_DIR}"

exec node dist/mcp/server.js
