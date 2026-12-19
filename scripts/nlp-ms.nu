#!/usr/bin/env nu

# The values an earlier setup wrote as the dispatch signing secret: constants anyone can guess. A cluster that still
# holds one gets a generated value (GitHub issues #426 and #500).
const OLD_DISPATCH_CONSTANTS = ["my-secret-token" "dev-dispatch-secret"]

# The restart a changed dispatch secret needs is recorded in the cluster as this annotation on the nlp-ms-secrets
# Secret (select-dispatch-token-secret), exactly as scripts/deploy-dev-complete.sh does.
const RESTART_PENDING_ANNOTATION = "nlp-ms.dev/restart-pending"

# The two fixed values an earlier setup wrote as the plugin tokens when none was set (GitHub #619): public in the repository, so
# a cluster that still holds one, in either key, gets a generated value on its first run (GitHub #640). This list is the only
# place they are written, and nothing uses them as a default. The two credentials of the agentic-tools plugin (the server's and
# the KB sync worker's) are Secret entries, never chart values: a chart value would make the chart render the Secret itself,
# and every nlp-ms.secrets.* value is blanked below so that it never does (the plugin pod reads them from the Secret this script
# writes). select-plugin-tokens chooses them: NLP_MS_DEV_PLUGIN_SERVER_TOKEN and NLP_MS_DEV_PLUGIN_WORKER_TOKEN override, else the
# value the cluster already holds, else a generated one, exactly as scripts/deploy-dev-complete.sh does.
const OLD_PLUGIN_TOKEN_CONSTANTS = ["dev-only-plugin-server-token-0123456789abcdef" "dev-only-plugin-worker-token-0123456789abcdef"]

# Chooses the dispatch signing secret the server signs confirmation tokens and verdicts with (GitHub issue #500;
# the same rules as select_dispatch_token_secret in scripts/deploy-dev-complete.sh, #426). In order:
#   1. `--dispatch-token-secret`, then NLP_MS_DISPATCH_TOKEN_SECRET: used as it is;
#   2. the nlp-ms-secrets Secret already holds a dispatch-token-secret that is not an old constant: kept. This script
#      writes the Secret again on every run, so a new random value each time would invalidate every confirmation token
#      and verdict issued before the re-run (it used to write the constant dev-dispatch-secret back every time);
#   3. otherwise a new `openssl rand -hex 32`.
# The value in the cluster is read with `kubectl get secret --ignore-not-found`: exit 0 and no output for a Secret (or
# key) that is not there. Any other failure (API server unreachable, forbidden, a value that is not base64) stops the
# script: treating it as "no Secret" would generate a new value over a good one.
# Returns {value, restart_pending}. restart_pending is true when the value differs from the one the server's pod has:
# the server reads it when its pod starts (an env var from a Secret is resolved at container start, and the chart rolls
# no pod when only that Secret changes), so the caller restarts the deployment after the Helm upgrade. It is also true
# when an earlier run wrote the Secret and did not finish the restart (the Secret still carries the annotation): the
# pending state lives in the cluster, not in this run. An annotation that cannot be read counts as pending (a restart
# does no harm). Never prints the value.
def select-dispatch-token-secret [explicit: string] {
    let explicit_value = if ($explicit | is-not-empty) { $explicit } else { $env.NLP_MS_DISPATCH_TOKEN_SECRET? | default "" }

    let read = (^kubectl --namespace nlp-ms get secret nlp-ms-secrets --ignore-not-found -o "jsonpath={.data.dispatch-token-secret}" | complete)
    # The cluster's value: null when it could not be read (or is not base64), "" when there is none.
    let existing = if $read.exit_code != 0 {
        null
    } else if ($read.stdout | is-empty) {
        ""
    } else {
        try { $read.stdout | decode base64 | decode utf-8 | str replace --regex '\n+$' '' } catch { null }
    }

    mut value = ""
    mut rotated = false
    if ($explicit_value | is-not-empty) {
        $value = $explicit_value
        $rotated = ($existing == null) or (($existing | is-not-empty) and $existing != $value)
        print "Dispatch secret: --dispatch-token-secret or NLP_MS_DISPATCH_TOKEN_SECRET"
    } else if $existing == null {
        error make --unspanned {msg: "Cannot read the dispatch secret from the nlp-ms-secrets Secret in the cluster (kubectl get secret failed, or the value is not base64): not generating a new one over a value that may be good. Check the cluster and retry, or pass --dispatch-token-secret or set NLP_MS_DISPATCH_TOKEN_SECRET"}
    } else if ($existing | is-not-empty) and not ($existing in $OLD_DISPATCH_CONSTANTS) {
        $value = $existing
        print "Dispatch secret: kept the one in the cluster (pass --dispatch-token-secret or set NLP_MS_DISPATCH_TOKEN_SECRET to change it)"
    } else {
        if ($existing | is-not-empty) {
            $rotated = true
            print $"(ansi yellow_bold)WARNING:(ansi reset) The dispatch secret in the cluster is an old constant anyone can guess: replacing it with a generated one \(the deployment restarts after the upgrade, and tokens and verdicts issued so far stop validating)"
        }
        let generated = (try { ^openssl rand -hex 32 | str trim } catch { "" })
        if not ($generated =~ '^[0-9a-f]{64}$') {
            error make --unspanned {msg: "Cannot generate the dispatch secret: openssl rand -hex 32 failed. Install openssl, or pass --dispatch-token-secret or set NLP_MS_DISPATCH_TOKEN_SECRET"}
        }
        $value = $generated
        print "Dispatch secret: generated (openssl rand -hex 32), kept in the cluster Secret for later runs"
    }

    # The Secret held no value for the server: if its deployment exists, the pod has another one. A failed read
    # counts as "exists": a restart does no harm.
    if (not $rotated) and ($existing == "") {
        let deployment = (^kubectl --namespace nlp-ms get deployment nlp-ms --ignore-not-found -o name | complete)
        if $deployment.exit_code != 0 or ($deployment.stdout | is-not-empty) {
            $rotated = true
            print $"(ansi yellow_bold)WARNING:(ansi reset) The nlp-ms deployment exists but the Secret held no dispatch secret: its pod has another value, so the deployment restarts after the upgrade"
        }
    }

    mut restart_pending = $rotated
    if not $rotated {
        let annotation_path = '{.metadata.annotations.nlp-ms\.dev/restart-pending}'
        let pending = (^kubectl --namespace nlp-ms get secret nlp-ms-secrets --ignore-not-found -o $"jsonpath=($annotation_path)" | complete)
        if $pending.exit_code != 0 {
            $restart_pending = true
        } else if ($pending.stdout | str trim) == "true" {
            $restart_pending = true
            print $"(ansi yellow_bold)WARNING:(ansi reset) An earlier run changed the dispatch secret and did not finish restarting nlp-ms: restarting it after the upgrade"
        }
    }

    {value: $value, restart_pending: $restart_pending}
}

