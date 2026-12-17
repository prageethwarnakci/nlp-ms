#!/usr/bin/env bash
# cluster-users.sh: which runs on this machine are using an integration test cluster (GitHub #656). SOURCED, never run, after
# cluster-identity.sh (it reads NLP_MS_TEST_CLUSTER), by run-integration-tests.sh and teardown-cluster.sh.
#
# A Kind cluster name is shared by every checkout on the machine, so the record of who uses it is not kept in a checkout: one
# file per run, named by its pid, under $HOME/.cache/nlp-ms/test-cluster-users/<cluster>/. A record counts while the process
# it names is alive and started when the record says (so that a reused pid does not count). Nothing has to remove a record when
# its run ends, however it ends, and nothing does: a check that removed one it had judged stale could remove the record a new run
# with the same pid had just written over it. A stale record is small, is ignored, and is written over when its pid comes again.
#
# A record says whether its run is about to delete the cluster (deletes=yes). Two claims follow from that:
#   - a run that deletes (a fresh run, the teardown, the cleanup after a passing run) is refused while ANY other run is recorded;
#   - a run that only uses the cluster (--skip-cluster, and a fresh run once its new cluster exists) is refused while a
#     DELETING one is.
# Each records itself FIRST and looks for others SECOND. Of two that start together, at least one then sees the other (both may,
# and then both refuse); they cannot both miss each other, so no run can join a cluster that is being deleted, nor have the
# cluster deleted after it has joined. A run that cannot record itself would be invisible, so it is refused too.
#
# Not seen, so not protected: a run of a checkout without this file, a run of another user or with another HOME, a run in
# another PID namespace that shares this HOME (it is taken as ended), and a cluster kept after its run has ended.
#
# Functions:
#   cluster_users_claim_delete MODE FORCE   Record this script as about to delete. Return 0 when it may: it is recorded and no
#                                           other run is, or FORCE is true. Else say why and return 1.
#   cluster_users_claim_use MODE            Record this script as a user. Return 0 when it is recorded and no run deletes.
#   cluster_users_register MODE DELETES [PID]   Record PID (default: this script), DELETES being yes or no. Return 1, and say
#                                           so, when it cannot.
#   cluster_users_others [deleting]         Print one line per other live run (with deleting: per run that deletes). Return 0
#                                           when there is one (or it cannot tell).
#
# Written for bash 3.2, like cluster-identity.sh.

_cluster_users_dir() {
  printf '%s' "${HOME:-/tmp}/.cache/nlp-ms/test-cluster-users/${NLP_MS_TEST_CLUSTER}"
}

# _cluster_users_started PID: when the process started, in a form that is only compared for equality. /proc has it in clock
# ticks since boot, which no change of the clock moves; macOS has no /proc and ps prints the time. Nothing when neither says.
_cluster_users_started() {
  local pid=$1 stat fields
  if [[ -r /proc/$pid/stat ]]; then
    stat=$(cat "/proc/$pid/stat" 2> /dev/null) || return 0
    # Field 22 of the file; what follows the command name (which may hold spaces) starts at field 3.
    read -r -a fields <<< "${stat##*) }"
    printf '%s' "${fields[19]-}"
  else
    LC_ALL=C TZ=UTC0 ps -o lstart= -p "$pid" 2> /dev/null || true
  fi
}

# _cluster_users_alive PID STARTED: 0 while that process is running. kill -0 also fails for a process of another user, so /proc
# is asked then, or ps where there is none (stale records stay, so the common "no" must not start a process on Linux).
_cluster_users_alive() {
  local pid=$1 started=$2 now
  if ! kill -0 "$pid" 2> /dev/null; then
    if [[ -d /proc/$$ ]]; then
      [[ -d /proc/$pid ]] || return 1
    else
      ps -p "$pid" > /dev/null 2>&1 || return 1
    fi
  fi
  if [[ -z $started ]]; then return 0; fi
  now=$(_cluster_users_started "$pid")
  [[ -z $now || $now == "$started" ]]
}

cluster_users_register() {
  local mode=$1 deletes=$2 pid=${3:-$$} dir
  dir=$(_cluster_users_dir)
  # Written beside and renamed, so that no reader sees half a record.
  if ! {
    mkdir -p -- "$dir" &&
      printf 'mode=%s\ndeletes=%s\ndir=%s\nsince=%s\nstart=%s\n' "$mode" "$deletes" "$PWD" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(_cluster_users_started "$pid")" > "$dir/.$pid.tmp" &&
      mv -f -- "$dir/.$pid.tmp" "$dir/$pid"
  } 2> /dev/null; then
    printf 'cluster-users: cannot record this run in %s, so another run would not see it use the cluster %s. Make that directory writable.\n' "$dir" "$NLP_MS_TEST_CLUSTER" >&2
    return 1
  fi
  return 0
}

cluster_users_others() {
  local only=${1-} dir record pid key value mode deletes from since started line found=1
  dir=$(_cluster_users_dir)
  if [[ -d $dir && ( ! -r $dir || ! -x $dir ) ]]; then
    printf '  - unknown: the records in %s cannot be read\n' "$dir"
    return 0
  fi
  for record in "$dir"/*; do
    pid=${record##*/}
    # The test of the file also skips the pattern itself, left as it is when there is no record.
    case $pid in
      '' | 0* | *[!0-9]*) continue ;;
    esac
    if [[ $pid == "$$" || ! -f $record ]]; then continue; fi
    mode='' deletes='' from='' since='' started=''
    while IFS='=' read -r key value; do
      case $key in
        mode) mode=$value ;;
        deletes) deletes=$value ;;
        dir) from=$value ;;
        since) since=$value ;;
        start) started=$value ;;
        *) ;;
      esac
    done 2> /dev/null < "$record"
    if ! _cluster_users_alive "$pid" "$started"; then continue; fi
    # A record that does not say is taken as one that deletes.
    if [[ $only == deleting && $deletes == no ]]; then continue; fi
    found=0
    line="pid $pid: ${mode:-unknown run}, since ${since:-an unknown time}, started in ${from:-an unknown directory}"
    printf '  - %s\n' "${line//[[:cntrl:]]/?}"
  done
  return "$found"
}

_cluster_users_other_cluster='give this one a cluster of its own (NLP_MS_TEST_CLUSTER=<name> and the NLP_MS_TEST_*_PORT settings).'

cluster_users_claim_delete() {
  local mode=$1 force=$2 holders
  if ! cluster_users_register "$mode" yes && [[ $force != true ]]; then return 1; fi
  holders=$(cluster_users_others) || return 0
  printf "cluster-users: the Kind cluster '%s' is in use by another run on this machine:\n%s\n" "$NLP_MS_TEST_CLUSTER" "$holders" >&2
  if [[ $force == true ]]; then
    printf '  --force-delete-cluster was given: going on to delete it.\n' >&2
    return 0
  fi
  printf '  Nothing was deleted. Wait for that run to end (or stop it), or %s\n' "$_cluster_users_other_cluster" >&2
  printf '  If nothing needs the cluster, pass --force-delete-cluster to delete it all the same.\n' >&2
  return 1
}

cluster_users_claim_use() {
  local mode=$1 holders
  cluster_users_register "$mode" no || return 1
  holders=$(cluster_users_others deleting) || return 0
  printf "cluster-users: the Kind cluster '%s' is being deleted or replaced by another run on this machine:\n%s\n" "$NLP_MS_TEST_CLUSTER" "$holders" >&2
  printf '  Wait until it has finished deleting, or %s\n' "$_cluster_users_other_cluster" >&2
  return 1
}
