## AGENTS.md Fits Codex's 32 KiB Instruction Budget

`AGENTS.md` was 46,602 bytes, and Codex loads only the first 32,768 bytes of it (its default `project_doc_max_bytes`), so every Codex review ran with a `Loaded only 32768 of 46602 bytes` warning and never saw the end of the Cross-Agent Review Protocol, the In-Session Subagent Delegation rules or the MCP vs Plugin boundary. Reference material now lives in `docs/` and `AGENTS.md` links to it, which brings the file to about 29,000 bytes, and a Codex run in the repository no longer prints the warning. The text moved word for word:

- the environment variables, the Dev Environment and Test Environment tables, the NLP curl commands, and the dev-cluster deployment and troubleshooting notes, to `docs/dev/dev-environment.md`;
- the Engram Persistent Memory Protocol, to `docs/dev/engram-memory-protocol.md`;
- the OpenSpec + Task Master Hybrid rule and the Task Master tag rule, to `docs/dev/openspec-task-master.md`;
- the cluster reuse flags, the memory-saving `SKIP_*` variables and the long-running test pattern, to a new section of `docs/dev/integration-testing-guide.md`.

`AGENTS.md` also points a reviewer at the PR review checklists in `CLAUDE.md`, which Codex does not load. A new unit test, `tests/unit/docs/agents-md-budget.test.ts`, fails when `AGENTS.md` is larger than 32,768 bytes, when a section whose rules a reviewer applies is no longer a heading in it, or when it names a `docs/` file that does not exist. Documentation and a test only; no code or API change.
