# OpenSpec and Task Master

**How new work starts (OpenSpec, not Task Master's `parse_prd`), and how to see every Task Master tag before answering what is pending.**

Moved from `AGENTS.md` (GitHub issue #387), which links here: Codex loads only
the first 32,768 bytes of `AGENTS.md`, so reference material lives in `docs/`.

## OpenSpec + Task Master Hybrid (2026-07-28)

`parse_prd` and `expand_task` are Task Master's *only* two task-creation
tools in this project's MCP surface (see below), and both make their own
paid LLM call to generate the task breakdown — confirmed as the dominant
cost driver in a session that spent ~30% of its budget on Task Master calls.

**New work now starts with OpenSpec, not `parse_prd`:**

1. Author the spec: `/opsx:propose "<description>"` (or `/opsx:explore` first
   if the idea needs thinking through). This writes
   `openspec/changes/<name>/{proposal,design,tasks}.md` for free — plain CLI,
   no extra AI round trip billed on top of the model's own generation.
2. Implement with `/opsx:apply` against that change's `tasks.md` checklist —
   this is sufficient for most work and costs nothing extra.
3. **Only if the work genuinely needs Task Master's dependency graph or
   `next_task` resolution** (long-running, multi-session, or with real
   task-ordering constraints), seed a Task Master tag directly from that
   `tasks.md` instead of calling `parse_prd`:
   ```bash
   node scripts/openspec-to-taskmaster.js <change-name> [--tag <tag-name>]
   ```
   This mechanically parses the `## N. Group` / `- [ ] N.M ...` checklist and
   writes the matching tag/task/subtask shape into `.taskmaster/tasks.json`
   — no LLM call. Refuses to run if the target tag already exists.
4. Once seeded, use Task Master's query/status tools (`get_tasks`,
   `next_task`, `set_task_status`, `update_subtask`) as normal — these are
   plain JSON reads/writes, not AI calls, and were never the cost problem.

`parse_prd`/`expand_task` aren't banned outright (existing `.taskmaster/docs/*-prd.txt`-driven
tags remain valid, untouched history), but avoid calling either just to
create a task list going forward — use the OpenSpec + script path above
instead.

## Task Master — Tags Are Invisible by Default

This project's `taskmaster-ai` MCP surface exposes only 7 tools (`get_tasks`,
`get_task`, `next_task`, `set_task_status`, `update_subtask`, `expand_task`,
`parse_prd`) — there is **no `list_tags`/`use_tag` tool**. `get_tasks` and
`next_task` silently scope to `.taskmaster/state.json`'s `currentTag`
(default `"master"`) whenever `tag` is omitted.

This repo keeps **one Task Master tag per initiative/PRD/OpenSpec change**.
Tasks living in a non-current tag are completely invisible to an untagged
`get_tasks` call — they will not show up as "pending" even though they are.

**Before answering any "what's pending" / "is X already planned" / "did we
already do Y" question:** enumerate every tag first, then query each relevant
one by name. Reading `.taskmaster/tasks/tasks.json` directly (below) is free
and exhaustive — prefer it over per-tag `get_tasks` MCP calls when you just
need to scan status, not mutate anything.

```bash
node -e "console.log(Object.keys(require('./.taskmaster/tasks/tasks.json')))"
```

Then call `get_tasks` (or `get_task`) once per tag of interest, passing
`tag: "<name>"` explicitly. Never treat a single untagged `get_tasks` call as
an exhaustive answer — it only reflects the current tag.
