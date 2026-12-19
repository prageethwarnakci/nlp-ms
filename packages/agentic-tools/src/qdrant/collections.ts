/**
 * Names of Qdrant collections that the plugin's own code treats specially. No import, so the authentication code can
 * use them without the Qdrant client.
 */

/**
 * The knowledge base. The server writes it under the same name (`KNOWLEDGE_COLLECTION`, src/core/knowledge-ingestion.ts).
 * It is the one collection the worker credential may name (GitHub #644), and the one that gets the OKF keyword indexes.
 */
export const KNOWLEDGE_BASE_COLLECTION = 'knowledge-base';
