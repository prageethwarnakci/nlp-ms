## Why

`resolveIntent` reconciles an AI path and a deterministic path (alias and
specification matching against the knowledge base). The earlier change
`rename-regex-path-failed-warning` renamed `REGEX_PATH_FAILED` to
`DETERMINISTIC_PATH_FAILED` because the old name "leaks an implementation
detail into the public response contract", but it fixed the reason code only.
Thirteen warning sites (fourteen message strings, eleven distinct texts) still call that path
"regex" in the `message`, for example `LOCATION_DIVERGENCE` ("AI and regex
disagreed on location; ...") and `AI_PATH_FAILED` ("...the deterministic
regex path only."). The two sibling single-path warnings even disagree with
each other. This change finishes the rename for the response text.

## What Changes

- **BREAKING**: the `message` text of the `resolveIntent` warnings that name
  the non-AI path changes from "regex" to "deterministic". Affected reasons:
  `LOCATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`,
  `AI_VALUE_UNCORROBORATED`, `PREFERENCE_DIVERGENCE`, `OPERATION_DIVERGENCE`,
  `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_PATH_FAILED`. For example
  `AI and regex disagreed on targets (maxLatencyMs). AI values returned as authoritative.`
  becomes
  `AI and deterministic resolution disagreed on targets (maxLatencyMs). AI values returned as authoritative.`
  The full old-to-new table is in design.md. Anyone who matches on message
  text must update; the `reason` values are what to match on and they do not
  change.
- Prose only. No `reason`, `code` or `httpStatus` changes, no change to when a
  warning is emitted, no change to which warnings gate dispatch (the gate reads
  `reason`, not `message`), and every interpolated value in each message is
  kept. Warnings that were non-gating stay non-gating.
- `DETERMINISTIC_PATH_FAILED` is unchanged: its message already says
  "Deterministic resolution failed".
- One model-facing prompt line, `prompts/intent-resolution.md:37`, says target
  values come "from regex"; it now says "from the deterministic path". This is
  an instruction to the model, not response text, but it is the same leak and
  it is changed here so the vocabulary is consistent end to end.
- The user docs that quote the old messages are edited to match (the string
  only).
- The `intent-divergence-corroboration` spec describes the non-AI path as
  "regex" in prose and has no contract for the warning wording; both are
  fixed here.
- Not changed (see design.md Non-Goals): internal identifiers, logger text,
  code comments, the `resolution_path` values `'regex'` and `'regex-fallback'`,
  archived OpenSpec changes, `prds/done/`, `docs/CHANGELOG.md`, and real regex
  code.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `intent-divergence-corroboration`: two existing requirements describe the
  non-AI path as "regex" in their text and scenarios.
  - "AI remains authoritative regardless of corroboration status" is
    MODIFIED to say "deterministic path".
  - "Uncorroborated AI target/constraint values are flagged distinctly" has
    three scenario titles containing "regex". It is replaced by an equivalent
    requirement, "Uncorroborated AI target/constraint values are flagged with
    AI_VALUE_UNCORROBORATED" (REMOVED + ADDED), because the OpenSpec validator
    refuses a MODIFIED block that renames a scenario and refuses one title in
    both REMOVED and ADDED.
  - Also gains an ADDED requirement stating how the reconciliation warnings'
    `message` names the non-AI path, which no spec states today, so the rename
    has an explicit, testable contract.
  - The capability's Purpose paragraph also says "regex extraction"; a delta
    cannot change a Purpose, so it is edited directly at archive (task 6.5).

## Impact

- **Code**: `src/tools/intent-resolution.ts`, the message template at each of
  the 13 warning sites (lines 694-695, 860, 874, 941, 953, 1150, 1171, 1198,
  1593, 1769, 1898, 2136, 2161 on main at 38b889f1). Logger calls, comments and
  identifiers are untouched.
- **Prompt**: `prompts/intent-resolution.md:37`.
- **API contract**: REST `POST /api/v1/nlp/resolutions` and the MCP
  `resolveIntent` tool return the new text in `warnings[].message`. The tool
  input/output schemas are unchanged (`message` is a plain string). Any
  consumer that matches on the old message text breaks; matching on `reason`
  is unaffected.
- **Tests**: assertions on the old message text in the unit and integration
  files listed in tasks.md, plus a new unit test that pins each new template.
- **Docs**: `docs/nlp-natural-language-guide.md:211`,
  `docs/nlp-dev-cluster-commands.md:215` and `:1422`, `docs/ROADMAP.md:26`.
  The KB docs in the `examples/knowledgebase/im` submodule still call the
  non-AI path "regex" in prose, but none of the changed messages is quoted
  there verbatim (exact-fragment search of the whole KB), so nothing in them is
  stale. Rewording that prose is an optional follow-up in that separate repo
  (its own commit plus a submodule-pointer bump), as in the earlier rename.
- **Audit trail**: `resolutions.warnings` already holds the old message text
  for rows written before this change; those rows are not migrated.
- **Release notes**: changelog fragment of type `breaking`.
