#!/usr/bin/env bash
# cluster-identity.sh: the one place that says which integration test cluster a script works on.
#
# GitHub issue #615, OpenSpec change make-test-cluster-identity-one-setting. SOURCED, never run:
#
#   source "<this directory>/cluster-identity.sh" || exit 1
#
# Sourced by run-integration-tests.sh, teardown-cluster.sh and start-local-server.sh, so that two runs on one machine (two worktrees, two agents) can each have
# a cluster of their own: a name, a kubeconfig, five host ports, an ingress URL and two image names, all from one setting
# each, and with nothing set exactly the values the project has always used (so CI is unchanged).
#
# Settings, read from the environment (an unset setting takes its default):
#
#   NLP_MS_TEST_CLUSTER        nlp-ms-test   Cluster name: 1 to 50 of a-z, 0-9 and -, starting and ending with a letter or digit, and not
#                                            ending with -agentic-tools: the images of a cluster x are x:test and x-agentic-tools:test,
#                                            so x-agentic-tools would share an image with x (two runs would retag and remove it). Nor
#                                            sessions, debug-ai or gitlab-export: scripts of this repository delete the files in
#                                            ./tmp/<that name>/, where this cluster keeps its kubeconfig and its Kind configuration.
#   NLP_MS_TEST_KUBECONFIG     (derived)     ./kubeconfig-test.yaml for the default name, else ./tmp/<name>/kubeconfig-test.yaml.
#                                            A path set here wins, but it must be named kubeconfig-test.yaml (the integration tests
#                                            refuse any other kubeconfig file name) and it must belong to the cluster, because a run
#                                            writes its kubeconfig there and its cleanup removes it: so it is either the file that
#                                            would be derived, or a file inside the cluster's own directory ./tmp/<name>/ at any depth
#                                            (the default cluster's is ./tmp/nlp-ms-test/), in the directory the script runs in or in
#                                            the repository root. Any other file may be another cluster's, such as the default
#                                            cluster's ./kubeconfig-test.yaml or a leftover value from another run, and is refused.
#                                            The path may not have a .. part; it is compared as written, once . parts and doubled
#                                            slashes are dropped (nlp-ms-615 does not own ./tmp/nlp-ms-615-b/). Empty counts as not set.
#                                            Symbolic links: every kubeconfig inside ./tmp/<name>/ gets the same check whether it is set
#                                            or derived (a derived path that a script exports and a child reads again as a setting gets
#                                            the same verdict): where its directory exists, it is resolved through the links and must
#                                            still be inside ./tmp/<name>/ (a link at ./tmp/<name> itself leads out however safe its
#                                            target looks, and a link that leads nowhere cannot be followed, so both are refused), and
#                                            the file may not itself be a link. Nothing needs to exist yet: a fresh run is accepted.
#                                            The one exception is the default cluster's own ./kubeconfig-test.yaml: it is today's file,
#                                            and it is accepted as it is, absent, a regular file or a link (a developer may keep it as a
#                                            link to the kubeconfig of a shared cluster; the runner and the teardown remove the link and
#                                            not what it leads to). Not seen, so outside what this guarantees: a hard link someone made
#                                            inside the directory to another cluster's file, a link made after the settings were read,
#                                            and where a link at the default cluster's own file leads.
#   NLP_MS_TEST_INGRESS_PORT   8180          Host port of the ingress (container port 80), and the port of the ingress URL.
#   NLP_MS_TEST_HTTPS_PORT     8443          Host port of container port 443.
#   NLP_MS_TEST_API_PORT       3100          Host port of container port 3000.
#   NLP_MS_TEST_JAEGER_PORT    16686         Host port of container port 16686.
#   NLP_MS_TEST_OTLP_PORT      4318          Host port of container port 4318.
#
# Each port is a whole number from 1 to 65535, written without a sign or a leading zero, and the five are pairwise different.
#
# Sourcing reads and checks the settings, then sets the variables below (plain shell variables: a script exports what its
# children need). The last four are derived, never read from the environment, so a stray NLP_MS_TEST_MCP_URL or MCP_URL
# cannot win. Sourcing prints nothing, starts no tool and writes no file. A setting that fails its check makes `source`
# return non-zero after a message on stderr that names the setting and the rule, so the caller must stop (`|| exit 1`).
#
# `run-integration-tests.sh --print-cluster-identity` prints them, this is its output with no setting:
#
#   NLP_MS_TEST_CLUSTER=nlp-ms-test
#   NLP_MS_TEST_KUBECONFIG=./kubeconfig-test.yaml
#   NLP_MS_TEST_INGRESS_PORT=8180
#   NLP_MS_TEST_HTTPS_PORT=8443
#   NLP_MS_TEST_API_PORT=3100
#   NLP_MS_TEST_JAEGER_PORT=16686
#   NLP_MS_TEST_OTLP_PORT=4318
#   NLP_MS_TEST_MCP_URL=http://nlp-ms.127.0.0.1.nip.io:8180
#   NLP_MS_TEST_IMAGE=nlp-ms-test:test
#   NLP_MS_TEST_AGENTIC_IMAGE=nlp-ms-test-agentic-tools:test
#   NLP_MS_TEST_KIND_CONFIG=./tmp/nlp-ms-test/kind-test.yaml
#
# The derived ones: NLP_MS_TEST_MCP_URL is http://nlp-ms.127.0.0.1.nip.io:<ingress port>; the images are <name>:test and
# <name>-agentic-tools:test (two runs share one Docker daemon, so their tags must differ: no name may end with -agentic-tools,
# because that is the only way two names can give the same tag); NLP_MS_TEST_KIND_CONFIG is where the Kind configuration of
# this cluster is rendered (./tmp/<name>/, so two clusters never share the file).
#
# Functions, for the script that sourced it:
#   cluster_identity_load                           Read, check and derive again (sourcing already did it once). It reads the
#                                                   variables it sets, so to derive again for another name unset
#                                                   NLP_MS_TEST_KUBECONFIG first: the kubeconfig derived before would count as set.
#   cluster_identity_print                          The KEY=value lines above.
#   cluster_identity_summary                        One line: name=... kubeconfig=... ingress=...
#   cluster_identity_render_kind_config [SRC [DST]] Write the Kind configuration of this cluster: the committed kind-test.yaml
#                                                   (next to this file) with its name: line and its five hostPort: lines
#                                                   replaced, to NLP_MS_TEST_KIND_CONFIG. With no setting the bytes are the
#                                                   committed file's. Refuses when a line it replaces is missing or occurs twice, and
#                                                   when the file or its directory is a symbolic link (a write would follow it).
#   cluster_identity_remove_rendered_config         Remove that file and ./tmp/<name>/ if it is then empty.
#   cluster_identity_env_prefix                     The settings that differ from the defaults, as NAME=value words with a
#                                                   trailing space, for a hint a user will paste (nothing with no setting).
#
# Written for bash 3.2 (macOS /bin/bash): no ${v,,}, no associative arrays, no mapfile, no [[ -v. It reads no unset variable,
# so it is safe under `set -u`, and it checks every step itself, so it does not depend on `set -e`.

