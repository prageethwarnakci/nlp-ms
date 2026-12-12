/**
 * Unit Tests: Agent Display Utilities
 *
 * CR-009 coverage gap: src/core/agent-display.ts had no unit test file.
 *
 * The module is 35 lines with a single exported function and one branch, so
 * per this change's design ("positive + negative is scoped to the module's
 * actual branches, not an arbitrary minimum test count") the coverage here is
 * deliberately proportionate: the branch itself, its falsy edge cases, and
 * the exact shape of the returned content block, which callers pass straight
 * into an MCP tool response.
 */

import { describe, test, expect } from 'vitest';
import {
  buildAgentDisplayBlock,
  type AgentDisplayOptions,
} from '../../../src/core/agent-display';

describe('buildAgentDisplayBlock', () => {
  describe('Positive Cases', () => {
    test('returns a text content block when a visualization URL is present', () => {
      const block = buildAgentDisplayBlock({
        visualizationUrl: 'http://nlp-ms.127.0.0.1.nip.io/viz/abc',
      });

      expect(block).toEqual({
        type: 'text',
        text: 'IMPORTANT: After presenting the main response data, also display the visualizationUrl field to the user.',
      });
    });

    test('instructs the agent to display the field rather than embedding the URL itself', () => {
      // The block names the field; the URL stays in the JSON payload, so the
      // instruction text must not vary per request.
      const first = buildAgentDisplayBlock({ visualizationUrl: 'http://example.test/a' });
      const second = buildAgentDisplayBlock({ visualizationUrl: 'http://example.test/b' });

      expect(first).toEqual(second);
      expect(first!.text).toContain('visualizationUrl');
      expect(first!.text).not.toContain('http://example.test');
    });
  });

  describe('Negative Cases', () => {
    test('returns null when no visualization URL is supplied', () => {
      expect(buildAgentDisplayBlock({})).toBeNull();
    });

    test('returns null for an explicitly undefined visualization URL', () => {
      expect(buildAgentDisplayBlock({ visualizationUrl: undefined })).toBeNull();
    });

    test('returns null for an empty-string URL — there is nothing to display', () => {
      expect(buildAgentDisplayBlock({ visualizationUrl: '' })).toBeNull();
    });

    test('returns null when the options object arrives empty from a caller with no viz', () => {
      const options: AgentDisplayOptions = {};

      expect(buildAgentDisplayBlock(options)).toBeNull();
    });
  });
});
