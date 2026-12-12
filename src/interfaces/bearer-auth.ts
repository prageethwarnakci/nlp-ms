/**
 * Bearer token authentication.
 *
 * Validates the Authorization header against NLP_MS_AUTH_TOKEN using a
 * constant-time comparison.
 */

import { IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { UserIdentity } from './request-context';

/**
 * Result of a bearer-token authentication check.
 * When authorized, `identity` carries the fixed token-auth shape.
 */
export interface AuthResult {
  authorized: boolean;
  message?: string;
  identity?: UserIdentity;
}

/**
 * Check Bearer token authentication against NLP_MS_AUTH_TOKEN.
 *
 * @param req - The incoming HTTP request
 * @returns AuthResult with the fixed token identity when authorized
 */
export function checkBearerAuth(req: IncomingMessage): AuthResult {
  const legacyToken = process.env.NLP_MS_AUTH_TOKEN;

  // If no auth is configured, reject — NLP_MS_AUTH_TOKEN is required
  if (!legacyToken) {
    return {
      authorized: false,
      message:
        'Authentication is not configured. Set NLP_MS_AUTH_TOKEN in your deployment.',
    };
  }

  // Extract Authorization header, with X-Nlp-Ms-Authorization as fallback.
  // The fallback supports Kubernetes API server proxy scenarios where the
  // standard Authorization header is overwritten with a K8s bearer token.
  const rawAuthHeader =
    req.headers['x-nlp-ms-authorization'] || req.headers['authorization'];
  if (!rawAuthHeader) {
    return {
      authorized: false,
      message:
        'Authentication required. Provide Authorization: Bearer <token> header.',
    };
  }

  // Normalize header to string (handle array case)
  const authHeader = Array.isArray(rawAuthHeader)
    ? (rawAuthHeader[0] ?? '')
    : rawAuthHeader;

  // Parse Bearer token (ReDoS-safe: indexOf instead of regex)
  const trimmedHeader = authHeader.trim();
  const spaceIndex = trimmedHeader.indexOf(' ');

  if (spaceIndex === -1) {
    return {
      authorized: false,
      message: 'Invalid authorization format. Expected: Bearer <token>',
    };
  }

  const scheme = trimmedHeader.slice(0, spaceIndex);
  const providedToken = trimmedHeader.slice(spaceIndex + 1).trim();

  // Validate Bearer scheme (case-insensitive per RFC 7235)
  if (scheme.toLowerCase() !== 'bearer') {
    return {
      authorized: false,
      message: 'Invalid authorization format. Expected: Bearer <token>',
    };
  }

  if (!providedToken) {
    return { authorized: false, message: 'Bearer token is empty.' };
  }

  const configuredBuffer = Buffer.from(legacyToken, 'utf8');
  const providedBuffer = Buffer.from(providedToken, 'utf8');

  if (configuredBuffer.length !== providedBuffer.length) {
    // Dummy comparison to maintain constant time
    timingSafeEqual(configuredBuffer, configuredBuffer);
    return { authorized: false, message: 'Invalid authentication token.' };
  }

  if (timingSafeEqual(configuredBuffer, providedBuffer)) {
    return {
      authorized: true,
      identity: { userId: 'anonymous', groups: [], source: 'token' },
    };
  }

  return { authorized: false, message: 'Invalid authentication token.' };
}

/**
 * Check if authentication is enabled (NLP_MS_AUTH_TOKEN is configured).
 */
export function isAuthEnabled(): boolean {
  return !!process.env.NLP_MS_AUTH_TOKEN;
}
