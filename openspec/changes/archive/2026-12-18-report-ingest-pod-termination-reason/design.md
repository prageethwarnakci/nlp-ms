## Decisions

**Only fixed words reach the caller.** A termination reason is Kubernetes' or the container runtime's text. The repo rule is that text we did not write reaches a caller only when it is bounded and fixed, so the reason is carried only when it is one of `OOMKilled`, `Error`, `Completed`, `ContainerCannotRun`, `DeadlineExceeded` and `StartError` (containerd's reason for a container that could not start, seen on a Kind 1.36 cluster). 
**Reasons are listed apart from the pods.** kubectl prints every pod's `<name>=<phase>`, then `|`, then every pod's reason in the same order, each ending with `;`. Pod names and phases are read only from the first part, which holds no reason text, and a reason is used only when the whole of it is a listed word, so no reason can add a pod or text of its own to the message. A reason that holds a `;` changes the number of reasons, and then none is used. Rejected: `<name>=<phase>/<reason>` per pod, where a reason holding `x=Failed` reads as another pod; and `-o json`, which would read the Job's environment, the document included, out of each pod.

**The worker's container is selected by name.** `containerStatuses` is ordered by name, so with a sidecar that an admission webhook injects, `containerStatuses[0]` can be the sidecar. On a real pod with a sidecar `aaa-sidecar`, `[0]` read `Completed` while the worker had been `OOMKilled`.

**`state.terminated`, not `lastState`.** The Job's pod has `restartPolicy: Never`, so the container never restarts; on a real OOM-killed pod `lastState` is `{}`.

## Risks / Trade-offs

[A client parses `<pod>=<phase>` out of the message] → The suffix is optional and starts with `/`; the changelog says so.

## Migration

None. Rolling back restores the old message.
