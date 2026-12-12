/**
 * Regression coverage for Cross-Agent Review (Codex) findings CR-001 and
 * CR-002 against PRD #108 Milestone 1's frontmatter split
 * (`.agent-reviews/active/prd-108-okf-aware-knowledge-ingestion-and-retrieval-2026-09-06-frontmatter-ingestion.md`).
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { splitFrontmatter, FrontmatterParseError } from '../../../src/core/frontmatter';

describe('splitFrontmatter', () => {
  describe('CR-001 — YAML parser warnings must not leak source text', () => {
    let processWarnSpy: ReturnType<typeof vi.spyOn>;
    let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      processWarnSpy = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined as never);
      consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      processWarnSpy.mockRestore();
      consoleWarnSpy.mockRestore();
    });

    test('an unresolved YAML tag around a sensitive value throws a scrubbed error, not a warning leak', () => {
      const content = '---\npassword: !not-a-real-tag SUPER_SECRET_VALUE\n---\nBody content.';

      let thrown: unknown;
      try {
        splitFrontmatter(content);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(FrontmatterParseError);
      expect((thrown as Error).message).not.toContain('SUPER_SECRET_VALUE');

      // Neither the process warning sink nor console.warn should have seen the raw source line.
      expect(processWarnSpy).not.toHaveBeenCalled();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });

    test('valid frontmatter with no warnings still parses successfully', () => {
      const content = '---\ntitle: Hello\n---\nBody content.';
      const result = splitFrontmatter(content);
      expect(result.frontmatter).toEqual({ title: 'Hello' });
      expect(result.body).toBe('Body content.');
      expect(processWarnSpy).not.toHaveBeenCalled();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });
  });

  describe('CR-002 — fence regex must handle CRLF and anchor the closing fence to its own line', () => {
    test('a valid CRLF frontmatter document is correctly split', () => {
      const content = '---\r\ntitle: X\r\n---\r\nBody';
      const result = splitFrontmatter(content);
      expect(result.frontmatter).toEqual({ title: 'X' });
      expect(result.body).toBe('Body');
    });

    test('"---oops" after a valid opening fence is not misparsed as the closing fence', () => {
      const content = '---\ntitle: X\n---oops\nBody';
      const result = splitFrontmatter(content);

      // Whatever the resolution, the buggy outcome (frontmatter: {title: 'X'}, body: 'oops\nBody')
      // must not occur — "---oops" must never be treated as a valid closing fence line.
      if (result.frontmatter !== null) {
        expect(result.body).not.toBe('oops\nBody');
      } else {
        // Treated as "no valid frontmatter block found" — passthrough unchanged.
        expect(result.body).toBe(content);
      }
    });

    test('an opening fence with no closing fence anywhere is treated as no frontmatter (passthrough, Milestone 1 scope)', () => {
      const content = '---\ntitle: X\nno closing fence here\nBody';
      const result = splitFrontmatter(content);
      expect(result.frontmatter).toBeNull();
      expect(result.body).toBe(content);
    });

    test('existing LF happy path still behaves as before', () => {
      const content = '---\ntitle: X\n---\nBody';
      const result = splitFrontmatter(content);
      expect(result.frontmatter).toEqual({ title: 'X' });
      expect(result.body).toBe('Body');
    });

    test('no frontmatter fence at all is passed through unchanged', () => {
      const content = 'Plain content with no frontmatter block at all.';
      const result = splitFrontmatter(content);
      expect(result.frontmatter).toBeNull();
      expect(result.body).toBe(content);
    });
  });
});
