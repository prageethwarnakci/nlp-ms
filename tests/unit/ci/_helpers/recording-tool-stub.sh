#!/usr/bin/env bash
# Recording stand-in for kind, kubectl, docker, helm, npm and curl in the cluster-identity unit tests (GitHub #615).
# cluster-identity-harness.ts copies it under each of those names into a directory that comes first on PATH, so
# no real cluster tool runs.
#
# Every call appends one line to $STUB_CALLS: the name it was called by, then each argument, separated by U+001F
# (the format readStubCalls reads). Every call exits 0, except where a STUB_*_STATUS below says otherwise. What a call
# prints is decided by the environment:
#   STUB_KIND_CLUSTERS   the lines `kind get clusters` prints
#   STUB_DOCKER_IMAGES   the lines `docker images ...` prints
#   STUB_DOCKER_PS       the lines `docker ps ...` prints
#   STUB_PODS_OUTPUT     what `kubectl get pod ...` prints (default True: a Ready server pod)
#   STUB_KIND_CREATE_STATUS            the exit status of `kind create cluster` (default 0)
#   STUB_KIND_DELETE_STATUS            the exit status of `kind delete cluster` (default 0): non-zero makes a script run its fallback (GitHub #672)
#   STUB_KIND_GET_CLUSTERS_STATUS      the exit status of `kind get clusters` (default 0), whatever it printed (GitHub #681)
#   STUB_DOCKER_RMI_STATUS             the exit status of `docker rmi` (default 0): non-zero makes a script report an image it could not remove (GitHub #681)
#   STUB_DOCKER_IMAGE_STATUS           the exit status of `docker image inspect` (default 0): non-zero means the image is not on the host (GitHub #631)
#   STUB_DOCKER_PULL_FAILURES          how many of the first `docker pull <image>` calls exit 1 (default 0, GitHub #631)
#   STUB_DOCKER_SAVE_STATUS            the exit status of `docker save` (default 0)
#   STUB_DOCKER_ARCH                   what `docker version ...` prints (default amd64)
#   STUB_KIND_LOAD_IMAGE_STATUS        the exit status of `kind load docker-image` (default 0)
#   STUB_KIND_LOAD_ARCHIVE_STATUS      the exit status of `kind load image-archive` (default 0)
#   STUB_KUBECTL_CLUSTER_INFO_STATUS   the exit status of `kubectl cluster-info` (default 0)
#   STUB_KIND_EXPORT_STATUS            the exit status of `kind export kubeconfig` (default 0)
#   STUB_ON_KIND_DELETE                a command `kind delete cluster` runs before it returns: what happens during a delete
# `kind get nodes --name X` prints X-control-plane and curl prints {"success":true}; any other call prints nothing.
# An argument `-` (kubectl apply -f -) makes it read and discard its stdin, so a here-document writer is not killed.
# An argument `--config=<file>` (kind create cluster) makes it copy that file, as it is at the moment of the call, to
# $STUB_CALLS.config: a test can then check what the tool was handed, not only what is left behind afterwards.
set -u

tool="${0##*/}"
line="$tool"
for arg in "$@"; do line+=$'\037'"$arg"; done
printf '%s\n' "$line" >> "${STUB_CALLS:?STUB_CALLS is not set}"

for arg in "$@"; do
  case "$arg" in
    --config=*) if [[ -f ${arg#--config=} ]]; then cat "${arg#--config=}" > "${STUB_CALLS}.config"; fi ;;
    *) ;;
  esac
  if [[ $arg == "-" ]]; then
    cat > /dev/null
    break
  fi
done

if [[ -n ${STUB_ON_KIND_DELETE-} && "$tool ${1-} ${2-}" == "kind delete cluster" ]]; then
  bash --norc -c "$STUB_ON_KIND_DELETE"
fi

print_lines() {
  local text=$1
  if [[ -n $text ]]; then printf '%s\n' "$text"; fi
}

# How many calls named "<tool> <verb> <second>" the stubs have recorded so far, this one included.
calls_so_far() {
  grep -c "^$tool"$'\037'"$1"$'\037'"$2" "$STUB_CALLS" || true
}

case "$tool ${1-} ${2-}" in
  "kind get clusters") print_lines "${STUB_KIND_CLUSTERS-}"; exit "${STUB_KIND_GET_CLUSTERS_STATUS:-0}" ;;
  "kind get nodes") printf '%s-control-plane\n' "${4-}" ;;
  "docker images "*) print_lines "${STUB_DOCKER_IMAGES-}" ;;
  "docker ps "*) print_lines "${STUB_DOCKER_PS-}" ;;
  "kubectl get pod"*) printf '%s\n' "${STUB_PODS_OUTPUT-True}" ;;
  "curl "*) printf '%s\n' '{"success":true}' ;;
  "kind create cluster") exit "${STUB_KIND_CREATE_STATUS:-0}" ;;
  "kind delete cluster") exit "${STUB_KIND_DELETE_STATUS:-0}" ;;
  "kind export kubeconfig") exit "${STUB_KIND_EXPORT_STATUS:-0}" ;;
  "docker rmi "*) exit "${STUB_DOCKER_RMI_STATUS:-0}" ;;
  "docker image inspect") exit "${STUB_DOCKER_IMAGE_STATUS:-0}" ;;
  "docker pull "*) if (( $(calls_so_far pull "$2") <= ${STUB_DOCKER_PULL_FAILURES:-0} )); then exit 1; fi ;;
  "docker save "*) exit "${STUB_DOCKER_SAVE_STATUS:-0}" ;;
  "docker version "*) printf '%s\n' "${STUB_DOCKER_ARCH-amd64}" ;;
  "kind load docker-image") exit "${STUB_KIND_LOAD_IMAGE_STATUS:-0}" ;;
  "kind load image-archive") exit "${STUB_KIND_LOAD_ARCHIVE_STATUS:-0}" ;;
  "kubectl cluster-info "*) exit "${STUB_KUBECTL_CLUSTER_INFO_STATUS:-0}" ;;
  *) ;;
esac
exit 0
