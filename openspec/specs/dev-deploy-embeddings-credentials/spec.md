# dev-deploy-embeddings-credentials Specification

## Purpose
Defines how the dev deploy scripts give a dev cluster its embeddings credential. Every component that embeds can then read it, and no key value is written into a workload's spec.

## Requirements

### Requirement: The nlp.nu deploy writes the fallback key to the Secret and the URL to a chart value
When `OPENAI_API_KEY` is not set and both `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL` are set, `scripts/nlp-ms.nu`'s `main apply nlp-ms` SHALL:
- write the key into the `nlp-ms-secrets` Secret as `custom-embeddings-api-key`;
- pass the URL to Helm as `nlp-ms.ai.embeddings.baseURL`;
- pass neither `EMBEDDINGS_API_KEY` nor `EMBEDDINGS_BASE_URL` through `nlp-ms.extraEnv`.

When `OPENAI_API_KEY` is set, it SHALL write `openai-api-key` as before, pass `nlp-ms.ai.embeddings.baseURL` as empty, and ignore `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL`. When none of the three is set, it SHALL write an empty `openai-api-key` as before and print a warning that names all three variables.

The script SHALL NOT print any key value. `EMBEDDINGS_MODEL` and `EMBEDDINGS_DIMENSIONS` SHALL still go through `nlp-ms.extraEnv`, as before. When the fallback pair is used and either of them is set, the script SHALL print a warning that the KB-sync pod does not receive it and embeds with the provider's default model and dimensions.

#### Scenario: Fallback pair set
- **WHEN** `main apply nlp-ms` runs with `OPENAI_API_KEY` unset, `EMBEDDINGS_API_KEY=k` and `EMBEDDINGS_BASE_URL=https://embeddings.example.test`
- **THEN** the Secret it applies has `custom-embeddings-api-key` with value `k`, the Helm call has `--set-string nlp-ms.ai.embeddings.baseURL=https://embeddings.example.test`, no `nlp-ms.extraEnv` entry is named `EMBEDDINGS_API_KEY` or `EMBEDDINGS_BASE_URL`, and `k` appears in no Helm argument and in none of the script's output

#### Scenario: OpenAI key set
- **WHEN** `main apply nlp-ms` runs with `OPENAI_API_KEY` set and the fallback pair also set
- **THEN** the Secret has `openai-api-key` with the OpenAI key and no `custom-embeddings-api-key`, the Helm call sets `nlp-ms.ai.embeddings.baseURL` to empty, and no `nlp-ms.extraEnv` entry is named `EMBEDDINGS_API_KEY` or `EMBEDDINGS_BASE_URL`

#### Scenario: No embeddings credential
- **WHEN** `main apply nlp-ms` runs with none of `OPENAI_API_KEY`, `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL` set
- **THEN** the Secret has an empty `openai-api-key`, the script prints a warning naming the three variables, and the script continues past this check

#### Scenario: Fallback pair with a model override
- **WHEN** `main apply nlp-ms` runs with `OPENAI_API_KEY` unset, the fallback pair set, and `EMBEDDINGS_MODEL=m`
- **THEN** `nlp-ms.extraEnv` still has an entry `EMBEDDINGS_MODEL=m`, and the script prints a warning that the KB-sync pod does not receive `EMBEDDINGS_MODEL`

### Requirement: An incomplete fallback pair stops the nlp.nu deploy before it changes the cluster
When `OPENAI_API_KEY` is not set and exactly one of `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL` is set, `main apply nlp-ms` SHALL exit with an error that names the missing variable. It SHALL do so before it runs any `kubectl` or `helm` command that changes the cluster. A key without its URL would otherwise be sent to api.openai.com.

#### Scenario: Key without URL
- **WHEN** `main apply nlp-ms` runs with `OPENAI_API_KEY` unset, `EMBEDDINGS_API_KEY` set and `EMBEDDINGS_BASE_URL` unset
- **THEN** it exits non-zero with an error naming `EMBEDDINGS_BASE_URL`, and no `kubectl apply`, `kubectl create` or `helm upgrade` was run

#### Scenario: URL without key
- **WHEN** `main apply nlp-ms` runs with `OPENAI_API_KEY` unset, `EMBEDDINGS_BASE_URL` set and `EMBEDDINGS_API_KEY` unset
- **THEN** it exits non-zero with an error naming `EMBEDDINGS_API_KEY`, and no `kubectl apply`, `kubectl create` or `helm upgrade` was run
