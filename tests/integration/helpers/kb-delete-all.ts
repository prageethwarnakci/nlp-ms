/**
 * Wipe the whole knowledge base before an integration setup ingests its own fixtures.
 *
 * GitHub issue #371: setups called `DELETE /api/v1/knowledge` and ignored the response. When the
 * delete-all failed (the server's call to the plugin answered "fetch failed"), nothing was
 * deleted, and the failure surfaced later, in the first ingest, as a misleading
 * `409 DUPLICATE_URI`. This helper stops the setup at once, with the delete's own response.
 */

import type { RestApiResponse } from './http-client.js';

/** The part of HttpRestApiClient this helper uses. */
export interface KnowledgeDeleteClient {
  delete(path: string): Promise<RestApiResponse>;
}

export const DELETE_ALL_KNOWLEDGE_PATH = '/api/v1/knowledge';

/**
 * Send `DELETE /api/v1/knowledge` and return its response. Throws, quoting the response, unless
 * the response reports `success: true`. A rejected request propagates unchanged.
 */
export async function deleteAllKnowledge(httpClient: KnowledgeDeleteClient): Promise<RestApiResponse> {
  const response = await httpClient.delete(DELETE_ALL_KNOWLEDGE_PATH);
  if (response?.success !== true) {
    throw new Error(
      `Knowledge base delete-all (DELETE ${DELETE_ALL_KNOWLEDGE_PATH}) did not succeed, so the setup stops before ingesting: ${JSON.stringify(response)}`
    );
  }
  return response;
}
