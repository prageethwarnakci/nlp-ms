/**
 * Unit Tests: Visualization Utilities
 *
 * Tests for shared visualization utilities (PRD #320)
 */

import { describe, test, expect, afterEach } from 'vitest';
import { getVisualizationUrl } from '../../../src/core/visualization';

describe('Visualization Utilities', () => {
  describe('getVisualizationUrl', () => {
    const originalEnv = process.env.WEB_UI_BASE_URL;

    afterEach(() => {
      // Restore original env
      if (originalEnv !== undefined) {
        process.env.WEB_UI_BASE_URL = originalEnv;
      } else {
        delete process.env.WEB_UI_BASE_URL;
      }
    });

    test('should return undefined when WEB_UI_BASE_URL is not set', () => {
      delete process.env.WEB_UI_BASE_URL;
      const result = getVisualizationUrl('qry-123-abc');
      expect(result).toBeUndefined();
    });

    test('should return correct URL when WEB_UI_BASE_URL is set', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com';
      const result = getVisualizationUrl('qry-123-abc');
      expect(result).toBe('https://example.com/v/qry-123-abc');
    });

    test('should handle trailing slash in WEB_UI_BASE_URL', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com/';
      const result = getVisualizationUrl('qry-123-abc');
      expect(result).toBe('https://example.com/v/qry-123-abc');
    });

    test('should work with different session prefixes', () => {
      process.env.WEB_UI_BASE_URL = 'https://viz.example.com';

      expect(getVisualizationUrl('sol-123-abc')).toBe('https://viz.example.com/v/sol-123-abc');
      expect(getVisualizationUrl('rem-456-def')).toBe('https://viz.example.com/v/rem-456-def');
      expect(getVisualizationUrl('opr-789-ghi')).toBe('https://viz.example.com/v/opr-789-ghi');
    });
  });

  // CR-009 group 7.1: the cases above are all happy-path. These cover the
  // multi-session overload, degenerate inputs, and the exact limits of the
  // trailing-slash normalization.
  describe('getVisualizationUrl — multiple session IDs', () => {
    const originalEnv = process.env.WEB_UI_BASE_URL;

    afterEach(() => {
      if (originalEnv !== undefined) {
        process.env.WEB_UI_BASE_URL = originalEnv;
      } else {
        delete process.env.WEB_UI_BASE_URL;
      }
    });

    test('joins an array of session IDs with +', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com';

      expect(getVisualizationUrl(['qry-1', 'sol-2', 'opr-3'])).toBe(
        'https://example.com/v/qry-1+sol-2+opr-3'
      );
    });

    test('a single-element array behaves exactly like the string form', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com';

      expect(getVisualizationUrl(['qry-1'])).toBe(getVisualizationUrl('qry-1'));
    });

    test('an empty array degrades to a bare /v/ path rather than throwing', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com';

      // [].join('+') is '' — the caller gets a link to nothing, not an error.
      expect(getVisualizationUrl([])).toBe('https://example.com/v/');
    });

    test('is unaffected by the base URL being unset, even with multiple IDs', () => {
      delete process.env.WEB_UI_BASE_URL;

      expect(getVisualizationUrl(['qry-1', 'sol-2'])).toBeUndefined();
    });
  });

  describe('getVisualizationUrl — degenerate and edge inputs', () => {
    const originalEnv = process.env.WEB_UI_BASE_URL;

    afterEach(() => {
      if (originalEnv !== undefined) {
        process.env.WEB_UI_BASE_URL = originalEnv;
      } else {
        delete process.env.WEB_UI_BASE_URL;
      }
    });

    test('returns undefined when WEB_UI_BASE_URL is an empty string', () => {
      process.env.WEB_UI_BASE_URL = '';

      expect(getVisualizationUrl('qry-1')).toBeUndefined();
    });

    test('an empty session ID still produces a URL (no validation)', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com';

      expect(getVisualizationUrl('')).toBe('https://example.com/v/');
    });

    test('strips only ONE trailing slash', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com//';

      // The normalization regex is /\/$/, not /\/+$/ — a doubled slash survives.
      expect(getVisualizationUrl('qry-1')).toBe('https://example.com//v/qry-1');
    });

    test('preserves a base URL that includes a path prefix', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com/dashboard';

      expect(getVisualizationUrl('qry-1')).toBe('https://example.com/dashboard/v/qry-1');
    });

    test('strips the trailing slash from a path-prefixed base URL too', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com/dashboard/';

      expect(getVisualizationUrl('qry-1')).toBe('https://example.com/dashboard/v/qry-1');
    });

    test('does not URL-encode the session ID — it is trusted, not user input', () => {
      process.env.WEB_UI_BASE_URL = 'https://example.com';

      // Session IDs are generated internally (GenericSessionManager), so the
      // helper concatenates rather than encoding. Pinned so a future change to
      // accept caller-supplied IDs has to confront this.
      expect(getVisualizationUrl('qry with spaces & ?')).toBe(
        'https://example.com/v/qry with spaces & ?'
      );
    });

    test('does not validate that the base URL is a URL at all', () => {
      process.env.WEB_UI_BASE_URL = 'not-a-url';

      expect(getVisualizationUrl('qry-1')).toBe('not-a-url/v/qry-1');
    });
  });
});