# The values the project has always used. The renderer looks for these in the committed kind-test.yaml.
_NLP_MS_TEST_DEFAULT_CLUSTER='nlp-ms-test'
_NLP_MS_TEST_DEFAULT_INGRESS_PORT='8180'
_NLP_MS_TEST_DEFAULT_HTTPS_PORT='8443'
_NLP_MS_TEST_DEFAULT_API_PORT='3100'
_NLP_MS_TEST_DEFAULT_JAEGER_PORT='16686'
_NLP_MS_TEST_DEFAULT_OTLP_PORT='4318'
_NLP_MS_TEST_KUBECONFIG_FILE='kubeconfig-test.yaml'
_NLP_MS_TEST_KIND_CONFIG_FILE='kind-test.yaml'
_NLP_MS_TEST_INGRESS_HOST='nlp-ms.127.0.0.1.nip.io'
# What follows the name in the agentic image's repository (<name>-agentic-tools:test). CI builds the default cluster's two tags
# under these names, so the format cannot change; a cluster name may not end with this, so that two names never share a tag.
_NLP_MS_TEST_AGENTIC_SUFFIX='-agentic-tools'
# The ./tmp directories whose files a script of this repository deletes by name. A cluster that is not the default keeps its kubeconfig
# and its rendered Kind config in ./tmp/<name>/ (the default one only its Kind config, in ./tmp/nlp-ms-test/), so a cluster named after
# one of these would lose both files, the first two in the middle of its own run:
#   sessions       run-integration-tests.sh, once the cluster is up ("Prepare temp directories"):  rm -rf ./tmp/sessions/*
#   debug-ai       the same step:  find ./tmp/debug-ai -type f ! -name '*.jsonl' -delete  (src/evaluation/eval-runner.ts runs it too)
#   gitlab-export  scripts/export-to-gitlab.sh, before every build:  rm -rf "$STAGING", STAGING being $REPO_ROOT/tmp/gitlab-export
# One list, here: a name is in it because a script deletes its directory, and every such directory is in it
# (cluster-identity-runner-steps.test.ts runs those lines, and fails for a name that is wiped and not listed, or listed and not wiped).
# A kubeconfig that NLP_MS_TEST_KUBECONFIG puts inside one of these directories is refused too: it is not inside the directory of its own
# cluster, which is the only place an explicit kubeconfig may be (see _nlp_ms_test_check_kubeconfig_owner).
_NLP_MS_TEST_CLEANED_TMP_DIRS='sessions debug-ai gitlab-export'

