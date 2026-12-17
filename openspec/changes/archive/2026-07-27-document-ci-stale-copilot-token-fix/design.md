## Context

`CLAUDE.md` already has a "Troubleshooting" pattern for CI/dev-cluster
gotchas (e.g. `integration-test (version)` failing on
`aiProvider.connected: false`, the `nlp-ms-secrets` Helm prune-on-upgrade
bug). Today's incident is a different symptom of a similar-but-distinct root
cause (the CI Copilot token, not just going stale, but being replaced as
CI's provider entirely) and doesn't fit as an edit to the existing entry —
it needs its own, since the fix differs (provider switch + workflow env
wiring, not just a token re-sync).

This is a documentation-only change: no code, no new capability, no runtime
behavior. There is no architecture decision to make here beyond "where does
this text go and what does it say" — flagged as trivial per the schema's own
guidance (design.md is only warranted for cross-cutting changes, new
dependencies, or real ambiguity, none of which apply). Included only because
the schema in use requires `design` before `tasks` unlocks.

## Goals / Non-Goals

**Goals:**
- Add one new Troubleshooting entry to `CLAUDE.md` documenting: symptom,
  root cause, fix applied, and how it was verified — matching the existing
  entries' format exactly (bold symptom line, **Root cause:**, **Fix:**
  with a shell block, verification note).

**Non-Goals:**
- No code changes (the actual fix already shipped in commit `d7863de4`).
- No changes to the existing `aiProvider.connected: false` entry — it stays
  as-is; this is an additional, separate entry for a different incident.

## Decisions

- **Placement**: immediately after the existing
  `integration-test (version)` / `aiProvider.connected: false` entry in
  `CLAUDE.md`'s Dev Environment section, since both are CI/AI-provider
  troubleshooting entries and a reader scanning that section should see them
  together. Alternative considered: a new top-level "CI Troubleshooting"
  section — rejected as unnecessary restructuring for one entry when the
  existing section already holds this style of content.
- **Format**: mirror the existing entry's exact structure (bold
  symptom/one-line summary, **Root cause:**, **Fix:** with a fenced shell
  block) rather than inventing a new style, for consistency and so it reads
  as part of the same reference rather than a one-off note.

## Risks / Trade-offs

- [Doc drift if the fix is later reverted or the token is rotated back to
  Copilot] → Mitigation: the entry states the fix as a decision with
  rationale (deepseek uses a separate `AI_PROVIDER_KEY`/`DEEPSEEK`-style
  credential, so it sidesteps this specific stale-Copilot-token problem
  entirely rather than depending on that same token staying fresh), not
  just a one-time incident report, so it stays accurate even if revisited
  later.
- [Confusion with the separate, still-open "deepseek 403" issue on the local
  dev cluster (corporate proxy MITM breaking TLS — see
  `project_corporate_proxy_ca_2026-07-25` memory)] → Mitigation: the new
  entry is explicit that this fix is about CI specifically (GitHub-hosted
  runners, not behind that proxy), not a claim that deepseek is
  unconditionally reliable everywhere.
