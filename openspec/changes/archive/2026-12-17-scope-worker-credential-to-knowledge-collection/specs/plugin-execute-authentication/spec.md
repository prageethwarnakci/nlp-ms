## ADDED Requirements

### Requirement: The worker token reaches only the knowledge base collection
While authentication is enforced, the plugin SHALL run a tool for the worker token only when the tool takes no collection (`knowledge_chunk`) or its `collection` argument is exactly the string `knowledge-base`. The allowed name SHALL be a constant in the plugin's code, not read from configuration or from the request. A call from the worker token to any other worker tool with a different, missing or non-string `collection` SHALL be answered with HTTP 403 and the same fixed body as a refused tool, and no tool code SHALL run. The plugin SHALL log each such denial with the caller class and the tool name, and SHALL NOT log the collection name or any other part of the request. The server token, and any caller while authentication is switched off, SHALL NOT be limited by collection.

#### Scenario: The worker token writes to another collection
- **WHEN** a client holding the worker token invokes `vector_delete`, `vector_update_payload`, `vector_store` or `collection_initialize` with `collection: "capabilities"`
- **THEN** the plugin answers 403 and the collection is unchanged

#### Scenario: The worker token reads another collection
- **WHEN** a client holding the worker token invokes `vector_query` or `vector_list` with a collection other than `knowledge-base`
- **THEN** the plugin answers 403 and returns no point of that collection

#### Scenario: A collection argument that is not the exact name
- **WHEN** a client holding the worker token invokes a collection tool with no `collection`, with a non-string one, or with a string that differs from `knowledge-base` in any character
- **THEN** the plugin answers 403

#### Scenario: The knowledge workers
- **WHEN** the ingest Job, the KB sync or the KB reconcile worker runs with the worker token
- **THEN** none of its calls is refused

#### Scenario: The server token on another collection
- **WHEN** a client holding the server token invokes a vector tool on any collection
- **THEN** the plugin runs it

## MODIFIED Requirements

### Requirement: The credential decides which tools its holder may invoke
While authentication is enforced, that is unless it is switched off with `AGENTIC_TOOLS_AUTH_DISABLED=true` ("The plugin starts closed"), the plugin SHALL let the holder of the server token invoke every tool it exposes. With authentication switched off it SHALL let any caller invoke every tool it exposes. It SHALL let the holder of the worker token invoke only `vector_query`, `vector_delete`, `vector_update_payload`, `vector_store`, `vector_list`, `knowledge_chunk` and `collection_initialize`, a fixed list in the plugin's code that is not read from configuration or from the request, so a tool added to the plugin later is refused to the worker token until the list is changed. A `hook: "invoke"` request from the worker token for any other tool name, a tool the plugin does not have included, SHALL be answered with HTTP 403 and a fixed body that does not repeat the tool name, and no tool code SHALL run. The plugin SHALL log each such denial, and in that line SHALL name the tool only when it is one of the plugin's registered tool names; for any other string it SHALL log a fixed category and nothing the caller sent, because the caller may have put a credential there. A `hook: "describe"` request SHALL be answered for either valid token. The scenarios below assume enforced authentication.

#### Scenario: The worker token asks for a cluster-writing tool
- **WHEN** a client sends `{"hook":"invoke","payload":{"tool":"kubectl_apply","args":{"manifest":"..."}}}` with the worker token
- **THEN** the plugin answers 403, runs no `kubectl`, and the manifest is not applied

#### Scenario: The worker token asks for every other tool outside its list
- **WHEN** a client holding the worker token invokes `kubectl_exec_command`, `kubectl_logs`, `kubectl_get_resource_json`, `kubectl_version`, `vector_search`, `vector_search_keywords`, `vector_get`, `collection_stats` or `vector_delete_all`
- **THEN** the plugin answers 403 for each of them

#### Scenario: The worker token asks for a tool in its list
- **WHEN** a client holding the worker token invokes `knowledge_chunk`, or `vector_query`, `vector_delete`, `vector_update_payload`, `vector_store`, `vector_list` or `collection_initialize` on the `knowledge-base` collection
- **THEN** the plugin runs the tool as it did before authentication existed

#### Scenario: A tool name that is a credential
- **WHEN** a client holding the worker token sends `{"hook":"invoke","payload":{"tool":"<a string shaped like a token>"}}`
- **THEN** the plugin answers 403, and neither the response nor any line the plugin logs contains that string; the denial is logged with the tool category `unregistered`

#### Scenario: A registered tool the worker may not call
- **WHEN** a client holding the worker token invokes `kubectl_apply`
- **THEN** the plugin's denial log line names `kubectl_apply` and the worker class, and holds no argument or body text

#### Scenario: Discovery with either credential
- **WHEN** a client sends `{"hook":"describe"}` with the server token, and again with the worker token
- **THEN** the plugin answers both with its name, version and tool list

#### Scenario: A tool name that is a property of every JavaScript object
- **WHEN** a client holding the server token invokes the tool `constructor`, `toString` or `hasOwnProperty`
- **THEN** the plugin answers with its `UNKNOWN_TOOL` error and runs nothing