# Where this file is, for the committed Kind configuration next to it.
_nlp_ms_test_self=${BASH_SOURCE[0]:-}
case $_nlp_ms_test_self in
  */*) _NLP_MS_TEST_LIBRARY_DIR=${_nlp_ms_test_self%/*} ;;
  *) _NLP_MS_TEST_LIBRARY_DIR=. ;;
esac
unset _nlp_ms_test_self

# _nlp_ms_test_refuse MESSAGE: print it on stderr and return 1.
_nlp_ms_test_refuse() {
  printf 'cluster-identity: %s\n' "$1" >&2
  return 1
}

# _nlp_ms_test_shown VALUE: VALUE as a message shows it, in quotes and with control characters masked.
_nlp_ms_test_shown() {
  printf "'%s'" "${1//[[:cntrl:]]/?}"
}

# _nlp_ms_test_abspath PATH: PATH as an absolute path with no . or .. part and no doubled or trailing slash, printed without a
# newline (a relative PATH is taken from the directory the caller is in). Purely lexical: no file is read, so a symlink is not
# followed and the case of a name is not folded. Bash 3.2 parameter expansion only, so it starts no tool.
_nlp_ms_test_abspath() {
  local rest=$1 out='' part
  case $rest in
    /*) ;;
    *) rest=${PWD:-$(pwd)}/$rest ;;
  esac
  while [[ -n $rest ]]; do
    case $rest in
      */*)
        part=${rest%%/*}
        rest=${rest#*/}
        ;;
      *)
        part=$rest
        rest=''
        ;;
    esac
    case $part in
      '' | .) ;;
      ..) out=${out%/*} ;;
      *) out=$out/$part ;;
    esac
  done
  printf '%s' "${out:-/}"
}

# The repository root: this file is tests/integration/infrastructure/cluster-identity.sh, three directories below it. The
# default cluster's kubeconfig is ./kubeconfig-test.yaml of the directory a script runs in, which for the runner is this one.
_NLP_MS_TEST_REPO_ROOT=$(_nlp_ms_test_abspath "${_NLP_MS_TEST_LIBRARY_DIR}/../../..")

# _nlp_ms_test_check_name VALUE: return 0 for 1 to 50 of a-z 0-9 -, not starting or ending with -.
_nlp_ms_test_check_name() {
  local value=$1
  case $value in
    '' | *[!abcdefghijklmnopqrstuvwxyz0123456789-]* | -* | *-) ;;
    *) if [[ ${#value} -le 50 ]]; then return 0; fi ;;
  esac
  _nlp_ms_test_refuse "NLP_MS_TEST_CLUSTER must be 1 to 50 characters: lowercase letters, digits and hyphens, starting and ending with a letter or digit (got $(_nlp_ms_test_shown "$value"))."
}

# _nlp_ms_test_check_agentic_suffix VALUE: return 0 unless the cluster name VALUE ends with -agentic-tools. The images of the
# cluster x are x:test and x-agentic-tools:test. Within one image the tag gives the name back, so two tags are equal only when
# one name is the other plus -agentic-tools: a cluster named x-agentic-tools would have the agentic image of x as its main
# image, and two runs on one Docker daemon would retag and remove each other's image. Refusing that ending makes every tag
# name one cluster (the default cluster's two tags stay as CI builds them: only nlp-ms-test-agentic-tools clashes with them).
_nlp_ms_test_check_agentic_suffix() {
  local value=$1 shorter
  case $value in
    *"$_NLP_MS_TEST_AGENTIC_SUFFIX")
      shorter=${value%"$_NLP_MS_TEST_AGENTIC_SUFFIX"}
      _nlp_ms_test_refuse "NLP_MS_TEST_CLUSTER must not end with $_NLP_MS_TEST_AGENTIC_SUFFIX: the image ${value}:test of this cluster would also be the agentic image of a cluster named ${shorter}, and two runs on one Docker daemon would retag and remove each other's image (got $(_nlp_ms_test_shown "$value"))."
      return 1
      ;;
    *) ;;
  esac
  return 0
}

# _nlp_ms_test_check_cleaned_dir VALUE: return 0 unless the cluster name VALUE is one of _NLP_MS_TEST_CLEANED_TMP_DIRS, the ./tmp
# directories whose files a script of this repository deletes by name (see there). The kubeconfig and the rendered Kind config of that
# cluster would be deleted: for sessions and debug-ai in the middle of its own run, because the runner cleans both out once the cluster
# is up. A name that only contains one of them is another directory and is accepted.
_nlp_ms_test_check_cleaned_dir() {
  local value=$1
  case " $_NLP_MS_TEST_CLEANED_TMP_DIRS " in
    *" $value "*)
      _nlp_ms_test_refuse "NLP_MS_TEST_CLUSTER must not be one of ${_NLP_MS_TEST_CLEANED_TMP_DIRS// /, }: scripts of this repository delete the files in ./tmp/<that name>/ (the runner does, once the cluster is up), where this cluster would keep its kubeconfig and its Kind configuration (got $(_nlp_ms_test_shown "$value"))."
      return 1
      ;;
    *) ;;
  esac
  return 0
}

# _nlp_ms_test_physical PATH: PATH, absolute and with no . or .. part, as the operating system resolves it: the longest part of it that is
# an existing directory is resolved with every symbolic link followed (cd -P and pwd -P, which are builtins, in a subshell), and what
# lies below that, which does not exist yet, stays as written. A symbolic link exists even when it leads nowhere (or to a file): it is not
# taken for a directory that is still to be made, which a run would create at the target of the link, perhaps in the directory of another
# cluster, but it is entered, which fails. Printed without a newline. Returns 1 when that directory cannot be entered.
_nlp_ms_test_physical() {
  local dir=$1 below='' real
  while [[ -n $dir && ! -d $dir && ! -L $dir ]]; do
    below=/${dir##*/}$below
    dir=${dir%/*}
  done
  real=$(CDPATH='' cd -P -- "${dir:-/}" 2> /dev/null && pwd -P) || return 1
  printf '%s' "${real%/}$below"
}

# _nlp_ms_test_refuse_kubeconfig NAME GIVEN HOW RULE: refuse the kubeconfig GIVEN of the cluster NAME, with RULE, which follows the name of the
# setting in the message. HOW is given when the caller set NLP_MS_TEST_KUBECONFIG and derived when it is unset and GIVEN is the path the library
# derived from the name: the message then says so, and what can be done, because the caller never wrote that path.
_nlp_ms_test_refuse_kubeconfig() {
  local name=$1 given=$2 how=$3 rule=$4 subject=NLP_MS_TEST_KUBECONFIG got remedy=''
  got="NLP_MS_TEST_CLUSTER='$name' and NLP_MS_TEST_KUBECONFIG=$(_nlp_ms_test_shown "$given")"
  if [[ $how == "derived" ]]; then
    subject='NLP_MS_TEST_KUBECONFIG (not set, so derived from NLP_MS_TEST_CLUSTER)'
    got="NLP_MS_TEST_CLUSTER='$name' and no NLP_MS_TEST_KUBECONFIG, which gives $(_nlp_ms_test_shown "$given")"
    remedy=' Remove or repair what is on that path, or set NLP_MS_TEST_CLUSTER to another name.'
  fi
  _nlp_ms_test_refuse "$subject $rule (got $got).$remedy"
}

# _nlp_ms_test_check_kubeconfig_links NAME GIVEN ABSOLUTE BASE HOW: ABSOLUTE, the absolute and normalised form of GIVEN (HOW: see above), lies
# inside the directory BASE/tmp/NAME. Return 0 unless a symbolic link leads it out of there: the file may not be a link, and the directory it
# lies in must, where it exists, resolve (every link followed, as it will when a tool opens the file) to a place inside BASE/tmp/NAME.
# BASE/tmp is resolved but NAME is not, so a link at NAME leads out however safe its target looks. What does not exist yet cannot be a link,
# and stands as written; a link that leads nowhere exists, cannot be followed and fails the check (_nlp_ms_test_physical). Looks only at the
# file system as it is now: a link made later is not seen.
_nlp_ms_test_check_kubeconfig_links() {
  local name=$1 given=$2 abs=$3 base=$4 how=$5 real realown
  if [[ -L $abs ]]; then
    _nlp_ms_test_refuse_kubeconfig "$name" "$given" "$how" 'must not be a symbolic link: it could lead to the kubeconfig of another cluster, which a run of this one would write over'
    return 1
  fi
  if ! real=$(_nlp_ms_test_physical "${abs%/*}") || ! realown=$(_nlp_ms_test_physical "$base/tmp"); then
    _nlp_ms_test_refuse_kubeconfig "$name" "$given" "$how" 'cannot be checked: a directory on its path exists but cannot be entered, or is a link that leads nowhere, so it is not known where it leads'
    return 1
  fi
  realown=${realown%/}/$name
  case $real in
    "$realown" | "$realown"/*) return 0 ;;
    *) ;;
  esac
  _nlp_ms_test_refuse_kubeconfig "$name" "$given" "$how" "must lie inside ./tmp/$name/ once symbolic links are followed: its directory resolves to $real, which is not inside $realown, so a link leads out of the directory of the cluster, perhaps to the files of another"
  return 1
}

# _nlp_ms_test_check_kubeconfig_owner NAME KUBECONFIG HOW: return 0 when KUBECONFIG, the kubeconfig of the cluster NAME, belongs to it. HOW is
# given when the caller set NLP_MS_TEST_KUBECONFIG, and derived when it is unset and KUBECONFIG is the path derived from the name: both are
# checked the same way, because a script that exports the derived path and a child that reads it again as a setting must agree, and because
# a link may already stand where the derived path leads (review CR-004). A run writes its kubeconfig there, and the cleanup after it (and
# teardown-cluster.sh) removes the file, so a value that names the file of another cluster (the default one, or the one of another name, as
# a variable left over in a shell can) would be written over and removed while that cluster's run may be using it. Instead of listing what
# is another cluster's, only what is this cluster's is accepted:
#   - the file an unset setting would give (./kubeconfig-test.yaml for the default cluster, else ./tmp/NAME/kubeconfig-test.yaml), or
#   - a file inside the directory ./tmp/NAME/, at any depth (the default cluster's directory is ./tmp/nlp-ms-test/).
# "./" is the directory the script runs in, and the repository root (the same directory for the runner). The path is compared as written
# once its . parts and doubled slashes are dropped, against the directory name followed by a slash (nlp-ms-615 does not own
# ./tmp/nlp-ms-615-b/); a .. part is refused, because the file system follows it through symbolic links, which a comparison of the text
# cannot do. Every file inside ./tmp/NAME/, the derived one of a cluster that is not the default among them, is checked for symbolic links
# where the file system has them (_nlp_ms_test_check_kubeconfig_links). The exception is the default cluster's own ./kubeconfig-test.yaml: it
# is today's file, which a developer may keep as a link to the kubeconfig of the shared cluster, and it is accepted without a look at the
# file system, as it always was (the runner and the teardown remove the link and not what it leads to; where a link leads cannot be read with
# builtins, so the only rule left would refuse every link). Not seen: a hard link inside ./tmp/NAME/ to the file of another cluster, which only
# someone who runs ln makes; a link made after the check; and where a link at the default cluster's own file leads.
_nlp_ms_test_check_kubeconfig_owner() {
  local name=$1 given=$2 how=$3 abs base own allowed derived
  case /$given/ in
    */../*)
      _nlp_ms_test_refuse_kubeconfig "$name" "$given" "$how" 'must not contain a .. part: the file system follows .. through symbolic links, which a comparison of the text cannot, so the file it names could be another cluster'\''s'
      return 1
      ;;
    *) ;;
  esac
  abs=$(_nlp_ms_test_abspath "$given")
  for base in "$(_nlp_ms_test_abspath .)" "$_NLP_MS_TEST_REPO_ROOT"; do
    base=${base%/}
    own=$base/tmp/$name
    if [[ $name == "$_NLP_MS_TEST_DEFAULT_CLUSTER" && $abs == "$base/$_NLP_MS_TEST_KUBECONFIG_FILE" ]]; then return 0; fi
    case $abs in
      "$own"/?*)
        if _nlp_ms_test_check_kubeconfig_links "$name" "$given" "$abs" "$base" "$how"; then return 0; fi
        return 1
        ;;
      *) ;;
    esac
  done
  allowed="lie inside ./tmp/$name/"
  derived=./tmp/$name/$_NLP_MS_TEST_KUBECONFIG_FILE
  if [[ $name == "$_NLP_MS_TEST_DEFAULT_CLUSTER" ]]; then
    allowed="be ./$_NLP_MS_TEST_KUBECONFIG_FILE or $allowed"
    derived=./$_NLP_MS_TEST_KUBECONFIG_FILE
  fi
  _nlp_ms_test_refuse "NLP_MS_TEST_KUBECONFIG must $allowed, the files of the cluster that NLP_MS_TEST_CLUSTER names: any other file may belong to another cluster (the default cluster's ./$_NLP_MS_TEST_KUBECONFIG_FILE, the kubeconfig in ./tmp/<another name>/), which a run of this one would write over and whose cleanup would remove it (got NLP_MS_TEST_CLUSTER='$name' and NLP_MS_TEST_KUBECONFIG=$(_nlp_ms_test_shown "$given")). Leave NLP_MS_TEST_KUBECONFIG unset to use $derived."
  return 1
}

# _nlp_ms_test_check_port SETTING VALUE: return 0 for a whole number from 1 to 65535 with no sign and no leading zero. A leading
# zero is refused because bash arithmetic would read 080 as octal; at most 5 digits keeps the comparison from overflowing.
_nlp_ms_test_check_port() {
  local setting=$1 value=$2
  case $value in
    '' | *[!0123456789]* | 0*) ;;
    *) if [[ ${#value} -le 5 && $value -le 65535 ]]; then return 0; fi ;;
  esac
  _nlp_ms_test_refuse "$setting must be a whole number from 1 to 65535, written without a sign or a leading zero (got $(_nlp_ms_test_shown "$value"))."
}

# _nlp_ms_test_expect_one LINE COUNT FILE: return 0 when COUNT is 1.
_nlp_ms_test_expect_one() {
  local line=$1 count=$2 file=$3
  if [[ $count -eq 1 ]]; then return 0; fi
  _nlp_ms_test_refuse "expected exactly one line '$line' in $file, found $count."
}

cluster_identity_load() {
  local IFS=$' \t\n'
  local name ingress https api jaeger otlp kubeconfig how pair setting value other
  local seen=''

  name=${NLP_MS_TEST_CLUSTER-$_NLP_MS_TEST_DEFAULT_CLUSTER}
  _nlp_ms_test_check_name "$name" || return 1
  _nlp_ms_test_check_agentic_suffix "$name" || return 1
  _nlp_ms_test_check_cleaned_dir "$name" || return 1

  ingress=${NLP_MS_TEST_INGRESS_PORT-$_NLP_MS_TEST_DEFAULT_INGRESS_PORT}
  https=${NLP_MS_TEST_HTTPS_PORT-$_NLP_MS_TEST_DEFAULT_HTTPS_PORT}
  api=${NLP_MS_TEST_API_PORT-$_NLP_MS_TEST_DEFAULT_API_PORT}
  jaeger=${NLP_MS_TEST_JAEGER_PORT-$_NLP_MS_TEST_DEFAULT_JAEGER_PORT}
  otlp=${NLP_MS_TEST_OTLP_PORT-$_NLP_MS_TEST_DEFAULT_OTLP_PORT}
  for pair in "NLP_MS_TEST_INGRESS_PORT=$ingress" "NLP_MS_TEST_HTTPS_PORT=$https" "NLP_MS_TEST_API_PORT=$api" \
    "NLP_MS_TEST_JAEGER_PORT=$jaeger" "NLP_MS_TEST_OTLP_PORT=$otlp"; do
    setting=${pair%%=*}
    value=${pair#*=}
    _nlp_ms_test_check_port "$setting" "$value" || return 1
    for other in $seen; do
      if [[ ${other#*=} == "$value" ]]; then
        _nlp_ms_test_refuse "${other%%=*} and $setting must differ: both are $value."
        return 1
      fi
    done
    seen="$seen $pair"
  done

  kubeconfig=${NLP_MS_TEST_KUBECONFIG-}
  if [[ -n $kubeconfig ]]; then
    if [[ ${kubeconfig##*/} != "$_NLP_MS_TEST_KUBECONFIG_FILE" ]]; then
      _nlp_ms_test_refuse "NLP_MS_TEST_KUBECONFIG must be a file named $_NLP_MS_TEST_KUBECONFIG_FILE, because the integration tests refuse any other kubeconfig file name (got $(_nlp_ms_test_shown "$kubeconfig"))."
      return 1
    fi
    how=given
  else
    how=derived
    if [[ $name == "$_NLP_MS_TEST_DEFAULT_CLUSTER" ]]; then
      kubeconfig=./$_NLP_MS_TEST_KUBECONFIG_FILE
    else
      kubeconfig=./tmp/$name/$_NLP_MS_TEST_KUBECONFIG_FILE
    fi
  fi
  # The path the library derived is checked like one that was set: a link may already stand at ./tmp/<name> or at the file (CR-004).
  _nlp_ms_test_check_kubeconfig_owner "$name" "$kubeconfig" "$how" || return 1

  # Every check passed: only now are the variables set, so a refusal leaves none half-set.
  # shellcheck disable=SC2034 # read by the script that sourced this file
  {
    NLP_MS_TEST_CLUSTER=$name
    NLP_MS_TEST_KUBECONFIG=$kubeconfig
    NLP_MS_TEST_INGRESS_PORT=$ingress
    NLP_MS_TEST_HTTPS_PORT=$https
    NLP_MS_TEST_API_PORT=$api
    NLP_MS_TEST_JAEGER_PORT=$jaeger
    NLP_MS_TEST_OTLP_PORT=$otlp
    NLP_MS_TEST_MCP_URL=http://${_NLP_MS_TEST_INGRESS_HOST}:${ingress}
    NLP_MS_TEST_IMAGE=${name}:test
    NLP_MS_TEST_AGENTIC_IMAGE=${name}${_NLP_MS_TEST_AGENTIC_SUFFIX}:test
    NLP_MS_TEST_KIND_CONFIG=./tmp/${name}/${_NLP_MS_TEST_KIND_CONFIG_FILE}
  }
  return 0
}

