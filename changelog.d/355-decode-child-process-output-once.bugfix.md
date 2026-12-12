## A Multi-Byte Character Split Between Two Chunks of kubectl or git Output Is Read Whole

Two readers of a child process's output now decode each stream with one UTF-8 decoder over all of its bytes, so a character split between chunks waits for its last byte:

- The agentic-tools plugin's kubectl runner, when it pipes a manifest to kubectl on stdin. `kubectl_apply` always does this. `kubectl_exec_command` does it when it is given `stdin`. Both kubectl's output and its error text are affected.
- The `git clone` that runs with a per-request token. Its error text, which a failed clone reports, is affected.

Before this change each chunk was decoded on its own as it arrived. Some characters take two to four bytes, for example `é`, `€`, CJK characters or emoji. When such a character's bytes fell on both sides of a chunk boundary, it became two or more replacement characters (U+FFFD), with no error. kubectl output with non-ASCII labels, annotations or data was the most exposed, especially large `-o json` or `-o yaml` output, which arrives in many chunks.

Unchanged:
- kubectl run without stdin already decoded its whole output at once.
- A command that fails still fails with the same message, and kubectl warnings are still ignored.
- Bytes that are not valid UTF-8 still become U+FFFD.

The same fix as for request bodies in issue #344. (GitHub issue #355.)
