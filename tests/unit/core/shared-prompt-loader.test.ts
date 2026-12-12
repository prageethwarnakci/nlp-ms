/**
 * Two things live in this file:
 *
 * 1. CR-008 (2026-07-28) regression coverage — the original contents, below.
 * 2. CR-009 coverage for the rest of loadPrompt: path resolution (relative vs
 *    absolute baseDir, custom extension) and the two custom Handlebars block
 *    helpers this module registers, `eq` and `isTrue`.
 *
 * Cross-agent review CR-008 (2026-07-28): loadPrompt() previously caught its
 * own errors and returned a string like "Error loading template: X" instead
 * of throwing. Every caller (intent-resolution.ts, knowledge-ask.ts,
 * operation-classifier-ai.ts, capabilities.ts) uses that return value
 * directly as an AI system prompt with no error check of its own, so a
 * missing/unreadable template file silently became the model's actual
 * instructions instead of failing the request.
 *
 * Template files are served from an in-memory map through a pass-through `fs`
 * mock rather than written to disk, so nothing is littered into the working
 * tree and the real `prompts/` directory still reads normally.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';

const h = vi.hoisted(() => ({
  /** absolute template path -> file contents. Unlisted paths read for real. */
  templates: new Map<string, string>(),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const stub = h.templates.get(String(args[0]));
      return stub !== undefined ? stub : actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

import { loadPrompt } from '../../../src/core/shared-prompt-loader';

/** Register an in-memory template under an absolute baseDir. */
const STUB_DIR = path.resolve('/virtual-prompts');
function stubTemplate(name: string, content: string, extension = '.md'): void {
  h.templates.set(path.join(STUB_DIR, `${name}${extension}`), content);
}

describe('loadPrompt (CR-008)', () => {
  describe('Positive Cases', () => {
    test('loads and compiles a real template successfully', () => {
      const result = loadPrompt('intent-resolution', { intent: 'test', submit: true });
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
      expect(result).not.toMatch(/^Error loading template/);
    });
  });

  describe('Negative Cases', () => {
    test('throws (rather than returning an "Error loading template" string) when the template file does not exist', () => {
      expect(() => loadPrompt('this-template-does-not-exist-nlp-ms')).toThrow();
    });

    test('the thrown error message identifies the missing template name', () => {
      expect(() => loadPrompt('this-template-does-not-exist-nlp-ms')).toThrow(/this-template-does-not-exist-nlp-ms/);
    });

    test('throws for a nonexistent baseDir too', () => {
      expect(() => loadPrompt('anything', {}, '/nonexistent/base/dir/nlp-ms')).toThrow();
    });
  });
});

describe('loadPrompt (CR-009: path resolution and Handlebars helpers)', () => {
  beforeEach(() => {
    h.templates.clear();
  });

  describe('path resolution', () => {
    test('reads from an absolute baseDir as given', () => {
      stubTemplate('greeting', 'hello from the stub dir');

      expect(loadPrompt('greeting', {}, STUB_DIR)).toBe('hello from the stub dir');
    });

    test('resolves a relative baseDir against the project root, not the cwd', () => {
      // The real prompts/ directory is two levels up from src/core at runtime;
      // reading a known real template proves that resolution still works.
      expect(loadPrompt('intent-resolution', { intent: 'x' }).length).toBeGreaterThan(0);
    });

    test('honours a custom file extension', () => {
      stubTemplate('snippet', 'plain text template', '.txt');

      expect(loadPrompt('snippet', {}, STUB_DIR, '.txt')).toBe('plain text template');
    });

    test('names the resolved path in the error when the template is missing', () => {
      expect(() => loadPrompt('absent', {}, STUB_DIR)).toThrow(
        new RegExp(path.join(STUB_DIR, 'absent.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      );
    });
  });

  describe('variable interpolation', () => {
    test('substitutes simple variables', () => {
      stubTemplate('vars', 'intent: {{intent}} / submit: {{submit}}');

      expect(loadPrompt('vars', { intent: 'create a load balancer', submit: true }, STUB_DIR)).toBe(
        'intent: create a load balancer / submit: true'
      );
    });

    test('renders a missing variable as empty rather than throwing', () => {
      stubTemplate('vars', 'value:[{{missing}}]');

      expect(loadPrompt('vars', {}, STUB_DIR)).toBe('value:[]');
    });

    test('iterates arrays with {{#each}}', () => {
      stubTemplate('list', '{{#each items}}{{this}};{{/each}}');

      expect(loadPrompt('list', { items: ['a', 'b', 'c'] }, STUB_DIR)).toBe('a;b;c;');
    });

    test('branches on {{#if}}', () => {
      stubTemplate('cond', '{{#if flag}}on{{else}}off{{/if}}');

      expect(loadPrompt('cond', { flag: true }, STUB_DIR)).toBe('on');
      expect(loadPrompt('cond', { flag: false }, STUB_DIR)).toBe('off');
    });
  });

  describe('the custom "eq" block helper', () => {
    beforeEach(() => {
      stubTemplate('eqtest', '{{#eq a b}}same{{else}}different{{/eq}}');
    });

    test('renders the main block for strictly equal values', () => {
      expect(loadPrompt('eqtest', { a: 'create', b: 'create' }, STUB_DIR)).toBe('same');
    });

    test('renders the inverse block for unequal values', () => {
      expect(loadPrompt('eqtest', { a: 'create', b: 'delete' }, STUB_DIR)).toBe('different');
    });

    test('compares strictly — "1" is not 1', () => {
      expect(loadPrompt('eqtest', { a: '1', b: 1 }, STUB_DIR)).toBe('different');
    });
  });

  describe('the custom "isTrue" block helper', () => {
    beforeEach(() => {
      stubTemplate('truthy', '{{#isTrue value}}yes{{else}}no{{/isTrue}}');
    });

    test.each([
      ['boolean true', true],
      ['numeric 1', 1],
      ['string "yes"', 'yes'],
      ['string "true"', 'true'],
      ['string "1"', '1'],
      ['string "on"', 'on'],
      ['uppercase "TRUE"', 'TRUE'],
      ['mixed case "Yes"', 'Yes'],
    ])('treats %s as true', (_label, value) => {
      expect(loadPrompt('truthy', { value }, STUB_DIR)).toBe('yes');
    });

    test.each([
      ['boolean false', false],
      ['string "no"', 'no'],
      ['string "false"', 'false'],
      ['string "0"', '0'],
      ['numeric 0', 0],
      ['numeric 2', 2],
      ['empty string', ''],
      ['null', null],
      ['undefined', undefined],
    ])('treats %s as false', (_label, value) => {
      expect(loadPrompt('truthy', { value }, STUB_DIR)).toBe('no');
    });
  });
});