# True when $value is a token the agentic-tools plugin accepts and the Secret can hold as it is: one line of 32 or more visible
# ASCII characters (0x21 to 0x7E: no space, control or non-ASCII character), the rule of packages/agentic-tools/src/auth.ts
# (MIN_TOKEN_LENGTH and VISIBLE_ASCII), with one difference: the plugin trims a value first and this refuses a space at either
# end (plugin_token_acceptable in scripts/deploy-dev-complete.sh). `$` matches only at the end of the text, and the class holds
# no line break, so a value with one is refused. Never prints the value.
def plugin-token-acceptable [value: string] {
    $value =~ '^[\x21-\x7e]{32,}$'
}

# The value of key $key of the nlp-ms-secrets Secret in the cluster, decoded: "" when the Secret or the key is not there
# (`kubectl get secret --ignore-not-found` gives exit 0 and no output for either), null when kubectl fails (API server
# unreachable, forbidden) or the value is not base64. The caller must not take null for "no value": generating one over a value
# that may be good would rotate a live credential. Bytes that decode from base64 but are not UTF-8 text are not a failed read: nushell's
# `decode utf-8` turns them into U+FFFD (measured on 0.112.2), so the value fails plugin-token-acceptable and the caller replaces it
# as it replaces any other value the plugin refuses, as the shell script does with the bytes. A trailing newline of the value is dropped:
# the plugin (auth.ts) and its caller (plugin-client.ts) trim a token, so `token` and `token` plus a newline are one credential,
# and nothing needs a restart. Never prints the value.
def read-cluster-secret-key [key: string] {
    let path = $"{.data.($key)}"
    let read = (^kubectl --namespace nlp-ms get secret nlp-ms-secrets --ignore-not-found -o $"jsonpath=($path)" | complete)
    if $read.exit_code != 0 {
        null
    } else if ($read.stdout | is-empty) {
        ""
    } else {
        try { $read.stdout | decode base64 | decode utf-8 | str replace --regex '\n+$' '' } catch { null }
    }
}

# A new plugin token: `openssl rand -hex 32`, 64 characters of 0-9a-f, different from $other (the other token, which may be
# empty). A value equal to $other is made again, three tries in all, so two generated tokens can never be equal: with openssl
# that does not happen in practice (2^-256), which is why a test with an openssl that repeats itself is the only way to reach
# it. "" when openssl exits non-zero (whatever it printed: a failed run is not randomness), makes a value of another shape (only the
# trailing line feeds are dropped, as the shell script's command substitution drops them: a value padded with spaces is refused in
# both), or keeps repeating $other (review CR-004). Never prints the value.
def generate-plugin-token [other: string] {
    for attempt in 1..3 {
        let result = (try { ^openssl rand -hex 32 | complete } catch { {exit_code: 1, stdout: ""} })
        if $result.exit_code != 0 {
            return ""
        }
        let candidate = ($result.stdout | str replace --regex '\n+$' '')
        if not ($candidate =~ '^[0-9a-f]{64}$') {
            return ""
        }
        if $candidate != $other {
            return $candidate
        }
    }
    ""
}

# Chooses one plugin token and returns it (choose_plugin_token in scripts/deploy-dev-complete.sh). $kind names it in the log
# ("server" or "worker"), $variable is the variable that overrides it, $override the value of that variable (may be empty),
# $existing the value the cluster holds for it (may be empty) and $other the other token as far as it is known (may be empty).
# In order: the override as it is; the cluster's value when plugin-token-acceptable passes it, it is not an old public string
# and it differs from $other (the two tokens must differ, and a value is not reused for one token when it is the other's);
# otherwise a generated one that differs from $other. One rare exception, found in review (CR-005): the server token is made before
# the worker's cluster value is looked at, so if openssl made it equal to that value (a one in 2^256 chance), the value is no longer
# reusable for the worker and the worker token is generated too: the pair stays two different valid tokens, and the only cost is a
# worker rotation that was not needed (changed is true). Prints which way it went, never a value. Stops when no value can be made.
def choose-plugin-token [kind: string, variable: string, override: string, existing: string, other: string] {
    if ($override | is-not-empty) {
        print $"Plugin ($kind) token: ($variable)"
        return $override
    }
    if ($existing | is-not-empty) {
        let old = ($existing in $OLD_PLUGIN_TOKEN_CONSTANTS)
        if (plugin-token-acceptable $existing) and (not $old) and ($existing != $other) {
            print $"Plugin ($kind) token: kept the one in the cluster \(set ($variable) to change it)"
            return $existing
        }
        if $old {
            print $"(ansi yellow_bold)WARNING:(ansi reset) The plugin ($kind) token in the cluster is one of the fixed values that used to be written in this repository, which anyone can read: replacing it with a generated one"
        } else if $existing == $other {
            print $"(ansi yellow_bold)WARNING:(ansi reset) The plugin ($kind) token in the cluster equals the other plugin token, which the plugin refuses: replacing it with a generated one"
        } else {
            print $"(ansi yellow_bold)WARNING:(ansi reset) The plugin ($kind) token in the cluster is not 32 or more visible ASCII characters on one line, which the plugin refuses: replacing it with a generated one"
        }
    }
    let generated = (generate-plugin-token $other)
    if ($generated | is-empty) {
        error make --unspanned {msg: $"Cannot generate the plugin ($kind) token: openssl rand -hex 32 failed, or made a value equal to the other token. Install openssl, or set NLP_MS_DEV_PLUGIN_SERVER_TOKEN and NLP_MS_DEV_PLUGIN_WORKER_TOKEN"}
    }
    print $"Plugin ($kind) token: generated \(openssl rand -hex 32), kept in the cluster Secret for later runs"
    $generated
}