cluster_identity_print() {
  printf '%s=%s\n' \
    NLP_MS_TEST_CLUSTER "$NLP_MS_TEST_CLUSTER" \
    NLP_MS_TEST_KUBECONFIG "$NLP_MS_TEST_KUBECONFIG" \
    NLP_MS_TEST_INGRESS_PORT "$NLP_MS_TEST_INGRESS_PORT" \
    NLP_MS_TEST_HTTPS_PORT "$NLP_MS_TEST_HTTPS_PORT" \
    NLP_MS_TEST_API_PORT "$NLP_MS_TEST_API_PORT" \
    NLP_MS_TEST_JAEGER_PORT "$NLP_MS_TEST_JAEGER_PORT" \
    NLP_MS_TEST_OTLP_PORT "$NLP_MS_TEST_OTLP_PORT" \
    NLP_MS_TEST_MCP_URL "$NLP_MS_TEST_MCP_URL" \
    NLP_MS_TEST_IMAGE "$NLP_MS_TEST_IMAGE" \
    NLP_MS_TEST_AGENTIC_IMAGE "$NLP_MS_TEST_AGENTIC_IMAGE" \
    NLP_MS_TEST_KIND_CONFIG "$NLP_MS_TEST_KIND_CONFIG"
}

cluster_identity_summary() {
  printf 'name=%s kubeconfig=%s ingress=%s\n' "$NLP_MS_TEST_CLUSTER" "$NLP_MS_TEST_KUBECONFIG" "$NLP_MS_TEST_MCP_URL"
}

