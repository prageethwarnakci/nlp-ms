/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D3): the OpenAPI document states
 * the new limits as `maxLength` on the REST request schemas. These route schemas only document the API; the handlers are
 * the one place the limits are checked (rest-api.ts never parses a request with them), so this pins the documentation.
 *
 * The document is generated from the real route table, as GET /api/v1/openapi serves it. The limits are written out.
 */
import { describe, expect, test } from 'vitest';
import { OpenApiGenerator } from '../../../src/interfaces/openapi-generator';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry';
import { RestRouteRegistry } from '../../../src/interfaces/rest-route-registry';
import { registerAllRoutes } from '../../../src/interfaces/routes';
import type { Logger } from '../../../src/core/error-handling';

const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as unknown as Logger;

type JsonSchema = { type?: string; maxLength?: number; properties?: Record<string, JsonSchema> };
type Spec = {
  paths: Record<string, Record<string, { parameters?: Array<{ name: string; in: string; schema: JsonSchema }> }>>;
  components: { schemas: Record<string, JsonSchema> };
};

function generate(): Spec {
  const routes = new RestRouteRegistry(silent);
  registerAllRoutes(routes);
  return new OpenApiGenerator(new RestToolRegistry(silent), silent, {}, routes).generateSpec() as unknown as Spec;
}

describe('the OpenAPI request schemas document the input limits (#345)', () => {
  const spec = generate();
  const schemas = spec.components.schemas;

  test('POST /api/v1/nlp/queries: query has maxLength 2000', () => {
    expect(schemas.NlpQueriesPostRequest.properties?.query).toMatchObject({ type: 'string', maxLength: 2000 });
  });

  test('POST /api/v1/nlp/resolutions: sessionId has maxLength 256', () => {
    expect(schemas.NlpResolutionsPostRequest.properties?.sessionId).toMatchObject({ type: 'string', maxLength: 256 });
  });

  test('POST /api/v1/nlp/dispatches: an open object whose optional sessionId has maxLength 256', () => {
    const body = schemas.NlpDispatchesPostRequest as JsonSchema & { required?: string[] };

    expect(body).toMatchObject({ type: 'object', properties: { sessionId: { type: 'string', maxLength: 256 } } });
    expect(body.required ?? []).not.toContain('sessionId');
  });

  test.each(['q', 'query'])('GET /api/v1/knowledge: the %s parameter has maxLength 2000', (name) => {
    const parameter = spec.paths['/api/v1/knowledge'].get.parameters?.find((p) => p.name === name && p.in === 'query');

    expect(parameter?.schema).toMatchObject({ type: 'string', maxLength: 2000 });
  });
});
