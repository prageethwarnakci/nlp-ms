import { describe, test, expect } from 'vitest';
import { z } from 'zod';
import { RestToolRegistry, ToolInfo } from '../../../src/interfaces/rest-registry.js';
import type { Logger } from '../../../src/core/error-handling.js';

function makeSilentLogger(): Logger {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function makeRegistry(): RestToolRegistry {
  const registry = new RestToolRegistry(makeSilentLogger());
  registry.registerTool({
    name: 'query',
    description: 'Natural language query interface for Kubernetes cluster intelligence',
    inputSchema: { intent: z.string() },
    handler: async () => ({}),
    category: 'Intent',
    tags: ['query', 'search'],
  });
  registry.registerTool({
    name: 'version',
    description: 'Get comprehensive system health and diagnostics',
    inputSchema: {},
    handler: async () => ({}),
    category: 'System',
    tags: ['version', 'diagnostics'],
  });
  return registry;
}

describe('RestToolRegistry.getToolsFiltered', () => {
  describe('Positive Cases', () => {
    test('returns all tools when no filter is supplied', () => {
      const tools = makeRegistry().getToolsFiltered();
      expect(tools.map(t => t.name).sort()).toEqual(['query', 'version']);
    });

    test('filters by category', () => {
      const tools = makeRegistry().getToolsFiltered({ category: 'System' });
      expect(tools.map(t => t.name)).toEqual(['version']);
    });

    test('filters by tag', () => {
      const tools = makeRegistry().getToolsFiltered({ tag: 'search' });
      expect(tools.map(t => t.name)).toEqual(['query']);
    });

    test('filters by search matching name or description', () => {
      const tools = makeRegistry().getToolsFiltered({ search: 'diagnostics' });
      expect(tools.map(t => t.name)).toEqual(['version']);
    });
  });

  describe('Negative Cases', () => {
    test('returns empty array when category matches nothing', () => {
      expect(makeRegistry().getToolsFiltered({ category: 'Nonexistent' })).toEqual([]);
    });

    test('returns empty array when tag matches nothing', () => {
      expect(makeRegistry().getToolsFiltered({ tag: 'nonexistent' })).toEqual([]);
    });

    test('returns empty array when search matches nothing', () => {
      expect(makeRegistry().getToolsFiltered({ search: 'nonexistent' })).toEqual([]);
    });
  });
});

describe('RestToolRegistry.matchesToolFilter', () => {
  // Regression guard: the REST API discovery handler appends a synthetic
  // "users" ToolInfo (not part of the registry) after getToolsFiltered() runs,
  // and must re-check it against the same filter so it doesn't leak through
  // an unrelated category/tag/search query.
  const usersTool: ToolInfo = {
    name: 'users',
    description: 'Manage users (create, list, delete)',
    schema: { type: 'object', properties: {} },
    category: 'Administration',
    tags: ['users', 'administration', 'management'],
  };

  describe('Positive Cases', () => {
    test('matches when no filter is supplied', () => {
      expect(RestToolRegistry.matchesToolFilter(usersTool, {})).toBe(true);
    });

    test('matches its own category', () => {
      expect(
        RestToolRegistry.matchesToolFilter(usersTool, { category: 'Administration' })
      ).toBe(true);
    });

    test('matches its own tag', () => {
      expect(RestToolRegistry.matchesToolFilter(usersTool, { tag: 'users' })).toBe(true);
    });

    test('matches a search term found in its description', () => {
      expect(RestToolRegistry.matchesToolFilter(usersTool, { search: 'delete' })).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('does not match an unrelated category (regression: previously leaked through)', () => {
      expect(
        RestToolRegistry.matchesToolFilter(usersTool, { category: 'Intent' })
      ).toBe(false);
    });

    test('does not match an unrelated tag', () => {
      expect(RestToolRegistry.matchesToolFilter(usersTool, { tag: 'search' })).toBe(false);
    });

    test('does not match an unrelated search term', () => {
      expect(RestToolRegistry.matchesToolFilter(usersTool, { search: 'deploy' })).toBe(false);
    });
  });
});