# The two agentic-tools plugin tokens the dev cluster gets (GitHub #640; the same rules as select_plugin_tokens in
# scripts/deploy-dev-complete.sh). The script used to write two fixed strings, public in the repository, whenever the variables
# were unset, and the server token lets its holder run any plugin tool as the plugin's ServiceAccount. Each token is chosen by
# choose-plugin-token, the server's first, then the worker's, which cannot equal it: the override, else the value already in
# the cluster (kept, so a re-run changes nothing), else a new `openssl rand -hex 32`, as select-dispatch-token-secret does for the
# dispatch secret (GitHub #426, #500). A cluster still holding an old public string, or a value the plugin refuses, gets a new
# value on its first run, once. Both tokens pass the plugin's rule and differ, so the plugin accepts the pair (an override is
# checked by validate-plugin-tokens, which stays as a net).
# The cluster is read with `kubectl get secret --ignore-not-found`, one key at a time (read-cluster-secret-key). Any other
# failure stops the script, unless both variables are set: nothing then needs the cluster, and the read only tells whether a
# token changed, so a failed one counts as changed.
# Returns {server, worker, changed}. changed is true when the cluster held a value for a key and the one chosen differs from it,
# and when the Secret held no value for a key while the plugin's Deployment exists (its pod has another one).
# The running plugin and server read their tokens when their pods started (an env var from a Secret is resolved at container
# start, and the Secret is operator-owned, so the chart rolls no pod when it changes), so they keep the old ones until they
# restart. The script restarts nothing (GitHub #639 is closed as not planned: rotating an operator-owned Secret is an explicit
# restart): report-plugin-tokens-changed prints the two commands. A first run, and a run that keeps what the cluster holds, change
# nothing and print nothing about a restart. Never prints a token.
def select-plugin-tokens [] {
    let server_override = ($env.NLP_MS_DEV_PLUGIN_SERVER_TOKEN? | default "")
    let worker_override = ($env.NLP_MS_DEV_PLUGIN_WORKER_TOKEN? | default "")
    let server_read = (read-cluster-secret-key "plugin-server-token")
    let worker_read = (read-cluster-secret-key "plugin-worker-token")

    mut changed = false
    mut server_existing = ""
    mut worker_existing = ""
    if ($server_read != null) and ($worker_read != null) {
        $server_existing = $server_read
        $worker_existing = $worker_read
    } else {
        if ($server_override | is-empty) or ($worker_override | is-empty) {
            error make --unspanned {msg: "Cannot read the plugin tokens from the nlp-ms-secrets Secret in the cluster (kubectl get secret failed, or a value is not base64): not generating new ones over values that may be good. Check the cluster and retry, or set both NLP_MS_DEV_PLUGIN_SERVER_TOKEN and NLP_MS_DEV_PLUGIN_WORKER_TOKEN"}
        }
        $changed = true
        print $"(ansi yellow_bold)WARNING:(ansi reset) Cannot read the plugin tokens from the nlp-ms-secrets Secret in the cluster: the two variables are used, and it is not known whether the tokens changed"
    }

    let server = (choose-plugin-token "server" "NLP_MS_DEV_PLUGIN_SERVER_TOKEN" $server_override $server_existing $worker_override)
    let worker = (choose-plugin-token "worker" "NLP_MS_DEV_PLUGIN_WORKER_TOKEN" $worker_override $worker_existing $server)
    if (($server_existing | is-not-empty) and ($server_existing != $server)) or (($worker_existing | is-not-empty) and ($worker_existing != $worker)) {
        $changed = true
    }

    # The Secret held no value for a token: if the plugin's Deployment exists, its pod has some other one (it read it when it
    # started: the Secret was deleted, or lost the keys in a helm rollback), and the value chosen now is another again, which the
    # two constants of before never were (they were written back as they were). A failed read counts as "exists": a notice does
    # no harm. The same case as the dispatch secret's (select-dispatch-token-secret).
    if (not $changed) and ($server_read != null) and ($worker_read != null) and (($server_existing | is-empty) or ($worker_existing | is-empty)) {
        let deployment = (^kubectl --namespace nlp-ms get deployment nlp-ms-stack-agentic-tools --ignore-not-found -o name | complete)
        if $deployment.exit_code != 0 or ($deployment.stdout | is-not-empty) {
            $changed = true
            print $"(ansi yellow_bold)WARNING:(ansi reset) The nlp-ms-stack-agentic-tools deployment exists but the nlp-ms-secrets Secret held no value for a plugin token: the running plugin has other values, which it read when it started"
        }
    }
    {server: $server, worker: $worker, changed: $changed}
}

