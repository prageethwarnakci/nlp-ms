## Context

See proposal.md for the motivation. The runs below were made on 2026-12-16.

**E1. What the issue recorded** (plugin image built from `main` at d49d99fe, kubectl v1.36.0, calls sent to `POST /execute`, no cluster): `get pods/p1 -o jsonpath-file=<token file>` returned the token text; `get pods --server=http://...` redirected kubectl; `get pods --kubeconfig=/dev/stdin` failed only because the runner's stdin is a socket. Whether the account's token can be sent to an `https` server of the caller's choosing was not run, here either.

**E2. Which output formats read a file** (kubectl v1.36.0 taken from the image the plugin's Dockerfile pins, stand-in API server, a marker file): `-o jsonpath-file=`, `-o templatefile=`, `-o go-template-file=` and `--template=<file> -o go-template-file` printed the file; `-o custom-columns-file=` read it and failed on its format. `templatefile` does not end in `-file`, so a rule that refuses `*-file` misses it.

**E3. A flag without a value before the command changes which word kubectl takes as the command.** `--ignore-not-found get exec p1` ended `error: unknown flag: --ignore-not-found See 'kubectl exec --help'`: kubectl had selected `exec`, where a reader that takes the flag for one without a value reads `get`. `--wait get delete pods p1` selected `delete`. kubectl looks the command up before it parses the flags, and takes a flag its root command does not know, written without `=`, to consume the next argument. Only `exec`'s own refusal of the flag stopped the first call.

**E4. The differential run.** Random argument vectors that the new checks accept, run with that kubectl against a stand-in API server, with a second server and a marker file among the values, and a manifest on stdin: 12,000 vectors of `kubectl_exec_command` and 3,000 of `kubectl_logs` (2,673 and 36 of them exit 0), made against the wider lists first built (which also had `-f -`, `--previous`, `--since` and `-c`); the lists were narrowed afterwards and the run repeated (E6). No marker text in any output, no request to the second server, no file written into the working directory, only `GET` and `DELETE` requests, and no usage text of a command other than `get`, `delete` or `logs`. The controls, run without the check, printed the marker and reached the second server. A scratch harness, not part of the change.

**E5. What the server sends.** The calls of `src/core/knowledge-ingestion-job.ts` use `-n`, `-l`, `--field-selector`, `-o jsonpath=...`, `--ignore-not-found=true` and `--wait=false` with `kubectl_exec_command`, and `--tail=<n>` with `kubectl_logs`. The plugin's tools are not offered to a model or an MCP client (design.md E1 of `restrict-kubectl-exec-command-to-get-and-delete`). Callers outside the repository were not surveyed.

**E6. The differential run on the lists as decided.** The same harness against the narrowed check: 12,000 accepted vectors of `kubectl_exec_command` (2,688 exit 0) and 3,000 of `kubectl_logs` (6 exit 0: with `--tail` the only flag, most random vectors name a container the stand-in does not have), 12,615 requests to the stand-in cluster, `GET` and `DELETE` only, none to the second server, no file written, no marker text; the controls fired again.

## Goals / Non-Goals

**Goals:** the tools take only the flags the app itself passes (the owner's decision); no flag of a caller's reads a file of the plugin pod, changes where kubectl connects or as whom, or writes into the pod; the server's calls pass unchanged.

**Non-Goals:** `kubectl_apply` and what a manifest may create (#659); narrowing what `get` and `delete` may name (the chart's role bounds it); who may call the plugin (#619); a re-check on a kubectl upgrade (#674).

## Decisions

### D1: A list of the flags that run, those the app passes

The owner's decision on issue #707, 2026-12-16: "the plugin's kubectl tools accept only the flags the app itself uses and refuse all others, although that ends calls by outside callers that use other flags." A list of refused flags is incomplete by construction: E2 shows a format the issue's own list would have missed, and each kubectl release can add a flag.

Read from E5, the app passes `-n`, `-o`, `-l`, `--field-selector`, `--ignore-not-found` and `--wait` to `kubectl_exec_command` and `--tail` to `kubectl_logs`. The long spelling of a listed flag is the same flag and runs too. `json`, `yaml`, `name` and `wide` are values of `-o`, a flag the app passes; the issue lists them, they read no file, and the app's own value, `jsonpath=`, is one of the five.

### D2: Only the namespace flag before the command

Because of E3. It is also what the tool did: of the allowed flags only `-n`/`--namespace` is a global flag, and a flag that is not global was already refused before the command. The lists of global flags, and the two-readings rule of the help flags, go.

### D3: Narrower than the issue's wording for `kubectl_logs`, and no `-f`

The issue's option 1 also listed `--previous`, `--since` and `-c`/`--container` for `kubectl_logs`. The app passes none of them, so under the decision they are refused; a container is still chosen by giving its name as an argument. `-f` is refused too, with `-` as well, although the tool's `stdin` was described with `delete -f -`: the app passes neither. The `stdin` input stays, so that the schema does not change, and no allowed call makes kubectl read it. Adding any of these back is one entry of a list, and the owner's to ask for.

### D4: A `--` and a call without a command are refused

Nothing needs `--` after `get` or `delete`. A call of only namespace flags ran nothing; refusing it makes "the tool runs `get` and `delete`" literal. `--help` is now a refused flag.

### D5: A `resource` that is a flag

Refused if it is not a string or starts with `-`, in the two tools that have one. A `namespace` needs no rule: it is passed after `-n`, where kubectl takes the next argument as the value whatever it starts with.

### D6: The options the issue gave

| | What it is | What it keeps | What it costs |
|--|--|--|--|
| **1 (decided and implemented)** | Lists of the flags that run; `resource` may not start with `-` | The app's calls; fails closed for every future flag | `--previous`, `--since`, `-c`, `-f`, `-A`, `--help`, `--show-labels`, `-w`, `--sort-by`, `--all` and every other flag stop working for a caller outside the repository |
| 2 | A list of refused flags and `*-file` formats | Every other flag | Cannot be complete (E2), and before the command it still needs the rule of D2 |
| 3 | No change, documented; the role is the boundary | Every call | The token read stays open, and the token works outside the pod |

## Risks / Trade-offs

- [Risk] A caller outside the repository uses a flag that is now refused. → Mitigation: the refusal lists what the tool takes, the changelog fragment is `breaking`, and adding a flag is one entry.
- [Risk] The checks read an argument differently from kubectl. → Mitigation: only the flags on the lists are read, every short one takes a value (the type does not allow another), and E4 ran the accepted vectors through kubectl. Not repeated on a later kubectl (#674).
- [Risk] The check is read as closing everything a caller can do. → Mitigation: it closes the routes through flags; `get` still prints whatever the account may read, `delete` still deletes what it may delete, and `kubectl_apply` applies any manifest the role permits (#659).

## Migration Plan

No data, schema, REST, MCP or chart change. Rollback is a revert.

## Open Questions

None. The decision is D1.
