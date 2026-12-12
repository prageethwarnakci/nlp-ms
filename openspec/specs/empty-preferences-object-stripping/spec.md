# empty-preferences-object-stripping Specification

## Purpose
Guarantees a resolved `resolveIntent` request body never carries an empty
`context.preferences` object downstream to IC-MS, regardless of which
merge path (AI-only, regex-only, or both-succeeded) produced the result.

## Requirements

### Requirement: Empty preferences object is never present in a resolved request body
When the field-stripping pass that runs on every gated `resolveIntent`
result (before the dispatch confirmation token is signed) encounters a
`context.preferences` object that has no keys — whether because the AI
path emitted `preferences: {}` outright, or because stripping unknown keys
from a non-empty `preferences` object leaves it empty — the system SHALL
remove the `preferences` key from `context` entirely rather than leaving
an empty object in place. This SHALL apply independently of which
`mergeAIandRegexResultsInner` branch (AI-only-succeeded,
regex-only-succeeded, or both-succeeded) produced the result.

#### Scenario: AI-only branch emits an empty preferences object
- **WHEN** regex resolution fails entirely (e.g. `LOCATION_NOT_PROVIDED`)
  while the AI path resolves successfully and returns
  `context.preferences: {}`
- **THEN** the final resolved request body's `context` has no
  `preferences` key at all

#### Scenario: Both-succeeded branch emits an empty preferences object
- **WHEN** both the AI and regex paths resolve and the AI result's
  `context.preferences` is `{}` after `reconcilePreferencesFromRegex` runs
  (regex found no `preferredAccessTechnology` to fill in either)
- **THEN** the final resolved request body's `context` has no
  `preferences` key at all

#### Scenario: Stripping unknown keys empties an otherwise non-empty preferences object
- **WHEN** `context.preferences` contains only keys with no slot in the
  downstream schema (i.e. nothing other than `preferredAccessTechnology`)
- **THEN** after those unknown keys are stripped, the now-empty
  `preferences` object is also removed from `context`

#### Scenario: Preferences with a valid value is left untouched
- **WHEN** `context.preferences.preferredAccessTechnology` is set to a
  non-empty value
- **THEN** `context.preferences` is preserved unchanged