# Says what to restart when a plugin token changed (select-plugin-tokens): the plugin first, then the server, which holds the
# other end of the server token. Printed once right after the Secret is written and once more at the end of the run. It names
# the failure that waits until then and prints no token. The script restarts nothing itself.
def report-plugin-tokens-changed [] {
    print $"(ansi yellow_bold)WARNING:(ansi reset) The plugin tokens in the nlp-ms-secrets Secret changed. A pod reads its token when it starts, so the running plugin and server keep the old ones until they restart. If the worker token changed, the KB reconcile CronJob and new ingest Jobs, which read it when their pod starts, get 401 from the plugin until it restarts; if the server token changed, the server's calls get 401 while only one of the plugin and the server has restarted; and a replaced token that was public stays valid in the running plugin. This script restarts nothing. Restart the plugin first, then the server:"
    print "  kubectl --namespace nlp-ms rollout restart deployment/nlp-ms-stack-agentic-tools"
    print "  kubectl --namespace nlp-ms rollout restart deployment/nlp-ms"
}

# Stops when an entry of the Secret holds something that `kubectl create secret generic --from-env-file` does not
# store as it is, where `--from-literal` did (review CR-001 of PR #503 for deploy-dev-complete.sh). kubectl reads the
# file line by line, so: a newline in a value starts another entry (a blank line or a # line is dropped, so the value
# is cut; a line with a key and no value gets an empty value; a bare word takes its value from kubectl's own
# environment); a carriage return is stripped; a line of 64 KiB or more makes kubectl write a Secret with no data at
# all. (Invalid UTF-8 cannot get here: nushell cannot hold it in a string.) None of the values written here has any of
# these in practice, so a value that does is a mistake to fix at its source, not to store in a changed form. The error
# names the key, never the value.
def validate-secret-entries [entries: list<record<key: string, value: string>>] {
    for entry in $entries {
        if ($entry.value | str contains "\n") or ($entry.value | str contains "\r") {
            error make --unspanned {msg: $"The value for ($entry.key) holds a line break: kubectl --from-env-file would not store it as it is. Remove the line break \(a token or key is one line)"}
        }
        let bytes = ($"($entry.key)=($entry.value)" | into binary | bytes length)
        if $bytes >= 65000 {
            error make --unspanned {msg: $"The value for ($entry.key) is ($bytes) bytes: kubectl --from-env-file reads lines of up to 64 KiB, and a longer one empties the whole Secret"}
        }
    }
}

# Stops when a plugin token is not what the agentic-tools plugin accepts (GitHub #619; the same rules as
# validate_secret_entries in scripts/deploy-dev-complete.sh): 32 or more visible ASCII characters (0x21 to 0x7E: no space,
# control or non-ASCII character), and the two different. A pod that crashes at start is a worse place to learn it than here.
# The error names the key and the variable that sets it, never the value.
def validate-plugin-tokens [server: string, worker: string] {
    for token in [
        {key: "plugin-server-token", variable: "NLP_MS_DEV_PLUGIN_SERVER_TOKEN", value: $server}
        {key: "plugin-worker-token", variable: "NLP_MS_DEV_PLUGIN_WORKER_TOKEN", value: $worker}
    ] {
        if not (plugin-token-acceptable $token.value) {
            error make --unspanned {msg: $"The value for ($token.key) \(set by ($token.variable)) must be 32 or more visible ASCII characters \(no space, control or non-ASCII character): the agentic-tools plugin refuses to start with anything else. Use for example the output of openssl rand -hex 32"}
        }
    }
    if $server == $worker {
        error make --unspanned {msg: "plugin-server-token and plugin-worker-token hold the same value: the agentic-tools plugin refuses to start with two equal tokens (a worker credential equal to the server's would carry the server's reach). Set NLP_MS_DEV_PLUGIN_SERVER_TOKEN and NLP_MS_DEV_PLUGIN_WORKER_TOKEN to two different values"}
    }
}

# A filter for the Secret manifest on its way to `kubectl apply`: adds the restart-pending annotation to it when the
# restart is due, so the annotation is written by the same apply as the new value, with no window between them
# (`kubectl annotate --local` works on the manifest, without the cluster). Passes the manifest through as it is
# otherwise. The manifest holds the Secret values, so they travel in the pipe, never in an argument.
#
# The manifest is handed on as bytes (`into binary`), never as the string that `let manifest = $in` would make of it. nu writes a
# string value into an external command from a thread of its own, after drawing it with its `table` command, and with no
# terminal that command runs `tput` for the width: two processes started on that thread while this one starts the next stage
# of the pipeline (`kubectl apply`). Where a pipe is made close-on-exec in a second step (macOS), that stage can inherit the
# pipes of the `tput`; the thread then waits for an end of file the stage keeps from coming, `kubectl annotate` never sees the
# end of its stdin, and the run hangs for ever (GitHub #675). Bytes are written as they are: no `table`, no `tput`, and nothing
# is started on that thread.
def mark-restart-pending [pending: bool] {
    let manifest = ($in | into binary)
    if $pending {
        $manifest | ^kubectl annotate --local -f - $"($RESTART_PENDING_ANNOTATION)=true" --overwrite -o yaml
    } else {
        $manifest
    }
}

