# copilot-model-endpoint-routing Specification

## Purpose
Defines which GitHub Copilot API surface the `copilot` AI provider calls for
a configured model id, so models that Copilot only serves on one surface
reach a working endpoint instead of failing every AI call.

## Requirements

### Requirement: GPT-6 family models use the Responses API
When the `copilot` provider is configured with a model id beginning with
`gpt-6` (for example `gpt-6-luna`), the system SHALL send every AI request
for that model — plain generation and tool-calling alike — to Copilot's
`/responses` endpoint and SHALL NOT send any request for it to
`/chat/completions`.

#### Scenario: Plain generation with a gpt-6 model
- **WHEN** the provider is configured as `copilot` with `AI_MODEL=gpt-6-luna`
  and a request without tools is issued
- **THEN** the HTTP request goes to `https://api.githubcopilot.com/responses`

#### Scenario: Tool-calling with a gpt-6 model
- **WHEN** the provider is configured as `copilot` with `AI_MODEL=gpt-6-luna`
  and a request that includes tool definitions is issued (the AI tool-loop)
- **THEN** the HTTP request goes to `https://api.githubcopilot.com/responses`
- **AND** no request is made to `/chat/completions` for that model

#### Scenario: AI resolution succeeds instead of falling back to regex-only
- **WHEN** `resolveIntent` runs on a deployment configured with
  `AI_PROVIDER=copilot` and `AI_MODEL=gpt-6-luna`, and Copilot serves the
  model on `/responses`
- **THEN** the result carries no `AI_PATH_FAILED` warning attributable to
  `unsupported_api_for_model`

### Requirement: GPT-6 tool loops send reasoning inline, never by reference
When the `copilot` provider runs the multi-step AI tool loop with a model id
beginning with `gpt-6`, the system SHALL set the OpenAI provider options
`store` to `false` and `include` to contain `reasoning.encrypted_content`, so
that no request sent to Copilot contains an `item_reference` input item and
reasoning from earlier steps is sent inline. Copilot answers any `/responses`
request containing an `item_reference` with HTTP 503.

#### Scenario: Step that reasons and then calls a tool
- **WHEN** the provider is configured as `copilot` with `AI_MODEL=gpt-6-luna`
  and a tool-loop step returns a reasoning item followed by a function call,
  so a further step is needed
- **THEN** the next request to `/responses` contains no `item_reference`
  input item
- **AND** it carries the earlier reasoning item inline
- **AND** the loop completes instead of failing with `Service Unavailable`

#### Scenario: Provider options for the tool loop
- **WHEN** `toolLoop` runs for `copilot` with a `gpt-6*` model
- **THEN** the `generateText` call receives `providerOptions.openai.store ===
  false`
- **AND** `providerOptions.openai.include` contains
  `reasoning.encrypted_content`
- **AND** `providerOptions.openai.systemMessageMode` is still `system`

### Requirement: GPT-5 family routing is unchanged
For a `copilot` model id beginning with `gpt-5`, the system SHALL continue to
send plain generation to `/responses` and SHALL continue to send
tool-calling requests to `/chat/completions`. Adding GPT-6 routing SHALL NOT
change this behavior.

#### Scenario: gpt-5 plain generation
- **WHEN** the provider is configured as `copilot` with a `gpt-5*` model and
  a request without tools is issued
- **THEN** the HTTP request goes to `https://api.githubcopilot.com/responses`

#### Scenario: gpt-5 tool-calling
- **WHEN** the provider is configured as `copilot` with a `gpt-5*` model and
  a request with tools is issued
- **THEN** the HTTP request goes to
  `https://api.githubcopilot.com/chat/completions`

### Requirement: Other model families are unchanged
For a `copilot` model id that begins with neither `gpt-5` nor `gpt-6`, the
system SHALL keep its existing routing: `claude-*` ids to Copilot's
Anthropic-compatible `/v1/messages` surface, and all other ids to
`/chat/completions`.

#### Scenario: Non-GPT-5/6 OpenAI-family model
- **WHEN** the provider is configured as `copilot` with `AI_MODEL=gpt-4o`
- **THEN** requests go to `https://api.githubcopilot.com/chat/completions`
  and none go to `/responses`

#### Scenario: Tool-loop provider options outside the gpt-6 family
- **WHEN** `toolLoop` runs for `copilot` with a `gpt-5*`, `gpt-4o` or
  `claude-*` model, or for any provider other than `copilot`
- **THEN** the `generateText` call's `providerOptions.openai` contains neither
  `store` nor `include`

#### Scenario: Calls that cannot reference earlier reasoning
- **WHEN** the single-turn `sendMessage` call or the tool-loop wrap-up call
  runs for `copilot` with a `gpt-6*` model
- **THEN** its provider options are unchanged (no `store`, no `include`)

#### Scenario: Claude model
- **WHEN** the provider is configured as `copilot` with a `claude-*` model
- **THEN** requests go to `https://api.githubcopilot.com/v1/messages`