# cluster_identity_render_kind_config [SOURCE [DEST]]
# The source is read whole, with its last newline if it has one ($(...) would strip it), and split into lines by parameter
# expansion, so that every other byte is kept. A line that equals one of the six default lines is replaced, in one pass: a port
# that takes the default of another setting is therefore never replaced twice. Nothing is created before every check passed.
cluster_identity_render_kind_config() {
  local IFS=$' \t\n'
  local source_file=${1:-${_NLP_MS_TEST_LIBRARY_DIR}/${_NLP_MS_TEST_KIND_CONFIG_FILE}}
  local dest_file=${2:-$NLP_MS_TEST_KIND_CONFIG}
  local nl=$'\n'
  local text rest line ending dest_dir
  local out=''
  local n_name=0 n_ingress=0 n_https=0 n_api=0 n_jaeger=0 n_otlp=0

  if [[ ! -f $source_file || ! -r $source_file ]]; then
    _nlp_ms_test_refuse "cannot read the Kind configuration $source_file."
    return 1
  fi
  text=$(cat -- "$source_file"; printf x)
  rest=${text%x}

  while [[ -n $rest ]]; do
    case $rest in
      *"$nl"*)
        line=${rest%%"$nl"*}
        rest=${rest#*"$nl"}
        ending=$nl
        ;;
      *)
        line=$rest
        rest=''
        ending=''
        ;;
    esac
    case $line in
      "name: ${_NLP_MS_TEST_DEFAULT_CLUSTER}")
        line="name: ${NLP_MS_TEST_CLUSTER}"
        n_name=$((n_name + 1))
        ;;
      "    hostPort: ${_NLP_MS_TEST_DEFAULT_INGRESS_PORT}")
        line="    hostPort: ${NLP_MS_TEST_INGRESS_PORT}"
        n_ingress=$((n_ingress + 1))
        ;;
      "    hostPort: ${_NLP_MS_TEST_DEFAULT_HTTPS_PORT}")
        line="    hostPort: ${NLP_MS_TEST_HTTPS_PORT}"
        n_https=$((n_https + 1))
        ;;
      "    hostPort: ${_NLP_MS_TEST_DEFAULT_API_PORT}")
        line="    hostPort: ${NLP_MS_TEST_API_PORT}"
        n_api=$((n_api + 1))
        ;;
      "    hostPort: ${_NLP_MS_TEST_DEFAULT_JAEGER_PORT}")
        line="    hostPort: ${NLP_MS_TEST_JAEGER_PORT}"
        n_jaeger=$((n_jaeger + 1))
        ;;
      "    hostPort: ${_NLP_MS_TEST_DEFAULT_OTLP_PORT}")
        line="    hostPort: ${NLP_MS_TEST_OTLP_PORT}"
        n_otlp=$((n_otlp + 1))
        ;;
      *) ;;
    esac
    out=$out$line$ending
  done

  _nlp_ms_test_expect_one "name: ${_NLP_MS_TEST_DEFAULT_CLUSTER}" "$n_name" "$source_file" || return 1
  _nlp_ms_test_expect_one "    hostPort: ${_NLP_MS_TEST_DEFAULT_INGRESS_PORT}" "$n_ingress" "$source_file" || return 1
  _nlp_ms_test_expect_one "    hostPort: ${_NLP_MS_TEST_DEFAULT_HTTPS_PORT}" "$n_https" "$source_file" || return 1
  _nlp_ms_test_expect_one "    hostPort: ${_NLP_MS_TEST_DEFAULT_API_PORT}" "$n_api" "$source_file" || return 1
  _nlp_ms_test_expect_one "    hostPort: ${_NLP_MS_TEST_DEFAULT_JAEGER_PORT}" "$n_jaeger" "$source_file" || return 1
  _nlp_ms_test_expect_one "    hostPort: ${_NLP_MS_TEST_DEFAULT_OTLP_PORT}" "$n_otlp" "$source_file" || return 1

  case $dest_file in
    */*) dest_dir=${dest_file%/*} ;;
    *) dest_dir=. ;;
  esac
  if [[ -z $dest_dir ]]; then dest_dir=/; fi
  # The file is written with a redirect, which follows a link, even one that leads nowhere (the write creates its target): a link named
  # kind-test.yaml in the directory of a cluster to the kubeconfig of another would have that kubeconfig overwritten (review CR-004).
  if [[ -L $dest_file || -L $dest_dir ]]; then
    _nlp_ms_test_refuse "the Kind configuration $dest_file, or its directory $dest_dir, is a symbolic link, and a write would follow it, perhaps to the kubeconfig of another cluster: remove the link."
    return 1
  fi
  if ! mkdir -p -- "$dest_dir"; then
    _nlp_ms_test_refuse "cannot create the directory $dest_dir."
    return 1
  fi
  if ! printf '%s' "$out" > "$dest_file"; then
    _nlp_ms_test_refuse "cannot write the Kind configuration $dest_file."
    return 1
  fi
  return 0
}

cluster_identity_remove_rendered_config() {
  rm -f -- "$NLP_MS_TEST_KIND_CONFIG"
  rmdir -- "${NLP_MS_TEST_KIND_CONFIG%/*}" 2> /dev/null || true
  return 0
}

# cluster_identity_env_prefix: the settings that differ from the defaults, as NAME=value words each followed by a space, to put
# in front of a command in a hint (a re-run, a teardown): a pasted command without them would act on the default cluster, which
# another run may hold. Prints nothing when no setting differs, so the hint of a default run is unchanged. A kubeconfig is
# a setting only when it is not the one derived from the name.
cluster_identity_env_prefix() {
  local IFS=$' \t\n'
  local out='' derived quoted triple setting value default
  if [[ $NLP_MS_TEST_CLUSTER != "$_NLP_MS_TEST_DEFAULT_CLUSTER" ]]; then
    out="NLP_MS_TEST_CLUSTER=${NLP_MS_TEST_CLUSTER} "
    derived=./tmp/${NLP_MS_TEST_CLUSTER}/${_NLP_MS_TEST_KUBECONFIG_FILE}
  else
    derived=./${_NLP_MS_TEST_KUBECONFIG_FILE}
  fi
  if [[ $NLP_MS_TEST_KUBECONFIG != "$derived" ]]; then
    printf -v quoted '%q' "$NLP_MS_TEST_KUBECONFIG"
    out="${out}NLP_MS_TEST_KUBECONFIG=${quoted} "
  fi
  for triple in "NLP_MS_TEST_INGRESS_PORT $NLP_MS_TEST_INGRESS_PORT $_NLP_MS_TEST_DEFAULT_INGRESS_PORT" \
    "NLP_MS_TEST_HTTPS_PORT $NLP_MS_TEST_HTTPS_PORT $_NLP_MS_TEST_DEFAULT_HTTPS_PORT" \
    "NLP_MS_TEST_API_PORT $NLP_MS_TEST_API_PORT $_NLP_MS_TEST_DEFAULT_API_PORT" \
    "NLP_MS_TEST_JAEGER_PORT $NLP_MS_TEST_JAEGER_PORT $_NLP_MS_TEST_DEFAULT_JAEGER_PORT" \
    "NLP_MS_TEST_OTLP_PORT $NLP_MS_TEST_OTLP_PORT $_NLP_MS_TEST_DEFAULT_OTLP_PORT"; do
    read -r setting value default <<< "$triple"
    if [[ $value != "$default" ]]; then out="${out}${setting}=${value} "; fi
  done
  printf '%s' "$out"
}

cluster_identity_load