# Installs nlp-ms stack (MCP server, controller, and UI)
#
# API key precedence (matches the nlp-ms code in src/core):
#   LLM:        ANTHROPIC_API_KEY -> native Anthropic, provider=anthropic, Haiku model.
#               Otherwise AI_PROVIDER / AI_MODEL / AI_PROVIDER_KEY / AI_PROVIDER_BASE_URL.
#   Embeddings: OPENAI_API_KEY -> native OpenAI embeddings.
#               Otherwise EMBEDDINGS_API_KEY / EMBEDDINGS_BASE_URL (both, or neither) / EMBEDDINGS_MODEL / EMBEDDINGS_DIMENSIONS;
#               the key goes into nlp-ms-secrets and the URL into a chart value, never into extraEnv.
#
# Examples:
# > main apply nlp-ms --host nlp-ms.127.0.0.1.nip.io
# > main apply nlp-ms --enable-tracing true
def "main apply nlp-ms" [
    --stack-version = "0.44.0",  # Unused now that the stack chart is vendored locally at charts/nlp-ms-stack (kept so existing invocations don't break)
    --anthropic-api-key = "",
    --openai-api-key = "",
    --auth-token = "my-secret-token",
    --dispatch-token-secret = "",  # HMAC secret for signing dispatch confirmation tokens. Empty: NLP_MS_DISPATCH_TOKEN_SECRET, else the one already in the cluster's nlp-ms-secrets, else a generated one (issue #500)
    --ic-ms-bearer-token = "my-secret-token",  # Bearer token for the IC-MS proxy/dispatch path (stub only checks for a well-formed header, not a specific value)
    --id-ms-bearer-token = "my-secret-token",  # Bearer token for the ID-MS proxy/dispatch path (same as above)
    --ic-ms-base-url = "http://stub-ic-ms.stub-services.svc.cluster.local:3000",  # IC-MS base URL — points at the M3 stub by default; deploy it separately via `main deploy stubs`
    --id-ms-base-url = "http://stub-id-ms.stub-services.svc.cluster.local:3001",  # ID-MS base URL — same stub convention
    --provider = "anthropic",        # Fallback AI provider when ANTHROPIC_API_KEY is absent and AI_PROVIDER is unset
    --model = "claude-haiku-4-5-20251001",  # Default model when using Anthropic (cost-optimized Haiku)
    --ingress-enabled = true,
    --ingress-class = "nginx",
    --host = "nlp-ms.127.0.0.1.nip.io",
    --enable-tracing = false,
    --image-repository = "",         # Override the nlp-ms image repository (e.g. nlp-ms-dev-local for a locally built image)
    --image-tag = "",                # Override the nlp-ms image tag
    --image-pull-policy = "",        # Override the nlp-ms image pull policy (e.g. Never for local images)
    --agentic-tools-image-repository = "",  # Override the agentic-tools plugin image repository (e.g. nlp-ms-agentic-dev-tools-local). ghcr.io/prageethwarnak/nlp-ms-agentic-tools is a private package, so without this a fresh cluster with no imagePullSecret gets ImagePullBackOff (401) and helm's --wait times out.
    --agentic-tools-image-tag = "",         # Override the agentic-tools plugin image tag
    --agentic-tools-image-pull-policy = ""  # Override the agentic-tools plugin image pull policy (e.g. Never for local images)
] {

    # The server refuses every request that needs authentication when it has no token (GitHub #806), so a blank
    # --auth-token would set up a server nobody can use: stop before the first kubectl call.
    if ($auth_token | str trim | is-empty) {
        error make --unspanned {msg: "--auth-token is empty: the server refuses every request without a token. Pass a token, or leave the flag out to use the default"}
    }

    # ── Resolve API keys (optional; empty means not provided) ──────────
    let anthropic_key = if ($anthropic_api_key | is-not-empty) { $anthropic_api_key } else { $env.ANTHROPIC_API_KEY? | default "" }
    let openai_key = if ($openai_api_key | is-not-empty) { $openai_api_key } else { $env.OPENAI_API_KEY? | default "" }

    # ── LLM provider selection ─────────────────────────────────────────
    # ANTHROPIC_API_KEY wins: native Anthropic endpoint, provider=anthropic, Haiku model.
    # Otherwise fall back to a generic provider (e.g. DeepSeek) via AI_PROVIDER_* env vars.
    let use_anthropic = ($anthropic_key | is-not-empty)
    let llm_provider = if $use_anthropic { "anthropic" } else { $env.AI_PROVIDER? | default $provider }
    let llm_model = if $use_anthropic { $model } else { $env.AI_MODEL? | default "" }
    let ai_provider_key = if $use_anthropic { "" } else { $env.AI_PROVIDER_KEY? | default "" }
    let ai_provider_base_url = if $use_anthropic { "" } else { $env.AI_PROVIDER_BASE_URL? | default "" }

    # ── Embeddings selection ───────────────────────────────────────────
    # Mirrors select_embeddings_credentials in scripts/deploy-dev-complete.sh
    # (#324; OpenSpec change kb-sync-embeddings-fallback, design D4). nlp-ms
    # embeds with OPENAI_API_KEY when it is set, otherwise with
    # EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL (src/core/embedding-service.ts):
    #   1. OPENAI_API_KEY set: Secret key openai-api-key, and
    #      nlp-ms.ai.embeddings.baseURL pinned empty, because dev:deploy
    #      reuses this release's values;
    #   2. both EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL set: the key goes
    #      into the Secret as custom-embeddings-api-key and the URL into
    #      nlp-ms.ai.embeddings.baseURL. Neither goes through extraEnv, which
    #      only the server reads: the chart gives both to the server, its KB
    #      ingest Jobs and the KB-sync pod, and no key value lands in the
    #      Deployment's spec;
    #   3. only one of the two set: stop here, before the first kubectl call.
    #      A key without its URL would be sent to api.openai.com;
    #   4. none set: an empty openai-api-key, and a warning.
    # Never prints a key value.
    let use_openai_embeddings = ($openai_key | is-not-empty)
    let emb_key = if $use_openai_embeddings { "" } else { $env.EMBEDDINGS_API_KEY? | default "" }
    let emb_base_url = if $use_openai_embeddings { "" } else { $env.EMBEDDINGS_BASE_URL? | default "" }
    let emb_model = if $use_openai_embeddings { "" } else { $env.EMBEDDINGS_MODEL? | default "" }
    let emb_dimensions = if $use_openai_embeddings { "" } else { $env.EMBEDDINGS_DIMENSIONS? | default "" }
    let use_fallback_embeddings = ($emb_key | is-not-empty) and ($emb_base_url | is-not-empty)

    if (not $use_openai_embeddings) and (not $use_fallback_embeddings) {
        if ($emb_key | is-not-empty) {
            error make --unspanned {msg: "EMBEDDINGS_API_KEY is set but EMBEDDINGS_BASE_URL is not, and OPENAI_API_KEY is not set: without a base URL the key would be sent to api.openai.com. Set EMBEDDINGS_BASE_URL too, or set OPENAI_API_KEY"}
        }
        if ($emb_base_url | is-not-empty) {
            error make --unspanned {msg: "EMBEDDINGS_BASE_URL is set but EMBEDDINGS_API_KEY is not, and OPENAI_API_KEY is not set: no key would reach that endpoint. Set EMBEDDINGS_API_KEY too, or unset EMBEDDINGS_BASE_URL"}
        }
    }

    let embeddings_secret_entries = if $use_openai_embeddings {
        [{key: "openai-api-key", value: $openai_key}]
    } else if $use_fallback_embeddings {
        [{key: "custom-embeddings-api-key", value: $emb_key}]
    } else {
        [{key: "openai-api-key", value: ""}]
    }
    let embeddings_helm_flags = if $use_openai_embeddings {
        [--set-string "nlp-ms.ai.embeddings.baseURL="]
    } else if $use_fallback_embeddings {
        [--set-string $"nlp-ms.ai.embeddings.baseURL=($emb_base_url)"]
    } else {
        []
    }

    if $use_openai_embeddings {
        print "Embeddings: OPENAI_API_KEY, OpenAI's own endpoint (Secret key openai-api-key)"
        if (($env.EMBEDDINGS_API_KEY? | default "" | is-not-empty) or ($env.EMBEDDINGS_BASE_URL? | default "" | is-not-empty)) {
            print $"(ansi yellow_bold)WARNING:(ansi reset) EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL are ignored: OPENAI_API_KEY is set and wins"
        }
    } else if $use_fallback_embeddings {
        print "Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value nlp-ms.ai.embeddings.baseURL)"
        # EMBEDDINGS_MODEL / EMBEDDINGS_DIMENSIONS have no chart value yet
        # (design Non-Goals), so they still go through extraEnv below.
        for variable in ([[name value]; [EMBEDDINGS_MODEL $emb_model] [EMBEDDINGS_DIMENSIONS $emb_dimensions]] | where {|it| $it.value | is-not-empty }) {
            print $"(ansi yellow_bold)WARNING:(ansi reset) ($variable.name) is set: the server and its KB ingest Jobs get it through nlp-ms.extraEnv, but the KB-sync pod does not receive it and embeds with the provider's default model and dimensions"
        }
    } else {
        print $"(ansi yellow_bold)WARNING:(ansi reset) No embeddings key: set OPENAI_API_KEY, or both EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL. Embeddings will fail"
    }

    # ── Assemble pod env vars the nlp-ms code reads directly ───────────
    # The chart has no dedicated values field for AI_PROVIDER_BASE_URL /
    # EMBEDDINGS_MODEL / EMBEDDINGS_DIMENSIONS, so inject those (plus
    # tracing) via extraEnv. The embeddings key and base URL are NOT here:
    # see the embeddings selection above. AI_PROVIDER_KEY has its own secret value field
    # (secrets.aiProviderKey, set via --set below) and must NOT also go
    # through extraEnv — the chart's deployment.yaml already wires an
    # AI_PROVIDER_KEY env var from that secret, so adding a second one here
    # would define the same env var name twice on the container.
    # DISPATCH_TOKEN_SECRET / IC_MS_BEARER_TOKEN / ID_MS_BEARER_TOKEN are
    # NOT here for the same reason — they now come from the chart's own
    # secrets.dispatchToken / secrets.icMsBearerToken / secrets.idMsBearerToken
    # secretKeyRef wiring (see the out-of-band secret creation below).
    mut extra_env = []
    if $enable_tracing {
        $extra_env = ($extra_env | append [
            {name: "OTEL_TRACING_ENABLED", value: "true"}
            {name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "http://jaeger.observability.svc.cluster.local:4318/v1/traces"}
            {name: "OTEL_SERVICE_NAME", value: "nlp-ms-mcp"}
        ])
    }
    if ($ai_provider_base_url | is-not-empty) {
        $extra_env = ($extra_env | append {name: "AI_PROVIDER_BASE_URL", value: $ai_provider_base_url})
    }
    if ($emb_model | is-not-empty) {
        $extra_env = ($extra_env | append {name: "EMBEDDINGS_MODEL", value: $emb_model})
    }
    if ($emb_dimensions | is-not-empty) {
        $extra_env = ($extra_env | append {name: "EMBEDDINGS_DIMENSIONS", value: $emb_dimensions})
    }

    let extra_env_flags = ($extra_env | enumerate | each {|it|
        [
            --set $"nlp-ms.extraEnv[($it.index)].name=($it.item.name)"
            --set-string $"nlp-ms.extraEnv[($it.index)].value=($it.item.value)"
        ]
    } | flatten)

    let model_flag = if ($llm_model | is-not-empty) {
        [--set $"nlp-ms.ai.model=($llm_model)"]
    } else {
        []
    }

    let image_flags = if ($image_repository | is-not-empty) {
        [
            --set $"nlp-ms.image.repository=($image_repository)"
            --set $"nlp-ms.image.tag=($image_tag)"
            --set $"nlp-ms.image.pullPolicy=($image_pull_policy)"
        ]
    } else {
        []
    }

    let agentic_tools_image_flags = if ($agentic_tools_image_repository | is-not-empty) {
        [
            --set $"nlp-ms.plugins.agentic-tools.image.repository=($agentic_tools_image_repository)"
            --set $"nlp-ms.plugins.agentic-tools.image.tag=($agentic_tools_image_tag)"
            --set $"nlp-ms.plugins.agentic-tools.image.pullPolicy=($agentic_tools_image_pull_policy)"
        ]
    } else {
        []
    }

    # ── KB git-sync (PRD #1) ────────────────────────────────────────────
    # Replaces the external dot-ai-controller's GitKnowledgeSource sync
    # (silently ingests zero content for every doc despite reporting
    # success) with an in-repo CronJob worker. Only enabled when a git
    # token is available — the out-of-band secret creation below writes it
    # into nlp-ms-secrets before this same helm upgrade runs, since the
    # post-install hook Job fires as part of it.
    let git_token = $env.NLP_MS_GIT_TOKEN? | default ($env.GITHUB_TOKEN? | default "")
    let knowledge_sync_flags = if ($git_token | is-not-empty) {
        [
            --set "nlp-ms.knowledgeSync.enabled=true"
            --set-string "nlp-ms.knowledgeSync.sources[0].name=company-operations"
            --set-string "nlp-ms.knowledgeSync.sources[0].repository.url=https://github.com/prageethwarnak/im"
            --set-string "nlp-ms.knowledgeSync.sources[0].repository.branch=main"
            --set-string "nlp-ms.knowledgeSync.sources[0].repository.secretRef.name=nlp-ms-secrets"
            --set-string "nlp-ms.knowledgeSync.sources[0].repository.secretRef.key=git-token"
            --set-string "nlp-ms.knowledgeSync.sources[0].basePath=baseline/nlp-kb"
            --set-string $"nlp-ms.knowledgeSync.sources[0].schedule=0 */6 * * *"
        ]
    } else {
        []
    }

    # ── Out-of-band secret management ───────────────────────────────────
    # nlp-ms-secrets is owned by this kubectl apply, NOT Helm — every
    # nlp-ms.secrets.* Helm value below is deliberately forced empty so
    # Helm never renders/owns this Secret. Reconciled 2026-07-15 to match
    # scripts/deploy-dev-complete.sh exactly: the two scripts used to take
    # opposite approaches (this one had Helm render+own real secret values
    # via --set) applied to the SAME release over time, which is what
    # caused Helm's upgrade-time pruning to delete nlp-ms-secrets whenever
    # deploy-dev-complete.sh's empty-pinned upgrade ran next (see
    # docs/troubleshooting.md's "nlp-ms-secrets disappears" entry).
    kubectl create namespace nlp-ms --dry-run=client -o yaml | kubectl apply -f -

    # Optional corporate proxy CA (see .gitignore): present only on machines
    # behind a TLS-intercepting proxy (e.g. Netskope). This path (nlp.nu
    # main setup -> main apply nlp-ms) previously never wired the chart's
    # corporateCa.* values at all — only scripts/deploy-dev-complete.sh did
    # — so the deployed nlp-ms pod (and its KB-sync CronJob/Job) had no
    # NODE_EXTRA_CA_CERTS and every outbound AI/embedding call and KB git
    # clone failed with x509: certificate signed by unknown authority. No-op
    # when the file is absent, matching deploy-dev-complete.sh's pattern.
    mut corporate_ca_flags = []
    if ("corporate-ca.pem" | path exists) {
        (
            kubectl create configmap nlp-ms-corporate-ca
                --namespace nlp-ms
                --from-file=corporate-ca.pem=corporate-ca.pem
                --dry-run=client -o yaml
        ) | kubectl apply -f -
        $corporate_ca_flags = [
            --set "nlp-ms.corporateCa.configMapName=nlp-ms-corporate-ca"
            --set "nlp-ms.corporateCa.key=corporate-ca.pem"
        ]
    }

    # The values reach kubectl through a pipe (--from-env-file=/dev/stdin), never as arguments: a
    # `--from-literal=key=value` argument is readable with `ps` or /proc/<pid>/cmdline by other users on the machine
    # while kubectl runs (GitHub issue #500, as #426 for scripts/deploy-dev-complete.sh). A value must not hold a line
    # break, nor be 64 KiB or more: validate-secret-entries checks that first.
    let dispatch = select-dispatch-token-secret $dispatch_token_secret
    let plugin = select-plugin-tokens
    let plugin_server_token = $plugin.server
    let plugin_worker_token = $plugin.worker
    let secret_entries = ([
        {key: "git-token", value: $git_token}
        {key: "auth-token", value: $auth_token}
        {key: "anthropic-api-key", value: $anthropic_key}
    ] | append $embeddings_secret_entries | append [
        {key: "ai-provider-key", value: $ai_provider_key}
        {key: "dispatch-token-secret", value: $dispatch.value}
        {key: "ic-ms-bearer-token", value: $ic_ms_bearer_token}
        {key: "id-ms-bearer-token", value: $id_ms_bearer_token}
        {key: "plugin-server-token", value: $plugin_server_token}
        {key: "plugin-worker-token", value: $plugin_worker_token}
    ])
    validate-secret-entries $secret_entries
    validate-plugin-tokens $plugin_server_token $plugin_worker_token

    # The restart-pending annotation (when due) goes into the same apply, so a run that dies before the restart
    # leaves the restart recorded in the cluster (select-dispatch-token-secret).
    (
        ($secret_entries | each {|entry| $"($entry.key)=($entry.value)\n" } | str join)
        | kubectl create secret generic nlp-ms-secrets
            --namespace nlp-ms
            --from-env-file=/dev/stdin
            --dry-run=client -o yaml
        | mark-restart-pending $dispatch.restart_pending
        | kubectl apply -f -
    )

    # A plugin token that changed reaches the running plugin and server only when they restart, which this script leaves to
    # the person (select-plugin-tokens, GitHub #640): said here, and again at the end.
    if $plugin.changed {
        report-plugin-tokens-changed
    }

    # charts/nlp-ms-stack/Chart.yaml declares nlp-ms as a local file://..
    # dependency (so dev deploys always use this repo's current source, not
    # a stale published version), but the packaged .tgz file is gitignored
    # — regenerate it from local source on every apply.
    helm dependency update "./charts/nlp-ms-stack"

    (
        helm upgrade --install nlp-ms-stack
            "./charts/nlp-ms-stack"
            --set "nlp-ms.secrets.anthropic.apiKey="
            --set "nlp-ms.secrets.openai.apiKey="
            --set "nlp-ms.secrets.aiProviderKey="
            --set "nlp-ms.secrets.auth.token="
            --set "nlp-ms.secrets.dispatchToken.token="
            --set "nlp-ms.secrets.icMsBearerToken.token="
            --set "nlp-ms.secrets.idMsBearerToken.token="
            --set "nlp-ms.secrets.customEmbeddings.apiKey="
            --set "nlp-ms.secrets.pluginServerToken.token="
            --set "nlp-ms.secrets.pluginWorkerToken.token="
            --set $"nlp-ms.intent.dispatch.icMsBaseUrl=($ic_ms_base_url)"
            --set $"nlp-ms.intent.dispatch.idMsBaseUrl=($id_ms_base_url)"
            --set $"nlp-ms.ai.provider=($llm_provider)"
            ...$model_flag
            ...$embeddings_helm_flags
            --set $"nlp-ms.ingress.enabled=($ingress_enabled)"
            --set $"nlp-ms.ingress.className=($ingress_class)"
            --set $"nlp-ms.ingress.host=($host)"
            ...$extra_env_flags
            ...$image_flags
            ...$agentic_tools_image_flags
            ...$knowledge_sync_flags
            ...$corporate_ca_flags
            --namespace nlp-ms --create-namespace
            --wait --timeout 8m
    )

    # The server reads the dispatch secret from the nlp-ms-secrets Secret as an env var, resolved when its pod starts,
    # and the chart rolls no pod when only that Secret changes: restart it, or it keeps signing with the old value.
    # The Secret carries the restart-pending annotation until this succeeds, so a run that never gets here leaves the
    # restart to the next one.
    if $dispatch.restart_pending {
        print "Restarting nlp-ms so the server signs with the new dispatch secret..."
        let restart = (^kubectl --namespace nlp-ms rollout restart deployment/nlp-ms | complete)
        if $restart.exit_code != 0 {
            error make --unspanned {msg: $"Could not restart nlp-ms: the running server still has the old dispatch secret until its pod restarts. Restart it with: kubectl --namespace nlp-ms rollout restart deployment/nlp-ms \(the next run of this script also restarts it: the Secret keeps ($RESTART_PENDING_ANNOTATION))"}
        }
        let cleared = (^kubectl --namespace nlp-ms annotate secret nlp-ms-secrets $"($RESTART_PENDING_ANNOTATION)-" | complete)
        if $cleared.exit_code != 0 {
            print $"(ansi yellow_bold)WARNING:(ansi reset) Could not remove the ($RESTART_PENDING_ANNOTATION) annotation from the nlp-ms-secrets Secret: the next run restarts nlp-ms once more, which does no harm. Remove it with: kubectl --namespace nlp-ms annotate secret nlp-ms-secrets ($RESTART_PENDING_ANNOTATION)-"
        }
    }

    print $"nlp-ms is available at (ansi yellow_bold)http://($host)(ansi reset)"

    # Update .env with auth token and AI provider config for MCP clients.
    # dotenv-set (scripts/common.nu) replaces any existing line for each key
    # rather than appending, so repeated direct calls to `main apply nlp-ms`
    # (i.e. not via `main setup`, which wipes .env first) don't stack
    # duplicate export lines.
    dotenv-set NLP_MS_AUTH_TOKEN $auth_token
    if ($llm_provider | is-not-empty) {
        dotenv-set AI_PROVIDER $llm_provider
    }
    if ($llm_model | is-not-empty) {
        dotenv-set AI_MODEL $llm_model
    }
    if ($ai_provider_key | is-not-empty) {
        dotenv-set AI_PROVIDER_KEY $ai_provider_key
    }
    if ($ai_provider_base_url | is-not-empty) {
        dotenv-set AI_PROVIDER_BASE_URL $ai_provider_base_url
    }
    if ($emb_key | is-not-empty) {
        dotenv-set EMBEDDINGS_API_KEY $emb_key
    }
    if ($emb_base_url | is-not-empty) {
        dotenv-set EMBEDDINGS_BASE_URL $emb_base_url
    }
    if ($emb_model | is-not-empty) {
        dotenv-set EMBEDDINGS_MODEL $emb_model
    }
    if ($emb_dimensions | is-not-empty) {
        dotenv-set EMBEDDINGS_DIMENSIONS $emb_dimensions
    }

    if $enable_tracing {
        print $"Tracing enabled: Traces will be sent to (ansi yellow_bold)Jaeger in observability namespace(ansi reset)"
    }

    if $plugin.changed {
        report-plugin-tokens-changed
    }

}
