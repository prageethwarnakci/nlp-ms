/**
 * Mock Server Route Definitions
 *
 * Defines all API routes and their fixture mappings.
 * Fixtures are added incrementally based on Web UI feedback.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface RouteDefinition {
  path: string;
  method: HttpMethod;
  description: string;
  fixture?: string; // Path to fixture file (relative to fixtures/)
  redirect?: boolean; // If true, respond with 302 redirect instead of JSON
}

/**
 * All API routes supported by the mock server.
 * Routes without a fixture will return 501 Not Implemented.
 */
export const routes: RouteDefinition[] = [
  // OAuth Endpoints (MCP Authorization spec)
  {
    path: '/.well-known/oauth-authorization-server',
    method: 'GET',
    description: 'OAuth authorization server metadata',
    fixture: 'oauth/authorization-server-metadata.json',
  },
  {
    path: '/.well-known/oauth-protected-resource',
    method: 'GET',
    description: 'OAuth protected resource metadata',
    fixture: 'oauth/protected-resource-metadata.json',
  },
  {
    path: '/register',
    method: 'POST',
    description: 'Dynamic client registration',
    fixture: 'oauth/register-success.json',
  },
  {
    path: '/authorize',
    method: 'GET',
    description:
      'OAuth authorization endpoint (redirects to callback with mock code)',
    redirect: true,
  },
  {
    path: '/token',
    method: 'POST',
    description: 'OAuth token endpoint',
    fixture: 'oauth/token-success.json',
  },

  // Tool Endpoints
  {
    path: '/api/v1/tools',
    method: 'GET',
    description: 'Discover available tools',
    fixture: 'tools/discovery-success.json',
  },
  {
    path: '/api/v1/tools/manageKnowledge',
    method: 'POST',
    description: 'Manage knowledge base (ingest, search, delete)',
    fixture: 'tools/manageKnowledge-ingest-success.json',
  },

  // OpenAPI Endpoint
  {
    path: '/api/v1/openapi',
    method: 'GET',
    description: 'Get OpenAPI specification',
    // fixture: 'openapi/spec.json',
  },

  // Knowledge Base Endpoints
  {
    path: '/api/v1/knowledge/source/:sourceIdentifier',
    method: 'DELETE',
    description: 'Delete all knowledge base chunks for a source identifier',
    fixture: 'knowledge/delete-source-success.json',
  },
  {
    path: '/api/v1/knowledge/ask',
    method: 'POST',
    description:
      'Ask a question and receive an AI-synthesized answer from the intent domain knowledge base',
    fixture: 'knowledge/ask-success.json',
  },
];

/**
 * Compiled route with regex for path matching
 */
interface CompiledRoute {
  definition: RouteDefinition;
  regex: RegExp;
  paramNames: string[];
}

/**
 * Compile a path pattern into a regex
 */
function compilePath(path: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];

  const regexPattern = path
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_match, paramName) => {
      paramNames.push(paramName);
      return '([^/]+)';
    });

  return { regex: new RegExp(`^${regexPattern}$`), paramNames };
}

// Pre-compile all routes
const compiledRoutes: CompiledRoute[] = routes.map(route => {
  const { regex, paramNames } = compilePath(route.path);
  return { definition: route, regex, paramNames };
});

/**
 * Match a request to a route definition
 */
export function matchRoute(
  method: string,
  path: string
): { route: RouteDefinition; params: Record<string, string> } | null {
  const upperMethod = method.toUpperCase();

  for (const compiled of compiledRoutes) {
    if (compiled.definition.method !== upperMethod) {
      continue;
    }

    const match = compiled.regex.exec(path);
    if (match) {
      const params: Record<string, string> = {};
      compiled.paramNames.forEach((name, index) => {
        params[name] = match[index + 1];
      });
      return { route: compiled.definition, params };
    }
  }

  return null;
}

/**
 * Get all routes (for documentation/debugging)
 */
export function getAllRoutes(): RouteDefinition[] {
  return routes;
}
