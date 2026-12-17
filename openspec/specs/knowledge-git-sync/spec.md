# knowledge-git-sync Specification

## Purpose
Defines what the KB git-sync worker is given to run and what its exit status reports. A cluster that the server can embed on can also be synced, and a sync that ingested nothing is visible as a failure.

## Requirements

### Requirement: The KB-sync pod gets the server's embeddings configuration
The KB git-sync pod SHALL receive the same embeddings environment variables, with the same values or Secret references, as the nlp-ms server container for the same chart values. This applies both to the scheduled CronJob's pod and to the post-install/post-upgrade hook Job's pod.

The variables are:
- `EMBEDDINGS_PROVIDER`;
- `EMBEDDINGS_BASE_URL` (rendered when `ai.embeddings.baseURL` is set);
- `OPENAI_API_KEY` (from the Secret key `secrets.openai.keyName`, optional);
- `CUSTOM_EMBEDDINGS_API_KEY` (from the Secret key `secrets.customEmbeddings.keyName`, optional; when local embeddings are enabled, the local placeholder value instead);
- `CUSTOM_EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL` and `EMBEDDINGS_DIMENSIONS`, rendered under the same `ai.customEndpoint` and `localEmbeddings` conditions as for the server.

No variable SHALL appear twice in either container. Variables set only through `extraEnv` SHALL NOT be added to the KB-sync pod.

#### Scenario: Fallback endpoint configured through chart values
- **WHEN** the chart is rendered with `knowledgeSync.enabled=true`, one source, and `ai.embeddings.baseURL=https://embeddings.example.test`
- **THEN** the CronJob's container and the hook Job's container each have `EMBEDDINGS_BASE_URL=https://embeddings.example.test`, and `CUSTOM_EMBEDDINGS_API_KEY` from the Secret key `custom-embeddings-api-key`, marked optional

#### Scenario: Default values
- **WHEN** the chart is rendered with `knowledgeSync.enabled=true`, one source, and no embeddings values
- **THEN** both KB-sync containers have `EMBEDDINGS_PROVIDER=openai`, `OPENAI_API_KEY` and `CUSTOM_EMBEDDINGS_API_KEY` from optional Secret references, and no `EMBEDDINGS_BASE_URL`

#### Scenario: Local embeddings
- **WHEN** the chart is rendered with `knowledgeSync.enabled=true`, one source, and `localEmbeddings.enabled=true`
- **THEN** both KB-sync containers have the same `CUSTOM_EMBEDDINGS_BASE_URL`, `CUSTOM_EMBEDDINGS_API_KEY` and `EMBEDDINGS_DIMENSIONS` values as the server container, and no Secret reference for `CUSTOM_EMBEDDINGS_API_KEY`

#### Scenario: Custom endpoint with its own embeddings settings
- **WHEN** the chart is rendered with `knowledgeSync.enabled=true`, one source, `ai.customEndpoint.enabled=true`, `ai.customEndpoint.embeddingsBaseURL`, `ai.customEndpoint.embeddingsModel` and `ai.customEndpoint.embeddingsDimensions` set
- **THEN** both KB-sync containers have the same `CUSTOM_EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL` and `EMBEDDINGS_DIMENSIONS` values as the server container, and neither container has a duplicated variable name

#### Scenario: The server's embeddings variables are unchanged
- **WHEN** the chart is rendered with any of the value combinations above
- **THEN** the server container's set of embeddings variable names, values and Secret references is the same as before this change

### Requirement: A sync that ingested nothing exits non-zero
The KB git-sync worker SHALL print its run summary, unchanged in shape, to standard output and then exit with status 1 when the run ingested no file (`filesProcessed` is 0) and at least one file failed (`filesFailed` is greater than 0). Before exiting, it SHALL log one error line that carries the `requestId`, the source identifier, the number of failed files and the first failure's error message. It SHALL exit 0 when at least one file was ingested, including when other files failed, and when the run found no files to ingest. A run that ends with a thrown error SHALL still exit 1, as before.

#### Scenario: Every file fails
- **WHEN** a sync finds 11 files and each one fails with `Embedding service not available`
- **THEN** the worker prints a summary with `filesProcessed: 0` and `filesFailed: 11`, logs an error line naming the source and `Embedding service not available`, and exits with status 1

#### Scenario: Some files fail
- **WHEN** a sync ingests 10 files and 1 file fails
- **THEN** the worker prints the summary and exits with status 0

#### Scenario: Nothing to sync
- **WHEN** a sync finds no files under its base path
- **THEN** the worker prints a summary with `filesProcessed: 0` and `filesFailed: 0` and exits with status 0

#### Scenario: Every file is unchanged
- **WHEN** a sync finds files that are all already stored as their active version
- **THEN** the files count as processed, and the worker exits with status 0

#### Scenario: The Job reports the failure
- **WHEN** the worker runs as a Kubernetes Job and every file fails
- **THEN** the Job reaches the `Failed` condition instead of `Complete`
