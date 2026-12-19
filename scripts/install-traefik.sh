#!/usr/bin/env bash
# Installs Traefik, the ingress controller of this repository's Kind clusters, on the cluster of the current kubeconfig
# (GitHub #608, OpenSpec change replace-ingress-nginx). Traefik reads the Ingresses of class `nginx` and their
# ingress-nginx annotations, so the product chart needs no change.
#
# The one place that pins the controller: the integration runner, `./nlp.nu apply ingress nginx --provider kind` (which
# `./nlp.nu setup` runs) and the Qdrant test-image workflow all run it. Needs kubectl and helm.
set -euo pipefail

TRAEFIK_CHART_VERSION=43.3.1
here=$(dirname -- "${BASH_SOURCE[0]}")

# ingress-nginx and Traefik cannot both hold port 80 of the node, so a cluster that runs ingress-nginx is left as it is.
controllers=$(kubectl get deployments,daemonsets --all-namespaces \
  -l app.kubernetes.io/name=ingress-nginx,app.kubernetes.io/component=controller \
  -o 'jsonpath={range .items[*]}{.kind}{" "}{.metadata.namespace}{"/"}{.metadata.name}{"\n"}{end}')
if [[ -n "$controllers" ]]; then
  cat >&2 <<EOF
This cluster runs the ingress-nginx controller, which is retired:
${controllers}
Traefik was not installed and nothing was changed. To switch, remove ingress-nginx and run this step again (the ingress is
down in between; the server's workloads and volumes are not touched):

  kubectl delete --ignore-not-found -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/controller-v1.15.1/deploy/static/provider/kind/deploy.yaml
  ./nlp.nu apply ingress nginx --provider kind

If it was installed with Helm, uninstall that release instead of the first command.
EOF
  exit 1
fi

helm upgrade --install traefik traefik \
  --repo https://traefik.github.io/charts \
  --version "$TRAEFIK_CHART_VERSION" \
  --namespace traefik --create-namespace \
  --skip-crds \
  --values "${here}/traefik-values.yaml" \
  --wait --timeout=300s

kubectl apply -f "${here}/traefik-ingressclass.yaml"

echo "Traefik serves the nginx ingress class (chart ${TRAEFIK_CHART_VERSION}); ingress-nginx is retired and is not installed."
