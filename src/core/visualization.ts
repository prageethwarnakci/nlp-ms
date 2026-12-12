/**
 * Shared Visualization Utilities (PRD #320)
 *
 * Optional external-dashboard link generation, used by the `version` tool.
 */

/**
 * Base interface for visualization session data
 * All tools should include these fields for visualization support
 */
export interface BaseVisualizationData {
  /** Tool that created this session: 'query' | 'recommend' | 'remediate' | etc. */
  toolName: string;
  /** Optional stage for multi-stage tools (e.g., 'recommend', 'generateManifests') */
  stage?: string;
}

/**
 * Get visualization URL if WEB_UI_BASE_URL is configured
 * Feature toggle - only returns URL when env var is set
 *
 * @param sessionIds - Single session ID or array of session IDs to include in URL
 * @returns Visualization URL or undefined if not configured
 */
export function getVisualizationUrl(sessionIds: string | string[]): string | undefined {
  const baseUrl = process.env.WEB_UI_BASE_URL;
  if (!baseUrl) {
    return undefined;
  }
  // Remove trailing slash if present, then append /v/{sessionId(s)}
  const normalizedBaseUrl = baseUrl.replace(/\/$/, '');
  // Join multiple session IDs with + separator
  const sessionPath = Array.isArray(sessionIds) ? sessionIds.join('+') : sessionIds;
  return `${normalizedBaseUrl}/v/${sessionPath}`;
}
