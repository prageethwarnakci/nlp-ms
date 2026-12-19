# ai-answer-keys Specification

## Purpose
The AI model's answer to `resolveIntent` must not carry a top-level key, or a key of its `entityConfidence`, that the
response contract does not allow, whether the AI resolved, flagged ambiguity or failed: an unknown key and a key the service
owns (a renegotiation reason, `sessionId`, `dispatch`) never reach the caller, the audit row or a log value. This capability
fixes which keys stay, what the removal leaves alone and the one bounded log line it writes (change
`trim-ai-answer-to-contract`). The checks on the values of the keys that stay belong to `ai-operation-object-shape`,
`ai-confidence-numbers` and `operation-ambiguity-candidates`.

## Requirements

### Requirement: The AI's answer keeps only the keys the response contract allows
When the AI's answer to `resolveIntent` is an object, the service SHALL remove, once and before any merge path reads the
answer, whether the AI resolved, flagged ambiguity or failed:
- every top-level key other than the keys of the tool's output schema that the intent-resolution prompt asks the AI to write:
  `resolved`, `refinementNeeded`, `ambiguous`, `candidates`, `guidance`, `operation`, `confidence`, `entityConfidence`,
  `requestBody`, `specification`, `constraints`, `targets`, `draftDetectedInNLP`, `warnings`, `errors` and
  `interpretedQuery`;
- every key of an `entityConfidence` object other than `location`, `serviceType` and `spec`. An AI-written `locationStatus`
  SHALL be removed by the requirement that removes it today, with its own log line, and SHALL NOT reach the response.

The removal SHALL NOT affect any key the service writes after it: the merge's, the dispatch gate's, the reasoning fields,
`sessionId`, `requestId`, a `verification` the service writes, and the deterministic grounding status. An answer that carries
only allowed keys SHALL reach the merge as the same object, and the removal SHALL write no log line for it. When the removal
changes anything, the service SHALL write one log line that names each removed key, bounded as an AI identifier (one line,
best-effort credential masking, at most `MAX_AI_IDENTIFIER_LENGTH` characters), with the type it held, lists at most 10 keys,
counts every removed key, and SHALL NOT log any value. This requirement SHALL NOT make any dispatch decision looser, and SHALL
NOT change any warning code, the tool's output schema or a REST path.

#### Scenario: An unknown top-level key does not reach the caller
- **WHEN** the AI's answer carries a top-level key the output schema does not name, such as `foo` or `verification`, on any
  path that returns the AI's object
- **THEN** the key appears in no response field and no audit write, and the response equals the response to the same answer
  without the key

#### Scenario: A key the service owns cannot be written by the AI
- **WHEN** the AI's answer carries `renegotiationNeeded`, `renegotiationReason`, `sessionId`, `requestId` or `dispatch`
- **THEN** the response carries the service's value for that key, or no such key where the service writes none, and the
  dispatch decision equals the one for the same answer without the key

#### Scenario: A key the service writes after ingress survives
- **WHEN** the AI's answer is honest and the service writes `dispatch`, `reasoning`, `requestId`, `sessionId`,
  `operationCandidates` or a renegotiation reason
- **THEN** each is in the response as the service wrote it

#### Scenario: An extra key on entityConfidence is removed
- **WHEN** the AI's `entityConfidence` carries a key other than its three numbers
- **THEN** the response's and the audit row's `entityConfidence` carry no such key, and its three numbers are those the
  answer had without it

#### Scenario: An honest answer is unchanged
- **WHEN** the AI's answer carries only the allowed keys, with an `entityConfidence` of three numbers
- **THEN** the merge receives the same object the parser made, and no line about removed keys is logged

#### Scenario: The log carries key names and types, never values
- **WHEN** the AI's answer carries an extra key whose value or name is credential-shaped or several thousand characters long
- **THEN** one log line names the key, bounded, with the type of its value; no value appears in any log call; and an answer
  with hundreds of extra keys produces one line listing at most 10 of them with the total count
