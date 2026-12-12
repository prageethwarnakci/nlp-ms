The `agentic-tools` plugin (`ghcr.io/prageethwarnak/nlp-ms-agentic-tools`) has been streamlined by removing 24 tools (60% of the previous surface) confirmed to have zero callers anywhere in nlp-ms's codebase, plus the `helm` binary they depended on:

**Removed**: all 10 Helm tools (`helm_get_values`, `helm_history`, `helm_install`, `helm_install_dryrun`, `helm_list`, `helm_repo_add`, `helm_rollback`, `helm_status`, `helm_template`, `helm_uninstall`), 11 kubectl tools (`kubectl_api_resources`, `kubectl_apply_dryrun`, `kubectl_delete`, `kubectl_delete_dryrun`, `kubectl_describe`, `kubectl_events`, `kubectl_get`, `kubectl_get_crd_schema`, `kubectl_get_printer_columns`, `kubectl_patch`, `kubectl_patch_dryrun`), `collection_list`, `collection_delete`, and `shell_exec`.

**Kept (16)**: `vector_store`, `vector_get`, `vector_delete`, `vector_delete_all`, `vector_query`, `vector_list`, `vector_search`, `vector_search_keywords`, `collection_initialize`, `collection_stats`, `knowledge_chunk`, `kubectl_apply`, `kubectl_exec_command`, `kubectl_logs`, `kubectl_version`, `kubectl_get_resource_json`.

If you consume the `ghcr.io/prageethwarnak/nlp-ms-agentic-tools` image directly rather than through nlp-ms, verify your usage doesn't depend on a removed tool before upgrading.
