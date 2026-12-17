/**
 * Dispatch Intent Tool — resolveResult JSON Schema Shape
 *
 * DISPATCH_INTENT_TOOL_INPUT_SCHEMA.resolveResult was previously z.unknown(),
 * which zodToJsonSchema/z.toJSONSchema renders as an empty `{}` schema (no
 * `type` key). MCP clients that infer wire encoding from the declared
 * inputSchema type — including the harness this repo is normally driven
 * through — treat an untyped param as opaque and were observed sending it
 * as a JSON-encoded string instead of a real object, so the handler's
 * `resolveResult?.operation` check saw a string and returned NO_OPERATION
 * even for a fully valid resolveResult. This suite guards the advertised
 * schema shape, not the runtime handler (see
 * dispatch-intent-input-validation.test.ts for that — the handler itself
 * intentionally stays permissive/non-throwing for malformed input).
 */

import { describe, test, expect } from 'vitest';
import { z } from 'zod';
import { DISPATCH_INTENT_TOOL_INPUT_SCHEMA } from '../../../src/tools/dispatch-intent';

describe('Dispatch Intent Tool — resolveResult JSON Schema shape', () => {
  test('resolveResult is declared as an object schema, not an untyped/empty schema', () => {
    const jsonSchema = z.toJSONSchema(z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA)) as {
      properties: Record<string, { type?: string; properties?: Record<string, unknown> }>;
    };

    expect(jsonSchema.properties.resolveResult.type).toBe('object');
  });

  test('resolveResult schema declares the operation field used by the NO_OPERATION guard', () => {
    const jsonSchema = z.toJSONSchema(z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA)) as {
      properties: Record<string, { properties?: Record<string, unknown> }>;
    };

    expect(jsonSchema.properties.resolveResult.properties).toHaveProperty('operation');
    expect(jsonSchema.properties.resolveResult.properties).toHaveProperty('dispatch');
    expect(jsonSchema.properties.resolveResult.properties).toHaveProperty('requestBody');
  });

  test('a real resolveIntent-shaped result parses cleanly against the declared schema', () => {
    const schema = z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA);
    const realResolveResult = {
      resolved: true,
      confidence: 1,
      operation: {
        service: 'ic-ms',
        operation: 'createIntent',
        operationClass: 'create',
        inScope: true,
        confidence: 1,
      },
      requestBody: { name: 'Sydney Hospital Surgical Connectivity Intent' },
      dispatch: {
        ready: true,
        confirmationToken: 'abc123',
        confirmationBody: { method: 'POST', path: '/intentManagement/v5/intent' },
      },
    };

    const result = schema.safeParse({ resolveResult: realResolveResult, confirmationToken: 'abc123' });
    expect(result.success).toBe(true);
  });
});
