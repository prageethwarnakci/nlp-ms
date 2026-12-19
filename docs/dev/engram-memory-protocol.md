# Engram Persistent Memory Protocol

**When to save an Engram memory, the format an architecture decision takes, and the checks before saving it.**

Moved from `AGENTS.md` (GitHub issue #387), which links here: Codex loads only
the first 32,768 bytes of `AGENTS.md`, so reference material lives in `docs/`.

Use Engram MCP for durable project knowledge.

## When to save

Call `mem_save` immediately after:

- an architecture or design decision is confirmed;
- a non-obvious implementation constraint is established;
- a configuration decision is accepted;
- a significant bug and its root cause are confirmed;
- an existing decision is superseded or retired.

Do not save tentative ideas, unverified assumptions, temporary output,
credentials, tokens, secrets, customer data, or complete source files.

## Required memory format

For every architecture decision, call `mem_save` with:

- `title`: a short searchable decision title beginning with a verb;
- `type`: `architecture`;
- `scope`: `project`;
- `topic_key`: a stable key in the form
  `architecture/<lowercase-hyphenated-subject>`;
- `content`: exactly the seven-field format below.

The `content` value must use this exact structure:

Project: <canonical project name from .engram/config.json>
Type: architecture-decision
Decision: <one clear sentence describing the accepted decision>
Reason: <one clear sentence explaining why>
Source: <repository-relative path to the authoritative source>
Status: <proposed|active|superseded|retired>
Verified: <YYYY-MM-DD>

Example:

Project: personal-order-service
Type: architecture-decision
Decision: Use PostgreSQL transactional outbox for domain events.
Reason: Database changes and event publication must commit atomically.
Source: docs/adr/ADR-004-transactional-outbox.md
Status: active
Verified: 2026-06-30

## Validation before saving

Before calling `mem_save`:

1. Call `mem_current_project`.
2. Confirm the project matches `.engram/config.json`.
3. Confirm that `Source` exists in the repository.
4. Use today's actual date for `Verified`.
5. Search Engram for the same `topic_key`.
6. If an earlier decision exists, do not silently duplicate it.
7. Mark the previous decision superseded when appropriate.
8. If `mem_save` reports conflict candidates, review them and use
   `mem_judge` before treating the new memory as authoritative.

Repository files and ADRs remain the source of truth. Engram is supporting
memory and must not override newer repository content.
