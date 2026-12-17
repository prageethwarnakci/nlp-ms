/**
 * Unit Tests: OpenAPI Generator
 *
 * Covers the OpenApiGenerator's Zod-to-JSON-Schema conversion cache.
 *
 * PRD #354: REST API Route Registry with Auto-Generated OpenAPI and Test Fixtures
 * PRD #647: `?source=` query on the prompts list vs. render endpoints
 */

import { describe, test, expect, vi } from 'vitest';
import { z } from 'zod';
import { OpenApiGenerator, readPackageVersion } from '../../../src/interfaces/openapi-generator';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry';
import { RestRouteRegistry } from '../../../src/interfaces/rest-route-registry';
import { Logger } from '../../../src/core/error-handling';

// Silent logger for testing
const mockLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

// Minimal OpenAPI parameter shape we assert against
type OpenApiParameter = {
  name: string;
  in: string;
  description: string;
};

describe('OpenApiGenerator', () => {
  describe('schemaCache identity keying', () => {
    /**
     * Regression guard for the schemaCache WeakMap (openapi-generator.ts).
     *
     * The cache is keyed on the Zod schema OBJECT identity, NOT on a structural
     * `JSON.stringify` of the schema. Two query schemas that are structurally
     * identical but differ only in their `.describe()` text — exactly the PRD
     * #647 `?source=` query on the prompts LIST (GET /api/v1/prompts) vs. the
     * RENDER (POST /api/v1/prompts/:promptName) endpoints — would serialize to
     * the same structural key, so a string key would conflate them and leak one
     * endpoint's description into the other's. Identity (WeakMap) keying gives
     * each distinct schema object its own cache entry, so both descriptions
     * survive into the generated OpenAPI parameters.
     */
    test('keeps distinct descriptions for structurally-identical query schemas', () => {
      const LIST_SOURCE_DESCRIPTION =
        'Enumerate a previously-ingested (CLI-uploaded) source by its identifier with no git clone (PRD #647).';
      const RENDER_SOURCE_DESCRIPTION =
        'Render a previously-ingested (CLI-uploaded) source by its identifier with no git clone (PRD #647).';

      // Structurally identical: both are `{ source?: string }`. The ONLY
      // difference is the `.describe()` text on the `source` field, mirroring
      // PromptsListQuerySchema vs. PromptGetQuerySchema.
      const ListQuerySchema = z.object({
        source: z.string().optional().describe(LIST_SOURCE_DESCRIPTION),
      });
      const RenderQuerySchema = z.object({
        source: z.string().optional().describe(RENDER_SOURCE_DESCRIPTION),
      });

      // Sanity check: the two schemas really are distinct objects but
      // structurally equal once converted to JSON Schema sans description.
      expect(ListQuerySchema).not.toBe(RenderQuerySchema);

      const ResponseSchema = z.object({ ok: z.boolean() });

      const routeRegistry = new RestRouteRegistry(mockLogger);
      routeRegistry.register({
        path: '/api/v1/prompts',
        method: 'GET',
        description: 'List prompts (optionally by source)',
        tags: ['Prompts'],
        query: ListQuerySchema,
        response: ResponseSchema,
      });
      routeRegistry.register({
        path: '/api/v1/prompts/:promptName',
        method: 'POST',
        description: 'Render a prompt (optionally from a source)',
        tags: ['Prompts'],
        query: RenderQuerySchema,
        response: ResponseSchema,
      });

      const toolRegistry = new RestToolRegistry(mockLogger);
      const generator = new OpenApiGenerator(
        toolRegistry,
        mockLogger,
        {},
        routeRegistry
      );

      const spec = generator.generateSpec();

      const listParams = (spec.paths['/api/v1/prompts'].get
        .parameters ?? []) as OpenApiParameter[];
      const renderParams = (spec.paths['/api/v1/prompts/{promptName}'].post
        .parameters ?? []) as OpenApiParameter[];

      const listSource = listParams.find(
        (p) => p.name === 'source' && p.in === 'query'
      );
      const renderSource = renderParams.find(
        (p) => p.name === 'source' && p.in === 'query'
      );

      expect(listSource).toBeDefined();
      expect(renderSource).toBeDefined();

      // Both descriptions must survive — a structural cache key would have
      // conflated the two and made these equal.
      expect(listSource!.description).toBe(LIST_SOURCE_DESCRIPTION);
      expect(renderSource!.description).toBe(RENDER_SOURCE_DESCRIPTION);
      expect(listSource!.description).not.toBe(renderSource!.description);
    });
  });

  describe('generateInfo contact/license (enterprise hardening: no personal PII)', () => {
    /**
     * The OpenAPI document is served to every API consumer at
     * GET /api/v1/openapi. It previously exposed a personal name and a
     * personal Yahoo email address. Both must be replaced with a
     * non-personal internal owner, with no leftover reference to the
     * personal GitHub identity or the personal email domain.
     */
    test('contact and license contain no personal name, personal email, or github.com', () => {
      const routeRegistry = new RestRouteRegistry(mockLogger);
      const toolRegistry = new RestToolRegistry(mockLogger);
      const generator = new OpenApiGenerator(toolRegistry, mockLogger, {}, routeRegistry);

      const spec = generator.generateSpec();

      expect(spec.info.contact).toBeDefined();
      expect(spec.info.contact!.name).not.toMatch(/Prageeth Warnak/i);
      expect(spec.info.contact!.email).not.toMatch(/pra_geeth/i);
      expect(spec.info.contact!.email).not.toMatch(/yahoo\.co\.uk/i);
      expect(spec.info.contact!.url).not.toMatch(/github\.com/i);
      expect(spec.info.license).toBeDefined();
      expect(spec.info.license!.url).not.toMatch(/github\.com/i);

      // Positive assertions: the new non-personal owner identity is used.
      expect(spec.info.contact!.name).toBe('nlp-ms maintainers');
      expect(spec.info.contact!.email).toBe('maintainers@example.com');
    });

    /**
     * Reviewer finding: served OpenAPI URLs must be valid URI references
     * (RFC 3986 forbids unescaped `<`/`>`). contact.url/license.url are now
     * required and always emitted, carrying the real internal GitLab URL —
     * this guards that both are valid absolute URI references with no
     * angle brackets and don't leak a personal GitHub URL (see the "no
     * personal GitHub URL" test above).
     */
    test('contact.url and license.url, if present, are valid absolute URIs with no angle brackets', () => {
      const routeRegistry = new RestRouteRegistry(mockLogger);
      const toolRegistry = new RestToolRegistry(mockLogger);
      const generator = new OpenApiGenerator(toolRegistry, mockLogger, {}, routeRegistry);

      const spec = generator.generateSpec();

      const contactUrl = spec.info.contact?.url;
      if (contactUrl !== undefined) {
        expect(contactUrl).not.toContain('<');
        expect(contactUrl).not.toContain('>');
        expect(() => new URL(contactUrl)).not.toThrow();
      }

      const licenseUrl = spec.info.license?.url;
      if (licenseUrl !== undefined) {
        expect(licenseUrl).not.toContain('<');
        expect(licenseUrl).not.toContain('>');
        expect(() => new URL(licenseUrl)).not.toThrow();
      }
    });
  });

  describe('readPackageVersion (cross-agent review CR-008)', () => {
    /**
     * Previously this read package.json unguarded at module scope, so a
     * layout change (bundled build, different Docker WORKDIR) that broke
     * the relative path crashed the ENTIRE server at import time, not just
     * OpenAPI doc generation. Verifies the failure is now contained to a
     * fallback value.
     */
    test('falls back to "unknown" instead of throwing when the reader fails', () => {
      const throwingReader = vi.fn(() => {
        throw new Error('ENOENT: no such file or directory');
      }) as unknown as typeof import('fs').readFileSync;

      expect(() => readPackageVersion(throwingReader)).not.toThrow();
      expect(readPackageVersion(throwingReader)).toBe('unknown');
    });

    test('falls back to "unknown" when the file parses but has no version field', () => {
      const reader = vi.fn(() => '{"name": "some-package"}') as unknown as typeof import('fs').readFileSync;

      expect(readPackageVersion(reader)).toBe('unknown');
    });

    test('falls back to "unknown" on malformed JSON instead of throwing', () => {
      const reader = vi.fn(() => 'not valid json') as unknown as typeof import('fs').readFileSync;

      expect(() => readPackageVersion(reader)).not.toThrow();
      expect(readPackageVersion(reader)).toBe('unknown');
    });

    test('returns the real version using the default reader (positive case)', () => {
      const version = readPackageVersion();
      expect(version).not.toBe('unknown');
      expect(version).toMatch(/^\d+\.\d+\.\d+/);
    });
  });
});
